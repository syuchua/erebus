/**
 * Cloudflare Workers AI utility helpers (Free Tier: 10,000 Neurons/day).
 *
 * Deliberately focused on high-signal utility models:
 *  - Speech-to-Text: @cf/openai/whisper-large-v3-turbo (Telegram voice & Web PWA mic)
 *  - Multilingual Embeddings: @cf/baai/bge-m3 (Hybrid BM25 + Cosine memory retrieval in DO SQLite)
 */

import type { MemoryRow } from "./types.ts";

export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo" as const;
export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const MAX_WHISPER_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap

export interface WhisperTranscription {
  text: string;
  language?: string;
  duration?: number;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let bin = "";
    for (let j = 0; j < slice.length; j++) {
      bin += String.fromCharCode(slice[j]);
    }
    parts.push(bin);
  }
  return btoa(parts.join(""));
}

export async function transcribeAudioWithWhisper(
  ai: Ai,
  audioBytes: Uint8Array,
  options: { language?: string; initialPrompt?: string } = {},
): Promise<WhisperTranscription> {
  if (!audioBytes || audioBytes.byteLength === 0) {
    throw new Error("Audio payload is empty");
  }
  if (audioBytes.byteLength > MAX_WHISPER_AUDIO_BYTES) {
    throw new Error(`Audio payload exceeds ${Math.round(MAX_WHISPER_AUDIO_BYTES / (1024 * 1024))} MiB limit`);
  }
  const base64 = bytesToBase64(audioBytes);
  const input: Record<string, unknown> = {
    audio: base64,
    task: "transcribe",
    vad_filter: true,
  };
  if (options.language?.trim()) input.language = options.language.trim();
  if (options.initialPrompt?.trim()) input.initial_prompt = options.initialPrompt.trim().slice(0, 200);

  const out = (await ai.run(WHISPER_MODEL, input as never)) as {
    text?: string;
    transcription_info?: { language?: string; duration?: number };
  };
  return {
    text: String(out?.text || "").trim(),
    language: out?.transcription_info?.language,
    duration: out?.transcription_info?.duration,
  };
}

export function normalizeVector(values: ArrayLike<number>): Float32Array {
  const vec = new Float32Array(values.length);
  let sumSq = 0;
  for (let i = 0; i < values.length; i++) {
    const v = Number(values[i]) || 0;
    vec[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  }
  return vec;
}

export function packEmbedding(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export function unpackEmbedding(raw: ArrayBuffer | ArrayBufferView | null | undefined): Float32Array | null {
  if (!raw) return null;
  let bytes: Uint8Array;
  if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else {
    return null;
  }
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export async function embedTextsWithBgeM3(ai: Ai, texts: string[]): Promise<Float32Array[]> {
  const cleaned = texts.map((t) => String(t || "").trim().slice(0, 4000));
  if (cleaned.length === 0) return [];
  const res = (await ai.run(EMBEDDING_MODEL, {
    text: cleaned.length === 1 ? cleaned[0] : cleaned,
    truncate_inputs: true,
  } as never)) as { data?: number[][]; response?: number[][] };
  const vectors = Array.isArray(res?.data) ? res.data : Array.isArray(res?.response) ? res.response : [];
  return vectors.map((v) => normalizeVector(v));
}

export type MemoryWithEmbedding = MemoryRow & {
  embedding?: ArrayBuffer | null;
};

export interface RankedMemory extends MemoryRow {
  score?: number;
  match_mode?: "hybrid" | "semantic" | "keyword";
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,.;:!?/\\|()[\]{}"'`~]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Hybrid keyword + semantic ranking over DO SQLite memory rows.
 * Works seamlessly when embeddings are absent (pure keyword) or present (hybrid).
 */
export function rankHybridMemories(
  query: string,
  rows: MemoryWithEmbedding[],
  queryEmbedding: Float32Array | null,
  limit = 20,
): RankedMemory[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return rows.slice(0, limit).map(({ embedding: _e, ...rest }) => rest);
  }
  const tokens = tokenizeQuery(q);
  const scored: Array<{ row: RankedMemory; score: number }> = [];

  for (const row of rows) {
    const titleL = row.title.toLowerCase();
    const contentL = row.content.toLowerCase();
    const tagsL = row.tags.toLowerCase();

    let kwScore = 0;
    if (titleL.includes(q)) kwScore += 1.0;
    if (tagsL.includes(q)) kwScore += 0.65;
    if (contentL.includes(q)) kwScore += 0.55;
    if (tokens.length > 1) {
      let hits = 0;
      for (const tok of tokens) {
        if (titleL.includes(tok) || contentL.includes(tok) || tagsL.includes(tok)) hits += 1;
      }
      if (hits > 0) kwScore += 0.4 * (hits / tokens.length);
    }

    let semScore = 0;
    if (queryEmbedding) {
      const vec = unpackEmbedding(row.embedding);
      if (vec && vec.length === queryEmbedding.length) {
        const sim = cosineSimilarity(queryEmbedding, vec);
        // BGE-M3 cosine similarity for relevant pairs typically sits above ~0.35.
        if (sim >= 0.34) semScore = sim;
      }
    }

    const combined = kwScore > 0 && semScore > 0
      ? kwScore + semScore * 1.15
      : kwScore > 0
        ? kwScore
        : semScore > 0
          ? semScore
          : 0;

    if (combined <= 0) continue;

    const match_mode: RankedMemory["match_mode"] =
      kwScore > 0 && semScore > 0 ? "hybrid" : semScore > 0 ? "semantic" : "keyword";

    const { embedding: _ignored, ...clean } = row;
    scored.push({
      row: { ...clean, score: Number(combined.toFixed(3)), match_mode },
      score: combined,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at);
  return scored.slice(0, limit).map((s) => s.row);
}
