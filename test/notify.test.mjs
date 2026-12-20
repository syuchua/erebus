import test from "node:test";
import assert from "node:assert/strict";
import {
  dispatchNotifications,
  expandWebhookPrompt,
  summarizeInboundWebhookPayload,
  verifyGitHubHmacSha256,
} from "../src/notify.ts";

test("dispatchNotifications fans out to Bark, Feishu, and Generic Webhook", async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init.body || "{}")) });
    return new Response(JSON.stringify({ code: 200 }), { status: 200 });
  };

  const res = await dispatchNotifications(
    {
      barkUrl: "https://api.day.app/testDeviceKey123",
      feishuWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
      notifyWebhookUrl: "https://hooks.example.com/erebus",
    },
    {
      title: "Erebus Alarm",
      body: "Daily digest ready",
      source: "alarm",
      agentId: "primary",
    },
    fakeFetch,
  );

  assert.deepEqual(res.sent.sort(), ["bark", "feishu", "webhook"]);
  assert.equal(res.failed.length, 0);
  assert.equal(requests.length, 3);
  const barkReq = requests.find((r) => r.url.includes("api.day.app"));
  assert.equal(barkReq.body.group, "Erebus");
  const feishuReq = requests.find((r) => r.url.includes("open.feishu.cn"));
  assert.equal(feishuReq.body.msg_type, "text");
  assert.match(feishuReq.body.content.text, /Daily digest ready/);
});

test("dispatchNotifications rejects private/SSRF webhook URLs safely", async () => {
  const res = await dispatchNotifications(
    {
      barkUrl: "https://127.0.0.1/secret",
    },
    { title: "t", body: "b", source: "test", agentId: "primary" },
    async () => new Response("ok"),
  );
  assert.equal(res.sent.length, 0);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].channel, "bark");
});

test("verifyGitHubHmacSha256 verifies HMAC-SHA256 signatures accurately", async () => {
  const secret = "hook_secret_123";
  const body = JSON.stringify({ action: "created", repository: { full_name: "syuchua/zpi", stargazers_count: 42 } });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const sig = "sha256=" + Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");

  assert.equal(await verifyGitHubHmacSha256(body, secret, sig), true);
  assert.equal(await verifyGitHubHmacSha256(body, "wrong", sig), false);
  assert.equal(await verifyGitHubHmacSha256(body, secret, "sha256=deadbeef"), false);
});

test("summarizeInboundWebhookPayload and expandWebhookPrompt format GitHub events cleanly", () => {
  const summary = summarizeInboundWebhookPayload(
    "star",
    JSON.stringify({
      action: "created",
      sender: { login: "octocat" },
      repository: { full_name: "syuchua/zpi", stargazers_count: 99 },
    }),
  );
  assert.match(summary, /syuchua\/zpi/);
  assert.match(summary, /@octocat/);
  assert.match(summary, /99/);

  const expanded = expandWebhookPrompt("Handle {{event}}:\n{{payload}}", "star", summary);
  assert.match(expanded, /^Handle star:/);
  assert.match(expanded, /99/);
});
