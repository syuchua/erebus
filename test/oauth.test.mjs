import test from "node:test";
import assert from "node:assert/strict";
import {
  isAllowedRedirectUri,
  parseBasicAuth,
  randomToken,
  sha256Base64Url,
  verifyPkceS256,
} from "../src/oauth.ts";

test("verifyPkceS256 validates RFC 7636 S256 challenges", async () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = await sha256Base64Url(verifier);
  assert.equal(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  assert.equal(await verifyPkceS256(verifier, challenge), true);
  assert.equal(await verifyPkceS256(verifier + "x", challenge), false);
  assert.equal(await verifyPkceS256("too-short", challenge), false);
});

test("isAllowedRedirectUri permits HTTPS and loopback callbacks only", () => {
  assert.equal(isAllowedRedirectUri("https://gemini.google.com/oauth/callback"), true);
  assert.equal(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback"), true);
  assert.equal(isAllowedRedirectUri("http://127.0.0.1:41234/callback"), true);
  assert.equal(isAllowedRedirectUri("http://localhost:3000/cb"), true);
  assert.equal(isAllowedRedirectUri("http://evil.example.com/cb"), false);
  assert.equal(isAllowedRedirectUri("javascript:alert(1)"), false);
  assert.equal(isAllowedRedirectUri("https://example.com/cb#frag"), false);
});

test("parseBasicAuth decodes client_secret_basic headers", () => {
  const hdr = "Basic " + btoa("erbc_123:erbs_secret%21");
  assert.deepEqual(parseBasicAuth(hdr), { clientId: "erbc_123", clientSecret: "erbs_secret!" });
  assert.equal(parseBasicAuth("Bearer foo"), null);
  assert.ok(randomToken("erbo", 24).startsWith("erbo_"));
});
