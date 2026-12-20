import assert from "node:assert/strict";
import test from "node:test";
import { BrowserCdpSession, browserTool } from "../src/browser-cdp.ts";

class MockWebSocket extends EventTarget {
  static OPEN = 1;
  static count = 0;
  readyState = 1;
  constructor(url) {
    super();
    MockWebSocket.count++;
    this.url = String(url);
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  accept() { this.readyState = 1; }
  send(raw) {
    const packet = JSON.parse(raw);
    let result = {};
    if (packet.method === "Runtime.evaluate") {
      const expression = packet.params.expression;
      const value = expression === "document.readyState" ? "complete"
        : expression.includes("(()=>") ? "ok"
        : expression.includes("document.title")
        ? expression.includes("querySelectorAll") ? JSON.stringify({ title: "Fixture", text: "Hello", elements: [{ ref: "e1", tag: "BUTTON", text: "Go" }] }) : JSON.stringify({ url: "https://example.test/", title: "Fixture" })
        : expression.startsWith("2+") ? 4
          : expression.includes("querySelectorAll") ? JSON.stringify({ title: "Fixture", text: "Hello", elements: [{ ref: "e1", tag: "BUTTON", text: "Go" }] })
            : expression.includes("element not found") || expression.includes("unsupported action") ? "ok"
            : "ok";
      result = { result: { type: typeof value, value } };
    } else if (packet.method === "Page.captureScreenshot") result = { data: "anVwZWc=" };
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: packet.id, result }) })));
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

test("CDP adapter drives page operations over page-level WebSocket", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  try {
    const endpoint = "wss://browser.example.test/devtools/page/1";
    const session = new BrowserCdpSession();
    MockWebSocket.count = 0;
    const [opened, snapshot] = await Promise.all([
      browserTool(endpoint, "browser_open", { url: "https://example.test/" }, session),
      browserTool(endpoint, "browser_snapshot", {}, session),
    ]);
    assert.match(opened.output, /Fixture/);
    assert.match(snapshot.output, /\"e1\"/);
    assert.equal((await browserTool(endpoint, "browser_act", { action: "click", ref: "e1" }, session)).output, "ok");
    const screenshot = await browserTool(endpoint, "browser_screenshot", {}, session);
    assert.equal(screenshot.images?.[0]?.mime_type, "image/jpeg");
    assert.equal(screenshot.images?.[0]?.data, "anVwZWc=");
    assert.equal((await browserTool(endpoint, "browser_eval", { expression: "2+2" }, session)).output, "4");
    assert.equal(MockWebSocket.count, 1, "one browser connection should be reused for the full agent turn");
    assert.match((await browserTool(endpoint, "browser_close", {}, session)).output, /closed/);
    assert.match((await browserTool(endpoint, "browser_open", { url: "http://127.0.0.1/" })).output, /Refused private\/internal host/);
  } finally {
    globalThis.WebSocket = previous;
  }
});

test("CDP adapter rejects private or non-TLS connection endpoints", async () => {
  assert.match((await browserTool("wss://127.0.0.1/devtools/page/1", "browser_snapshot", {})).output, /public wss/);
  assert.match((await browserTool("wss://[::ffff:7f00:1]/devtools/page/1", "browser_snapshot", {})).output, /public wss/);
  assert.match((await browserTool("ws://browser.example.test/devtools/page/1", "browser_snapshot", {})).output, /public wss/);
});

test("Cloudflare Browser Run binding acquires, targets, reuses, and closes a native session", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  const calls = [];
  const socket = new MockWebSocket("http://host");
  socket.readyState = 0;
  const fetcher = { fetch: async (url, init) => {
    calls.push(["websocket-upgrade", url, init.headers.Upgrade]);
    return { webSocket: socket };
  } };
  const binding = {
    launch: async (options) => { calls.push(["launch", options]); return { sessionId: "browser-session-1", targets: [{ id: "page-1", type: "page" }] }; },
    connectSession: async (sessionId, options) => { calls.push(["connect", sessionId, options.targetId]); return { webSocket: fetcher }; },
    closeSession: async (sessionId) => { calls.push(["close", sessionId]); return { status: "closed" }; },
  };
  try {
    const session = new BrowserCdpSession();
    assert.match((await browserTool("", "browser_open", { url: "https://example.test" }, session, binding)).output, /Fixture/);
    assert.match((await browserTool("", "browser_snapshot", {}, session, binding)).output, /e1/);
    assert.equal(calls.filter(([name]) => name === "launch").length, 1);
    assert.deepEqual(calls.find(([name]) => name === "connect").slice(1), ["browser-session-1", "page-1"]);
    assert.ok(calls.some(([name, url, upgrade]) => name === "websocket-upgrade" && url === "http://host" && upgrade === "websocket"));
    assert.match((await browserTool("", "browser_close", {}, session, binding)).output, /closed/);
    assert.deepEqual(calls.at(-1), ["close", "browser-session-1"]);
  } finally {
    globalThis.WebSocket = previous;
  }
});

test("Browser Run creates a page when the launched session has no page target", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  const calls = [];
  const socket = new MockWebSocket("http://host"); socket.readyState = 0;
  const binding = {
    launch: async () => ({ sessionId: "empty-session", targets: [] }),
    devtools: { newTarget: async (sessionId, url) => { calls.push(["newTarget", sessionId, url]); return { id: "new-page", type: "page" }; } },
    connectSession: async (_sessionId, options) => { calls.push(["connect", options.targetId]); return { webSocket: { fetch: async () => ({ webSocket: socket }) } }; },
    closeSession: async (sessionId) => { calls.push(["close", sessionId]); return { status: "closed" }; },
  };
  try {
    const session = new BrowserCdpSession();
    await session.getPage("", binding);
    assert.deepEqual(calls[0], ["newTarget", "empty-session", "about:blank"]);
    assert.deepEqual(calls[1], ["connect", "new-page"]);
    await session.close();
    assert.deepEqual(calls.at(-1), ["close", "empty-session"]);
  } finally { globalThis.WebSocket = previous; }
});

test("Browser Run sessions are closed when CDP WebSocket setup fails", async () => {
  let closed = false;
  const binding = {
    launch: async () => ({ sessionId: "failed-session", targets: [{ id: "page", type: "page" }] }),
    connectSession: async () => ({ webSocket: { fetch: async () => ({ status: 500 }) } }),
    closeSession: async () => { closed = true; return { status: "closed" }; },
  };
  const result = await browserTool("", "browser_snapshot", {}, new BrowserCdpSession(), binding);
  assert.equal(result.is_error, true);
  assert.match(result.output, /did not return a CDP WebSocket/);
  assert.equal(closed, true);
});
