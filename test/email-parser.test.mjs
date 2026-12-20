import test from "node:test";
import assert from "node:assert/strict";
import {
  decodeMimeHeaderValue,
  matchesEmailAllowlist,
  parseRawEmail,
  resolveEmailShard,
} from "../src/email-parser.ts";

test("decodeMimeHeaderValue decodes RFC 2047 UTF-8 Base64 and Quoted-Printable subjects", () => {
  const b64 = "=?UTF-8?B?6aqM6K+B56CBOiA4ODQyMTk=?="; // "验证码: 884219"
  assert.equal(decodeMimeHeaderValue(b64), "验证码: 884219");
  const qp = "=?UTF-8?Q?Hello_=E4=B8=96=E7=95=8C?=";
  assert.equal(decodeMimeHeaderValue(qp), "Hello 世界");
});

test("parseRawEmail extracts multipart text, HTML fallback, base64 UTF-8, and attachments", () => {
  const raw = [
    "From: GitHub <notifications@github.com>",
    "To: erebus+work@yuchu.me",
    "Subject: =?UTF-8?B?W3pwaV0g5paw55qEIFBSMTIz?=",
    "Message-ID: <msg-42@github.com>",
    'Content-Type: multipart/mixed; boundary="outer"',
    "",
    "--outer",
    'Content-Type: multipart/alternative; boundary="inner"',
    "",
    "--inner",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("你好 Erebus，这是 PR #123 的摘要。", "utf8").toString("base64"),
    "--inner",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p><b>HTML</b> version</p>",
    "--inner--",
    "--outer",
    'Content-Type: application/pdf; name="invoice.pdf"',
    'Content-Disposition: attachment; filename="invoice.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERi0xLjQK",
    "--outer--",
  ].join("\r\n");

  const parsed = parseRawEmail(raw, { from: "notifications@github.com", to: "erebus+work@yuchu.me" });
  assert.equal(parsed.subject, "[zpi] 新的 PR123");
  assert.equal(parsed.from, "notifications@github.com");
  assert.equal(parsed.message_id, "<msg-42@github.com>");
  assert.match(parsed.text, /你好 Erebus，这是 PR #123 的摘要/);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, "invoice.pdf");
  assert.equal(parsed.attachments[0].content_type, "application/pdf");
});

test("parseRawEmail falls back to stripped HTML when no text/plain part exists", () => {
  const raw = [
    "Subject: Verification",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<html><body><div>Your code is <b>918273</b></div><script>x=1</script></body></html>",
  ].join("\r\n");
  const parsed = parseRawEmail(raw);
  assert.match(parsed.text, /Your code is 918273/);
  assert.ok(!parsed.text.includes("x=1"));
});

test("matchesEmailAllowlist and resolveEmailShard handle allowlists and +shard routing", () => {
  assert.equal(matchesEmailAllowlist("anyone@x.com", ""), true);
  assert.equal(matchesEmailAllowlist("alice@yuchu.me", "@yuchu.me, boss@corp.io"), true);
  assert.equal(matchesEmailAllowlist("boss@corp.io", "@yuchu.me, boss@corp.io"), true);
  assert.equal(matchesEmailAllowlist("spam@evil.net", "@yuchu.me, boss@corp.io"), false);

  assert.equal(resolveEmailShard("erebus+work@yuchu.me", "primary"), "work");
  assert.equal(resolveEmailShard("erebus@yuchu.me", "primary"), "primary");
});
