import test from "node:test";
import assert from "node:assert/strict";
import { runSandboxedAlarmHook } from "../src/alarm-hook.ts";

const sampleSchedule = { id: 1, name: "GitHub Watch", prompt: "Check repo updates" };

test("QuickJS alarm hook runs async fetchJson, diffs persistent state, and routes skip vs llm", async () => {
  let stars = 20;
  const fakeFetch = async () =>
    new Response(JSON.stringify({ stargazers_count: stars, open_issues_count: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const code = `
    const data = await ctx.fetchJson("https://api.github.com/repos/syuchua/zpi");
    const snap = data.stargazers_count + ":" + data.open_issues_count;
    const prev = ctx.state.get("snap");
    ctx.log("checked", snap);
    if (snap === prev) return { action: "skip", note: "unchanged" };
    ctx.state.set("snap", snap);
    return { action: "llm", prompt: "Changed: " + (prev || "init") + " -> " + snap };
  `;

  // Run 1: initial change -> routes to llm and updates state
  const r1 = await runSandboxedAlarmHook({ code, schedule: sampleSchedule, state: {}, fetchImpl: fakeFetch });
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r1.decision?.action, "llm");
  assert.match(r1.decision?.prompt || "", /init -> 20:1/);
  assert.equal(r1.stateChanged, true);
  assert.equal(r1.nextState.snap, "20:1");
  assert.equal(r1.fetchCount, 1);

  // Run 2: unchanged -> skips with 0 LLM tokens
  const r2 = await runSandboxedAlarmHook({ code, schedule: sampleSchedule, state: r1.nextState, fetchImpl: fakeFetch });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(r2.decision?.action, "skip");
  assert.equal(r2.stateChanged, false);

  // Run 3: stars bump -> wakes LLM with diff
  stars = 25;
  const r3 = await runSandboxedAlarmHook({ code, schedule: sampleSchedule, state: r2.nextState, fetchImpl: fakeFetch });
  assert.equal(r3.ok, true, r3.error);
  assert.equal(r3.decision?.action, "llm");
  assert.match(r3.decision?.prompt || "", /20:1 -> 25:1/);
  assert.equal(r3.nextState.snap, "25:1");
});

test("QuickJS alarm hook supports export default, sha256, and direct 0-token notify", async () => {
  const code = `
    export default async function hook(ctx) {
      const h = await ctx.sha256("erebus-edge");
      return { action: "notify", title: "Digest", body: "hash=" + h.slice(0, 8) };
    }
  `;
  const res = await runSandboxedAlarmHook({ code, schedule: sampleSchedule, state: {} });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.decision?.action, "notify");
  assert.equal(res.decision?.title, "Digest");
  assert.match(res.decision?.body || "", /^hash=[0-9a-f]{8}$/);
});

test("QuickJS alarm hook blocks SSRF private URLs and interrupts infinite loops", async () => {
  const ssrf = await runSandboxedAlarmHook({
    code: `await ctx.fetch("http://127.0.0.1:8080/secret"); return { action: "skip" };`,
    schedule: sampleSchedule,
    state: {},
  });
  assert.equal(ssrf.ok, false);
  assert.match(ssrf.error || "", /private\/blocked/i);

  const loop = await runSandboxedAlarmHook({
    code: `while (true) {}`,
    schedule: sampleSchedule,
    state: {},
    cpuTimeoutMs: 250,
  });
  assert.equal(loop.ok, false);
  assert.match(loop.error || "", /interrupt/i);
});
