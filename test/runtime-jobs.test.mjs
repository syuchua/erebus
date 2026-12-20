import assert from "node:assert/strict";
import test from "node:test";
import { closeBrowserRunSession, earliestAlarmTime, runtimeJobRetryDelay } from "../src/runtime-jobs.ts";

test("one alarm is selected across absent or populated durable job sources", () => {
  assert.equal(earliestAlarmTime(null, undefined, NaN), null);
  assert.equal(earliestAlarmTime(20, null, 10, 50), 10);
  assert.equal(earliestAlarmTime(20, 20), 20);
});

test("runtime job retries back off exponentially and remain bounded", () => {
  assert.equal(runtimeJobRetryDelay(0), 30_000);
  assert.equal(runtimeJobRetryDelay(1), 60_000);
  assert.equal(runtimeJobRetryDelay(5), 15 * 60_000);
  assert.equal(runtimeJobRetryDelay(100), 15 * 60_000);
});

test("orphan browser cleanup is idempotent for missing sessions and retains closing ones", async () => {
  const calls = [];
  const binding = {
    getSession: async (id) => { calls.push(["get", id]); return id === "gone" ? null : { sessionId: id }; },
    closeSession: async (id) => { calls.push(["close", id]); return { status: id === "closing" ? "closing" : "closed" }; },
  };
  assert.equal(await closeBrowserRunSession(binding, "gone"), "missing");
  assert.equal(await closeBrowserRunSession(binding, "closed"), "closed");
  assert.equal(await closeBrowserRunSession(binding, "closing"), "closing");
  assert.deepEqual(calls, [["get", "gone"], ["get", "closed"], ["close", "closed"], ["get", "closing"], ["close", "closing"]]);
});
