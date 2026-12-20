import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocketServer } from "ws";

test("standard WebSocket client can drive a CDP command/response session", { timeout: 10_000 }, async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let received = 0;
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const packet = JSON.parse(raw.toString());
      received++;
      let result = {};
      if (packet.method === "Runtime.evaluate") {
        result = { result: { type: "string", value: JSON.stringify({ title: "POC", heading: "CDP works" }) } };
      } else if (packet.method === "Page.captureScreenshot") {
        result = { data: Buffer.from("mock-jpeg").toString("base64") };
      }
      socket.send(JSON.stringify({ id: packet.id, result }));
      if (packet.method === "Page.navigate") {
        socket.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 } }));
      }
    });
  });

  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/devtools/page/poc`);
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const pending = new Map();
    const events = [];
    let nextId = 1;
    ws.addEventListener("message", (event) => {
      const packet = JSON.parse(String(event.data));
      if (packet.id && pending.has(packet.id)) {
        pending.get(packet.id)(packet.result);
        pending.delete(packet.id);
      } else if (packet.method) events.push(packet.method);
    });
    const call = (method, params = {}) => new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });

    await call("Page.enable");
    await call("Runtime.enable");
    await call("Page.navigate", { url: "https://example.test/" });
    const evalResult = await call("Runtime.evaluate", { expression: "JSON.stringify(document.title)" });
    const screenshot = await call("Page.captureScreenshot", { format: "jpeg", quality: 60 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(JSON.parse(evalResult.result.value).heading, "CDP works");
    assert.equal(Buffer.from(screenshot.data, "base64").toString(), "mock-jpeg");
    assert.ok(events.includes("Page.loadEventFired"));
    assert.equal(received, 5);
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
