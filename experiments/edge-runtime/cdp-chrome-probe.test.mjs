import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test("headless Chrome exposes a page CDP endpoint for DOM evaluation and screenshot", { timeout: 30_000 }, async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "erebus-cdp-chrome-"));
  const child = spawn(chrome, [
    "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank",
  ], { stdio: "ignore" });
  let socket;
  try {
    let port;
    for (let i = 0; i < 200; i++) {
      try {
        const active = await readFile(path.join(profile, "DevToolsActivePort"), "utf8");
        port = Number(active.split("\n")[0]);
        if (port) break;
      } catch {}
      if (child.exitCode !== null) throw new Error(`Chrome exited with ${child.exitCode}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(port, "Chrome did not expose a DevTools port");

    const targetsResponse = await fetch(`http://127.0.0.1:${port}/json/list`);
    assert.equal(targetsResponse.status, 200);
    const targets = await targetsResponse.json();
    const page = targets.find((target) => target.type === "page");
    assert.ok(page?.webSocketDebuggerUrl, "Chrome did not expose a page-level CDP WebSocket");

    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    let nextId = 1;
    const pending = new Map();
    socket.on("message", (raw) => {
      const packet = JSON.parse(raw.toString());
      if (!packet.id || !pending.has(packet.id)) return;
      const callbacks = pending.get(packet.id);
      pending.delete(packet.id);
      packet.error ? callbacks.reject(new Error(packet.error.message)) : callbacks.resolve(packet.result);
    });
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

    await call("Page.enable");
    await call("Runtime.enable");
    await call("Runtime.evaluate", {
      expression: "document.title='Erebus CDP POC'; document.body.innerHTML='<h1>CDP works</h1><button>Continue</button>'",
      returnByValue: true,
    });
    const evaluated = await call("Runtime.evaluate", {
      expression: "JSON.stringify({title:document.title, heading:document.querySelector('h1').innerText, button:document.querySelector('button').innerText})",
      returnByValue: true,
    });
    assert.deepEqual(JSON.parse(evaluated.result.value), {
      title: "Erebus CDP POC", heading: "CDP works", button: "Continue",
    });
    const shot = await call("Page.captureScreenshot", { format: "jpeg", quality: 60 });
    assert.ok(Buffer.from(shot.data, "base64").length > 100);
  } finally {
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else {
        child.once("exit", resolve);
        setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 2_000).unref();
      }
    });
    await rm(profile, { recursive: true, force: true });
  }
});
