import test from "node:test";
import assert from "node:assert/strict";
import {
  chunkTelegramText,
  deleteTelegramMessage,
  editTelegramMessage,
  formatTelegramElapsed,
  formatTelegramProgressCard,
  sendTelegramMessageWithId,
} from "../src/telegram.ts";

test("chunkTelegramText splits long replies cleanly within Telegram 4096-char limit", () => {
  const longText = Array.from({ length: 120 }, (_, i) => `Line ${i}: ${"x".repeat(45)}`).join("\n");
  const chunks = chunkTelegramText(longText, 1000);
  assert.ok(chunks.length >= 6);
  for (const c of chunks) assert.ok(c.length <= 1000);
});

test("formatTelegramElapsed and formatTelegramProgressCard render live busy & terminal states", () => {
  assert.equal(formatTelegramElapsed(14_900), "14s");
  assert.equal(formatTelegramElapsed(125_000), "2m05s");

  const busy = formatTelegramProgressCard({
    phase: "TOOL_CALL",
    model: "gemini-2.5-pro",
    detail: "正在调用工具：browser_open",
    step: 4,
    maxSteps: 64,
    elapsedMs: 68_000,
    checkpoints: 1,
    recentTools: ["web_fetch", "browser_open"],
  });
  assert.match(busy, /TOOL_CALL/);
  assert.match(busy, /1m08s/);
  assert.match(busy, /step 4\/64/);
  assert.match(busy, /checkpoint #1/);
  assert.match(busy, /\/stop/);

  const done = formatTelegramProgressCard({
    phase: "DONE",
    model: "gemini-2.5-pro",
    elapsedMs: 92_000,
    step: 6,
  });
  assert.match(done, /DONE/);
  assert.doesNotMatch(done, /\/stop/);
});

test("sendTelegramMessageWithId, editTelegramMessage, and deleteTelegramMessage hit Bot API cleanly", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    if (String(url).endsWith("/sendMessage")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const msgId = await sendTelegramMessageWithId("tok", "12345", "Working...", {
    replyToMessageId: 10,
    fetchImpl: fakeFetch,
  });
  assert.equal(msgId, 777);
  assert.equal(calls[0].body.disable_notification, true);
  assert.equal(calls[0].body.reply_to_message_id, 10);

  assert.equal(await editTelegramMessage("tok", "12345", 777, "Thinking...", { fetchImpl: fakeFetch }), true);
  assert.equal(calls[1].body.message_id, 777);

  assert.equal(await deleteTelegramMessage("tok", "12345", 777, { fetchImpl: fakeFetch }), true);
  assert.equal(calls[2].body.message_id, 777);
});
