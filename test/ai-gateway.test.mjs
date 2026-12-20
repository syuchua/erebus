import test from "node:test";
import assert from "node:assert/strict";
import {
  applyAiGatewayToRequest,
  normalizeGatewayBaseUrl,
  rewriteUrlForAiGateway,
} from "../src/ai-gateway.ts";

test("normalizeGatewayBaseUrl enforces https and strips trailing slashes", () => {
  assert.equal(
    normalizeGatewayBaseUrl("https://gateway.ai.cloudflare.com/v1/acc123/my-gw/"),
    "https://gateway.ai.cloudflare.com/v1/acc123/my-gw",
  );
  assert.equal(normalizeGatewayBaseUrl(""), "");
  assert.throws(() => normalizeGatewayBaseUrl("http://gateway.ai.cloudflare.com/v1/a/b"), /https/);
  assert.throws(() => normalizeGatewayBaseUrl("https://user:pass@gateway.ai.cloudflare.com/v1/a/b"), /credentials/);
});

test("rewriteUrlForAiGateway maps OpenAI, Anthropic, and Gemini endpoints accurately", () => {
  const gw = "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw";

  assert.equal(
    rewriteUrlForAiGateway("https://api.openai.com/v1/chat/completions", "openai", gw),
    "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/openai/chat/completions",
  );
  assert.equal(
    rewriteUrlForAiGateway("https://api.openai.com/v1/responses", "openai-responses", gw),
    "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/openai/responses",
  );
  assert.equal(
    rewriteUrlForAiGateway("https://api.anthropic.com/v1/messages", "anthropic", gw),
    "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/anthropic/v1/messages",
  );
  assert.equal(
    rewriteUrlForAiGateway(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      "gemini",
      gw,
    ),
    "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
  );
});

test("rewriteUrlForAiGateway avoids double-wrapping provider segment or already-proxied URL", () => {
  assert.equal(
    rewriteUrlForAiGateway(
      "https://api.openai.com/v1/chat/completions",
      "openai",
      "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/openai",
    ),
    "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/openai/chat/completions",
  );
  const already = "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/openai/chat/completions";
  assert.equal(
    rewriteUrlForAiGateway(already, "openai", "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw"),
    already,
  );
});

test("applyAiGatewayToRequest injects cf-aig-authorization without mutating original headers", () => {
  const req = {
    url: "https://api.anthropic.com/v1/messages",
    method: "POST",
    headers: { "x-api-key": "sk-ant-test" },
    body: "{}",
  };
  const next = applyAiGatewayToRequest(
    req,
    "anthropic",
    "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw",
    "aig_secret_tok",
  );
  assert.equal(next.url, "https://gateway.ai.cloudflare.com/v1/acc123/erebus-gw/anthropic/v1/messages");
  assert.equal(next.headers["x-api-key"], "sk-ant-test");
  assert.equal(next.headers["cf-aig-authorization"], "Bearer aig_secret_tok");
  assert.equal(req.headers["cf-aig-authorization"], undefined);
});
