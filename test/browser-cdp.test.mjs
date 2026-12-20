import assert from "node:assert/strict";
import test from "node:test";
import { BrowserCdpSession, browserTool, validateCdpEndpoint } from "../src/browser-cdp.ts";

class MockWebSocket extends EventTarget {
  static OPEN = 1;
  static count = 0;
  static last;
  static eventDuringFetchEnable = false;
  readyState = 1;
  constructor(url) {
    super();
    MockWebSocket.count++;
    this.url = String(url);
    this.sent = [];
    MockWebSocket.last = this;
    queueMicrotask(() => this.dispatchEvent(new Event("open")));
  }
  accept() { this.readyState = 1; }
  send(raw) {
    const packet = JSON.parse(raw);
    this.sent.push(packet);
    if (packet.method === "Fetch.enable" && MockWebSocket.eventDuringFetchEnable) {
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ method: "Fetch.requestPaused", params: { requestId: "early-private", request: { url: "http://127.0.0.1/private" } } }) })));
    }
    let result = {};
    if (packet.method === "Runtime.evaluate") {
      const expression = packet.params.expression;
      const value = expression === "document.readyState" ? "complete"
        : expression.includes("snapshot_id:")
        ? JSON.stringify({ snapshot_id: expression.match(/snapshot_id:'(s\d+)'/)?.[1] || "s1", url: "https://example.test/", title: "Fixture", text: "Hello", elements: [{ ref: expression.match(/snapshot_id:'(s\d+)'/)?.[1] + "-e1", tag: "BUTTON", text: "Go" }] })
        : expression.includes("location.href,title:document.title") ? JSON.stringify({ url: "https://example.test/", title: "Fixture" })
        : expression.includes("(()=>") ? "ok"
        : expression.startsWith("2+") ? 4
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
    const snapshotData = JSON.parse(snapshot.output);
    assert.equal(snapshotData.elements[0].ref, "s1-e1");
    assert.equal((await browserTool(endpoint, "browser_act", { action: "click", ref: "s1-e1", wait_ms: 20 }, session)).output, "ok (waited 20 ms)");
    await browserTool(endpoint, "browser_snapshot", {}, session);
    const staleRef = await browserTool(endpoint, "browser_act", { action: "click", ref: "s1-e1" }, session);
    assert.equal(staleRef.is_error, true);
    assert.match(staleRef.output, /stale or invalid/);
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

test("admin endpoint policy rejects query credentials while Worker secrets may carry them", () => {
  assert.equal(validateCdpEndpoint("wss://browser.example.test/devtools/page/1", { allowQuery: false }), "wss://browser.example.test/devtools/page/1");
  assert.throws(() => validateCdpEndpoint("wss://browser.example.test/devtools/page/1?token=secret", { allowQuery: false }), /Worker secret CDP_WS_URL/);
  assert.equal(validateCdpEndpoint("wss://browser.example.test/devtools/page/1?token=secret"), "wss://browser.example.test/devtools/page/1?token=secret");
});

test("page request guard rejects private subresource URLs and continues public URLs", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  try {
    const session = new BrowserCdpSession();
    const endpoint = "wss://browser.example.test/devtools/page/guard";
    await browserTool(endpoint, "browser_open", { url: "https://example.test/" }, session);
    const socket = MockWebSocket.last;
    const event = (requestId, url) => socket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ method: "Fetch.requestPaused", params: { requestId, request: { url } } }),
    }));
    event("private-1", "http://127.0.0.1/admin");
    event("public-1", "https://cdn.example.test/app.js");
    event("private-ws", "wss://[::1]/socket");
    event("public-ws", "wss://socket.example.test/socket");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(socket.sent.some((packet) => packet.method === "Fetch.failRequest" && packet.params.requestId === "private-1"));
    assert.ok(socket.sent.some((packet) => packet.method === "Fetch.continueRequest" && packet.params.requestId === "public-1"));
    assert.ok(socket.sent.some((packet) => packet.method === "Fetch.failRequest" && packet.params.requestId === "private-ws"));
    assert.ok(socket.sent.some((packet) => packet.method === "Fetch.continueRequest" && packet.params.requestId === "public-ws"));
    await session.close();
  } finally { globalThis.WebSocket = previous; }
});

test("page request guard is listening before Fetch interception is enabled", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  MockWebSocket.eventDuringFetchEnable = true;
  try {
    await browserTool("wss://browser.example.test/devtools/page/early", "browser_open", { url: "https://example.test/" });
    assert.ok(MockWebSocket.last.sent.some((packet) => packet.method === "Fetch.failRequest" && packet.params.requestId === "early-private"));
  } finally {
    MockWebSocket.eventDuringFetchEnable = false;
    globalThis.WebSocket = previous;
  }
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

test("browser_open rejects an unsafe URL before launching Browser Run", async () => {
  let launches = 0;
  const binding = {
    launch: async () => { launches++; return { sessionId: "should-not-launch", targets: [] }; },
  };
  const result = await browserTool("", "browser_open", { url: "http://127.0.0.1/admin" }, undefined, binding);
  assert.equal(result.is_error, true);
  assert.match(result.output, /Refused private\/internal host/);
  assert.equal(launches, 0);
});

test("Browser Run sessions are closed when CDP WebSocket setup fails", async () => {
  let closed = false;
  const binding = {
    launch: async () => ({ sessionId: "failed-session", targets: [{ id: "page", type: "page" }] }),
    connectSession: async () => { throw new Error("target connect failed"); },
    closeSession: async () => { closed = true; return { status: "closed" }; },
  };
  const result = await browserTool("", "browser_snapshot", {}, new BrowserCdpSession(), binding);
  assert.equal(result.is_error, true);
  assert.match(result.output, /target connect failed/);
  assert.equal(closed, true);
});

test("Browser Run session hooks persist a fallback job and clear it after confirmed close", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  const events = [];
  const binding = {
    launch: async () => ({ sessionId: "hook-session", targets: [{ id: "page", type: "page" }] }),
    connectSession: async () => ({ webSocket: { fetch: async () => ({ webSocket: new MockWebSocket("http://host") }) } }),
    closeSession: async () => ({ status: "closed" }),
  };
  try {
    const session = new BrowserCdpSession({
      onRemoteSessionCreated: (id, expiresAt) => events.push(["created", id, expiresAt]),
      onRemoteSessionClosed: (id) => events.push(["closed", id]),
    });
    await session.getPage("", binding);
    assert.equal(events[0][0], "created");
    assert.equal(events[0][1], "hook-session");
    assert.ok(events[0][2] > Date.now());
    await session.close();
    assert.deepEqual(events.map(([kind, id]) => [kind, id]), [["created", "hook-session"], ["closed", "hook-session"]]);
  } finally { globalThis.WebSocket = previous; }
});

test("Browser Run cleanup hook remains pending when provider reports closing", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  let cleared = false;
  const binding = {
    launch: async () => ({ sessionId: "still-closing", targets: [{ id: "page", type: "page" }] }),
    connectSession: async () => ({ webSocket: { fetch: async () => ({ webSocket: new MockWebSocket("http://host") }) } }),
    closeSession: async () => ({ status: "closing" }),
  };
  try {
    const session = new BrowserCdpSession({ onRemoteSessionClosed: () => { cleared = true; } });
    await session.getPage("", binding);
    await session.close();
    assert.equal(cleared, false, "durable cleanup row should survive until the provider confirms closure");
  } finally { globalThis.WebSocket = previous; }
});

test("Browser Run cleanup hook remains pending when close fails", async () => {
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = MockWebSocket;
  let cleared = false;
  const binding = {
    launch: async () => ({ sessionId: "close-failed", targets: [{ id: "page", type: "page" }] }),
    connectSession: async () => ({ webSocket: { fetch: async () => ({ webSocket: new MockWebSocket("http://host") }) } }),
    closeSession: async () => { throw new Error("provider error"); },
  };
  try {
    const session = new BrowserCdpSession({ onRemoteSessionClosed: () => { cleared = true; } });
    await session.getPage("", binding);
    await session.close();
    assert.equal(cleared, false);
  } finally { globalThis.WebSocket = previous; }
});
