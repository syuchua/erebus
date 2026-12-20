import test from "node:test";
import assert from "node:assert/strict";
import {
  bytesToBase64,
  cosineSimilarity,
  embedTextsWithBgeM3,
  normalizeVector,
  packEmbedding,
  rankHybridMemories,
  transcribeAudioWithWhisper,
  unpackEmbedding,
} from "../src/workers-ai.ts";

test("embedding pack/unpack round-trips Float32 vectors and cosineSimilarity works", () => {
  const a = normalizeVector([3, 4, 0]);
  const b = normalizeVector([3, 4, 0]);
  const c = normalizeVector([0, 0, 5]);
  const packed = packEmbedding(a);
  const unpacked = unpackEmbedding(packed);
  assert.ok(unpacked);
  assert.equal(unpacked.length, 3);
  assert.ok(Math.abs(cosineSimilarity(unpacked, b) - 1) < 1e-5);
  assert.ok(Math.abs(cosineSimilarity(unpacked, c)) < 1e-5);
});

test("rankHybridMemories combines keyword hits and semantic cosine similarity", () => {
  const embWorkstation = packEmbedding(normalizeVector([0.9, 0.1, 0.0]));
  const embTravel = packEmbedding(normalizeVector([0.0, 0.9, 0.1]));
  const rows = [
    {
      id: 1,
      title: "Workstation hardware",
      content: "Mac mini M4 + Windows RTX desktop via Tailscale",
      tags: "hardware",
      created_at: 100,
      updated_at: 100,
      embedding: embWorkstation,
    },
    {
      id: 2,
      title: "Japan trip checklist",
      content: "Passport, Suica, eSIM",
      tags: "travel",
      created_at: 200,
      updated_at: 200,
      embedding: embTravel,
    },
  ];

  // Semantic query with zero keyword overlap ("我的电脑配置") finds Workstation via embedding
  const queryVec = normalizeVector([0.92, 0.08, 0.0]);
  const semHits = rankHybridMemories("我的电脑配置", rows, queryVec, 5);
  assert.equal(semHits.length, 1);
  assert.equal(semHits[0].id, 1);
  assert.equal(semHits[0].match_mode, "semantic");

  // Hybrid query gets both keyword + semantic boost
  const hybridHits = rankHybridMemories("Mac mini", rows, queryVec, 5);
  assert.equal(hybridHits[0].id, 1);
  assert.equal(hybridHits[0].match_mode, "hybrid");

  // Pure keyword fallback when no query embedding is provided
  const kwHits = rankHybridMemories("Suica", rows, null, 5);
  assert.equal(kwHits.length, 1);
  assert.equal(kwHits[0].id, 2);
  assert.equal(kwHits[0].match_mode, "keyword");
});

test("transcribeAudioWithWhisper and embedTextsWithBgeM3 call Workers AI binding cleanly", async () => {
  const calls = [];
  const fakeAi = {
    async run(model, input) {
      calls.push({ model, input });
      if (model.includes("whisper")) {
        return { text: "  帮我查一下今天的邮件  ", transcription_info: { language: "zh", duration: 2.4 } };
      }
      return { data: [[1, 0, 0], [0, 1, 0]] };
    },
  };

  const audio = new Uint8Array([1, 2, 3, 4, 5]);
  const tr = await transcribeAudioWithWhisper(fakeAi, audio, { language: "zh" });
  assert.equal(tr.text, "帮我查一下今天的邮件");
  assert.equal(tr.language, "zh");
  assert.equal(calls[0].input.audio, bytesToBase64(audio));
  assert.equal(calls[0].input.vad_filter, true);

  const vecs = await embedTextsWithBgeM3(fakeAi, ["hello", "world"]);
  assert.equal(vecs.length, 2);
  assert.equal(vecs[0][0], 1);
  assert.equal(vecs[1][1], 1);
});
