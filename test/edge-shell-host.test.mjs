import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runEdgeShellWasm } from "../src/edge-shell-host.ts";

const shellModule = await WebAssembly.compile(await readFile(new URL("../src/vendor/edge-shell.wasm", import.meta.url)));
const encode = (value) => new TextEncoder().encode(value);

test("host dispatcher completes fetch, pipeline, and SQLite VFS write", async () => {
  const writes = [];
  const calls = [];
  const result = await runEdgeShellWasm(
    'fetch "https://public.example/feed" | grep -i release | head 2 > /workspace/releases.txt',
    {
      fetchUrl: async (url) => { calls.push(["fetch", url]); return encode("release A\nignore\nRELEASE B\nrelease C\n"); },
      vfsGet: async () => { throw new Error("unexpected read"); },
      vfsPut: async (path, bytes) => { writes.push([path, new TextDecoder().decode(bytes)]); },
    },
    shellModule,
  );
  assert.equal(result.is_error, undefined);
  assert.deepEqual(calls, [["fetch", "https://public.example/feed"]]);
  assert.deepEqual(writes, [["/workspace/releases.txt", "release A\nRELEASE B\n"]]);
  assert.match(result.output, /Wrote 20 bytes to \/workspace\/releases.txt/);
});

test("host dispatcher reads R2-backed source and writes back through the VFS boundary", async () => {
  const accesses = [];
  const result = await runEdgeShellWasm(
    "cat /r2/source.txt | grep release > /r2/result.txt",
    {
      fetchUrl: async () => { throw new Error("unexpected fetch"); },
      vfsGet: async (path) => { accesses.push(["get", path]); return encode("release 1\nignore\nrelease 2\n"); },
      vfsPut: async (path, bytes) => { accesses.push(["put", path, new TextDecoder().decode(bytes)]); },
    },
    shellModule,
  );
  assert.equal(result.is_error, undefined);
  assert.deepEqual(accesses, [["get", "/r2/source.txt"], ["put", "/r2/result.txt", "release 1\nrelease 2\n"]]);
});

test("host failures and unsupported syntax return errors without unintended VFS writes", async () => {
  let writes = 0;
  const host = {
    fetchUrl: async () => { throw new Error("fetch denied"); },
    vfsGet: async () => encode("data\n"),
    vfsPut: async () => { writes++; },
  };
  const fetchError = await runEdgeShellWasm("fetch https://private.example", host, shellModule);
  assert.equal(fetchError.is_error, true);
  assert.equal(fetchError.output, "fetch denied");
  const syntaxError = await runEdgeShellWasm("cat /workspace/a; rm -rf /", host, shellModule);
  assert.equal(syntaxError.is_error, true);
  assert.equal(writes, 0);
});
