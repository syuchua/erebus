import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const wasm = await WebAssembly.compile(await readFile(new URL("../src/vendor/edge-shell.wasm", import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(wasm), []);

test("edge shell WASM performs the restricted fetch/grep/head/R2 yield cycle", () => {
  const { exports: e } = new WebAssembly.Instance(wasm);
  const enc = new TextEncoder(); const dec = new TextDecoder();
  const command = enc.encode('fetch https://example.test/feed | grep -i "RELEASE" | head -n 2 > /r2/releases.txt');
  new Uint8Array(e.memory.buffer, e.shell_input_ptr(), command.length).set(command);
  assert.equal(e.shell_start(e.shell_input_ptr(), command.length), 1);
  assert.deepEqual(JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len()))), { op: "fetch", url: "https://example.test/feed" });
  const body = enc.encode("release 1\nskip\nrelease 2\nrelease 3\n");
  new Uint8Array(e.memory.buffer, e.shell_response_ptr(), body.length).set(body);
  assert.equal(e.shell_resume(e.shell_response_ptr(), body.length), 2);
  assert.deepEqual(JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len()))), { op: "vfs_put", path: "/r2/releases.txt", bytes: 20 });
  assert.equal(dec.decode(new Uint8Array(e.memory.buffer, e.shell_output_ptr(), e.shell_output_len())), "release 1\nrelease 2\n");
  assert.equal(e.shell_resume(e.shell_response_ptr(), 0), 0);
});

test("edge shell reads workspace files through a VFS yield and rejects traversal", () => {
  const { exports: e } = new WebAssembly.Instance(wasm);
  const enc = new TextEncoder(); const dec = new TextDecoder();
  const command = enc.encode('cat /workspace/feed.txt | grep "release ready" | head 1');
  new Uint8Array(e.memory.buffer, e.shell_input_ptr(), command.length).set(command);
  assert.equal(e.shell_start(e.shell_input_ptr(), command.length), 3);
  assert.deepEqual(JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len()))), { op: "vfs_get", path: "/workspace/feed.txt" });
  const body = enc.encode("release ready 1\nrelease ready 2\nother\n");
  new Uint8Array(e.memory.buffer, e.shell_response_ptr(), body.length).set(body);
  assert.equal(e.shell_resume(e.shell_response_ptr(), body.length), 0);
  assert.equal(dec.decode(new Uint8Array(e.memory.buffer, e.shell_output_ptr(), e.shell_output_len())), "release ready 1\n");

  const unsafe = enc.encode("cat /workspace/../../secrets");
  new Uint8Array(e.memory.buffer, e.shell_input_ptr(), unsafe.length).set(unsafe);
  assert.equal(e.shell_start(e.shell_input_ptr(), unsafe.length), 4);
});

test("edge shell permits head directly after the source", () => {
  const { exports: e } = new WebAssembly.Instance(wasm);
  const enc = new TextEncoder(); const dec = new TextDecoder();
  const command = enc.encode("fetch https://example.test/feed | head -n 1 > /r2/first-line.txt");
  new Uint8Array(e.memory.buffer, e.shell_input_ptr(), command.length).set(command);
  assert.equal(e.shell_start(e.shell_input_ptr(), command.length), 1);
  const body = enc.encode("first\nsecond\n");
  new Uint8Array(e.memory.buffer, e.shell_response_ptr(), body.length).set(body);
  assert.equal(e.shell_resume(e.shell_response_ptr(), body.length), 2);
  assert.deepEqual(JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len()))), {
    op: "vfs_put", path: "/r2/first-line.txt", bytes: 6,
  });
});

test("edge shell exposes bounded VFS list and delete yields", () => {
  const { exports: e } = new WebAssembly.Instance(wasm);
  const enc = new TextEncoder(); const dec = new TextDecoder();
  const list = enc.encode("ls /r2/reports/");
  new Uint8Array(e.memory.buffer, e.shell_input_ptr(), list.length).set(list);
  assert.equal(e.shell_start(e.shell_input_ptr(), list.length), 6);
  assert.deepEqual(JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len()))), { op: "vfs_list", path: "/r2/reports/" });
  const items = enc.encode("/r2/reports/a.txt\n/r2/reports/b.txt\n");
  new Uint8Array(e.memory.buffer, e.shell_response_ptr(), items.length).set(items);
  assert.equal(e.shell_resume(e.shell_response_ptr(), items.length), 0);
  assert.equal(dec.decode(new Uint8Array(e.memory.buffer, e.shell_output_ptr(), e.shell_output_len())), "/r2/reports/a.txt\n/r2/reports/b.txt\n");

  const remove = enc.encode("rm /r2/reports/a.txt");
  new Uint8Array(e.memory.buffer, e.shell_input_ptr(), remove.length).set(remove);
  assert.equal(e.shell_start(e.shell_input_ptr(), remove.length), 7);
  assert.deepEqual(JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len()))), { op: "vfs_del", path: "/r2/reports/a.txt" });
  assert.equal(e.shell_resume(e.shell_response_ptr(), 0), 0);
});

test("edge shell rejects unsupported stage order and pipeline injection", () => {
  const { exports: e } = new WebAssembly.Instance(wasm);
  const enc = new TextEncoder();
  for (const command of [
    "fetch https://example.test | head 2 | grep x",
    "fetch https://example.test | grep x | grep y",
    "cat /workspace/a > /r2/out | head 2",
    "cat /workspace/a; rm -rf /",
    "cat /workspace/a > /workspace/../../secret",
    "ls /workspace/../",
    "rm /workspace/../secret",
  ]) {
    const bytes = enc.encode(command);
    new Uint8Array(e.memory.buffer, e.shell_input_ptr(), bytes.length).set(bytes);
    assert.equal(e.shell_start(e.shell_input_ptr(), bytes.length), 4, command);
  }
});

test("edge shell grep uses bounded linear matching on repetitive input", () => {
  const { exports: e } = new WebAssembly.Instance(wasm);
  const enc = new TextEncoder(); const dec = new TextDecoder();
  const command = enc.encode('fetch https://example.test | grep "ababaca" | head 1');
  new Uint8Array(e.memory.buffer, e.shell_input_ptr(), command.length).set(command);
  assert.equal(e.shell_start(e.shell_input_ptr(), command.length), 1);
  const body = enc.encode(`${"ab".repeat(15_000)}abacb\n${"ab".repeat(15_000)}abaca\n`);
  new Uint8Array(e.memory.buffer, e.shell_response_ptr(), body.length).set(body);
  assert.equal(e.shell_resume(e.shell_response_ptr(), body.length), 0);
  assert.ok(dec.decode(new Uint8Array(e.memory.buffer, e.shell_output_ptr(), e.shell_output_len())).endsWith("ababaca\n"));
});
