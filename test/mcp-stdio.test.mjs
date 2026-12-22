import assert from "node:assert/strict";
import test from "node:test";
import { handleJsonRpcLine } from "../scripts/mcp-stdio.mjs";

test("erebus mcp-stdio handles initialize, ping, and tools/list with descriptions and annotations", async () => {
  const init = await handleJsonRpcLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }),
  );
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.equal(init.result.serverInfo.name, "erebus");
  assert.equal(init.result.serverInfo.version, "0.3.0");

  const notif = await handleJsonRpcLine(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  );
  assert.equal(notif, null);

  const ping = await handleJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
  assert.deepEqual(ping.result, {});

  const list = await handleJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
  const tools = list.result.tools;
  assert.equal(tools.length, 6);
  for (const t of tools) {
    assert.ok(t.name.startsWith("erebus_"));
    assert.ok(t.description.length > 40);
    assert.ok(t.annotations?.title, `${t.name} should have MCP annotations`);
    const props = t.inputSchema?.properties || {};
    for (const [k, v] of Object.entries(props)) {
      assert.ok(v.description, `${t.name}.${k} must have parameter description`);
    }
  }
});

test("erebus mcp-stdio returns actionable error on tools/call when EREBUS_URL/TOKEN are unset", async () => {
  const res = await handleJsonRpcLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "erebus_memory_search", arguments: { query: "test" } },
    }),
    {},
  );
  assert.equal(res.id, 4);
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /EREBUS_URL/);
  assert.match(res.result.content[0].text, /EREBUS_TOKEN/);
});
