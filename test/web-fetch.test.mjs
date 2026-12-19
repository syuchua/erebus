import test from "node:test";
import assert from "node:assert/strict";
import { safeEdgeWebFetch, stripHtmlToText } from "../src/web-fetch.ts";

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
    "file:///etc/passwd",
  ]) {
    const res = await safeEdgeWebFetch(blocked);
    assert.equal(res.is_error, true, `Expected ${blocked} to be blocked`);
  }
});
