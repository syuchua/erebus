import test from "node:test";
import assert from "node:assert/strict";
import { isPrivateOrBlockedHost, safeEdgeWebFetch, stripHtmlToText } from "../src/web-fetch.ts";

test("host policy blocks special-use IPv4, IPv6, and trailing-dot local names", () => {
  for (const host of [
    "127.0.0.1", "127.1", "0177.0.0.1", "192.0.2.8", "192.88.99.1", "198.18.0.1", "203.0.113.8",
    "localhost.", "foo.localhost", "[::ffff:7f00:1]", "[::7f00:1]", "[fc00::1]", "[fe80::1]", "[fec0::1]", "[2001:db8::1]",
    "[2002:7f00:0001::1]", "[64:ff9b::7f00:1]", "[64:ff9b:1::7f00:1]",
  ]) assert.equal(isPrivateOrBlockedHost(host), true, host);
  for (const host of ["8.8.8.8", "example.test", "[2606:4700:4700::1111]"]) assert.equal(isPrivateOrBlockedHost(host), false, host);
});

test("stripHtmlToText removes scripts/styles and preserves paragraphs", () => {
  const html = "<html><head><style>body{color:red}</style></head><body><h1>Erebus</h1><script>alert(1)</script><p>Edge &amp; WASM</p></body></html>";
  const text = stripHtmlToText(html);
  assert.ok(text.includes("Erebus"));
  assert.ok(text.includes("Edge & WASM"));
  assert.ok(!text.includes("alert(1)"));
  assert.ok(!text.includes("color:red"));
});

test("safeEdgeWebFetch blocks loopback, RFC1918, metadata, and file schemes", async () => {
  for (const blocked of [
    "http://127.0.0.1:8080/secret",
    "http://localhost/admin",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/",
    "http://192.168.1.1/",
    "http://100.64.0.1/",
    "http://[::ffff:7f00:1]/",
    "http://[::]/",
    "file:///etc/passwd",
  ]) {
    const res = await safeEdgeWebFetch(blocked);
    assert.equal(res.is_error, true, `Expected ${blocked} to be blocked`);
    assert.doesNotMatch(res.output, /fetch failed/, `Expected ${blocked} to be rejected before network I/O`);
  }
});

test("safeEdgeWebFetch validates every redirect before requesting it", async () => {
  const requested = [];
  const redirectFetch = async (url) => {
    requested.push(String(url));
    return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } });
  };
  const result = await safeEdgeWebFetch("https://public.example/start", { fetchImpl: redirectFetch });
  assert.equal(result.is_error, true);
  assert.match(result.output, /Refused redirect/);
  assert.deepEqual(requested, ["https://public.example/start"]);
  const followed = [];
  const safeRedirect = async (url) => {
    followed.push(String(url));
    if (followed.length === 1) return new Response(null, { status: 302, headers: { location: "/final" } });
    return new Response("ok", { headers: { "content-type": "text/plain" } });
  };
  const safe = await safeEdgeWebFetch("https://public.example/start", { fetchImpl: safeRedirect });
  assert.equal(safe.is_error, false);
  assert.deepEqual(followed, ["https://public.example/start", "https://public.example/final"]);
});

test("safeEdgeWebFetch bounds response reads by bytes", async () => {
  const fetchImpl = async () => new Response("abcdefghijk", { headers: { "content-type": "text/plain" } });
  const result = await safeEdgeWebFetch("https://public.example/", { maxBytes: 5, fetchImpl });
  assert.match(result.output, /abcde/);
  assert.match(result.output, /truncated at 5 bytes/);
  assert.ok(result.output.length < 180);
  const exact = await safeEdgeWebFetch("https://public.example/", { maxBytes: 5, fetchImpl: async () => new Response("abcde") });
  assert.doesNotMatch(exact.output, /truncated/);
});
