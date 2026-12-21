import test from "node:test";
import assert from "node:assert/strict";
import {
  chunkTelegramText,
  deleteTelegramMessage,
  editTelegramMessage,
  formatTelegramElapsed,
  formatTelegramProgressCard,
  markdownToTelegramHtml,
  sendTelegramMessage,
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

test("markdownToTelegramHtml converts headings, code blocks, inline code, bold, links, and quotes safely", () => {
  const md = [
    "### Summary & <Check>",
    "This is **bold**, *italic*, ~~old~~, `a < b`, and [Erebus](https://erebus.yuchu.me).",
    "> Quoted *line*",
    "- Item one",
    "```ts",
    "const ok = x < 10 && y > 0;",
    "```",
  ].join("\n");
  const html = markdownToTelegramHtml(md);
  assert.match(html, /<b>Summary &amp; &lt;Check&gt;<\/b>/);
  assert.match(html, /<b>bold<\/b>/);
  assert.match(html, /<i>italic<\/i>/);
  assert.match(html, /<s>old<\/s>/);
  assert.match(html, /<code>a &lt; b<\/code>/);
  assert.match(html, /<a href="https:\/\/erebus\.yuchu\.me">Erebus<\/a>/);
  assert.match(html, /<blockquote>Quoted <i>line<\/i><\/blockquote>/);
  assert.match(html, /• Item one/);
  assert.match(html, /<pre><code class="language-ts">const ok = x &lt; 10 &amp;&amp; y &gt; 0;<\/code><\/pre>/);
});

test("sendTelegramMessage sends HTML parse_mode and falls back to plain text on HTTP 400", async () => {
  const sent = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(String(init.body || "{}"));
    sent.push(body);
    if (body.parse_mode === "HTML") return new Response("bad html", { status: 400 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const ok = await sendTelegramMessage("tok", "123", "**Hello** world", { fetchImpl: fakeFetch });
  assert.equal(ok, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].parse_mode, "HTML");
  assert.equal(sent[0].text, "<b>Hello</b> world");
  assert.equal(sent[1].parse_mode, undefined);
  assert.equal(sent[1].text, "**Hello** world");
});
