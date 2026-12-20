/** Minimal page-level CDP adapter for direct WebSocket endpoints. */
import { isPrivateOrBlockedHost } from "./web-fetch.ts";
export type CdpResult = { output: string; is_error?: boolean; images?: Array<{ mime_type: string; data: string }> };
export type BrowserCdpSessionHooks = {
  onRemoteSessionCreated?: (sessionId: string, expiresAt: number) => Promise<void> | void;
  onRemoteSessionClosed?: (sessionId: string) => Promise<void> | void;
};

function validateRemoteUrl(raw: string): string {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only credential-free HTTP(S) URLs are allowed');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateOrBlockedHost(host)) throw new Error(`Refused private/internal host: ${host}`);
  return url.href;
}

/** Validates a page-level CDP WebSocket endpoint. Query-bearing URLs may only come from Worker secrets. */
export function validateCdpEndpoint(raw: string, { allowQuery = true }: { allowQuery?: boolean } = {}): string {
  const endpoint = new URL(raw);
  const host = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (endpoint.protocol !== "wss:" || endpoint.username || endpoint.password || isPrivateOrBlockedHost(host)) {
    throw new Error("CDP endpoint must be a public wss:// URL without embedded credentials");
  }
  if (!allowQuery && (endpoint.search || endpoint.hash)) {
    throw new Error("CDP URLs with query parameters must be configured using the Worker secret CDP_WS_URL");
  }
  return endpoint.href;
}

export class CdpPage {
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      let msg: any;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (!msg.id) {
        if (typeof msg.method === "string") {
          for (const listener of this.eventListeners.get(msg.method) || []) listener((msg.params || {}) as Record<string, unknown>);
        }
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer); this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error')); else p.resolve(msg.result || {});
    });
    ws.addEventListener('close', () => this.rejectAll(new Error('CDP connection closed')));
    ws.addEventListener('error', () => this.rejectAll(new Error('CDP WebSocket error')));
  }
  get isOpen(): boolean { return this.ws.readyState === WebSocket.OPEN; }
  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const listeners = this.eventListeners.get(method) || new Set();
    listeners.add(listener); this.eventListeners.set(method, listeners);
    return () => { listeners.delete(listener); if (listeners.size === 0) this.eventListeners.delete(method); };
  }
  static async connect(url: string): Promise<CdpPage> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP connect timeout')); }, 10_000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP connect failed')); }, { once: true });
    });
    return new CdpPage(ws);
  }
  static async connectFetcher(fetcher: Fetcher): Promise<CdpPage> {
    const response = await fetcher.fetch("http://host", { headers: { Upgrade: "websocket" } });
    if (!response.webSocket) throw new Error("Browser Run did not return a CDP WebSocket");
    response.webSocket.accept();
    return new CdpPage(response.webSocket);
  }
  private rejectAll(error: Error) { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); } this.pending.clear(); }
  call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP connection is not open'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))); }
    });
  }
  close() { this.rejectAll(new Error('CDP connection closed')); try { this.ws.close(1000, 'tool complete'); } catch {} }
}

export class BrowserCdpSession {
  private readonly hooks: BrowserCdpSessionHooks;
  constructor(hooks: BrowserCdpSessionHooks = {}) { this.hooks = hooks; }
  private page?: CdpPage;
  private endpoint = "";
  private remoteSessionId = "";
  private remoteBinding?: BrowserRun;
  snapshotVersion = 0;
  private cleanups: Array<() => void> = [];
  networkGuardInstalled = false;
  addCleanup(cleanup: () => void) { this.cleanups.push(cleanup); }
  private queue: Promise<void> = Promise.resolve();
  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await operation(); }
    finally { release(); }
  }
  async getPage(endpoint: string, browserBinding?: BrowserRun): Promise<CdpPage> {
    const key = browserBinding ? "cf-browser-run" : endpoint;
    if (this.page && (this.endpoint !== key || !this.page.isOpen)) await this.close();
    if (!this.page && browserBinding) {
      const session = await browserBinding.launch({ targets: true, keepAlive: 300_000 });
      try {
        this.remoteSessionId = session.sessionId;
        this.remoteBinding = browserBinding;
        await this.hooks.onRemoteSessionCreated?.(session.sessionId, Date.now() + 4 * 60_000);
        const target = session.targets?.find((candidate) => candidate.type === "page") || await browserBinding.devtools.newTarget(session.sessionId, "about:blank");
        const connection = await browserBinding.connectSession(session.sessionId, { targetId: target.id });
        this.page = await CdpPage.connectFetcher(connection.webSocket);
        this.endpoint = key;
      } catch (error) {
        this.page?.close(); this.page = undefined; this.endpoint = "";
        this.remoteSessionId = ""; this.remoteBinding = undefined;
        const result = await browserBinding.closeSession(session.sessionId).catch(() => undefined);
        if (result?.status === "closed") {
          try { await this.hooks.onRemoteSessionClosed?.(session.sessionId); } catch {}
        }
        throw error;
      }
    } else if (!this.page) {
      this.endpoint = key;
      this.page = await CdpPage.connect(endpoint);
    }
    return this.page;
  }
  async close(): Promise<void> {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.page?.close(); this.page = undefined; this.endpoint = "";
    this.snapshotVersion = 0;
    this.networkGuardInstalled = false;
    const sessionId = this.remoteSessionId;
    const binding = this.remoteBinding;
    this.remoteSessionId = ""; this.remoteBinding = undefined;
    if (sessionId && binding) {
      try {
        const result = await binding.closeSession(sessionId);
        if (result.status === "closed") await this.hooks.onRemoteSessionClosed?.(sessionId);
      } catch {
        // A persisted cleanup job remains as a durable fallback when close fails.
      }
    }
  }
}

const pageElements = "[...document.querySelectorAll('a,button,input,textarea,select,[role=button]')].filter(e=>e.getClientRects().length>0)";

async function waitForPageReady(page: CdpPage, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const ready = await page.call('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (ready.result?.value === 'complete' || ready.result?.value === 'interactive') return;
    } catch {
      // A navigation may destroy the execution context between a click and this poll.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
}

async function installRequestGuard(page: CdpPage, session: BrowserCdpSession): Promise<void> {
  if (session.networkGuardInstalled) return;
  const removeListener = page.on("Fetch.requestPaused", async (params) => {
    const requestId = String(params.requestId || "");
    const rawUrl = String((params.request as Record<string, unknown> | undefined)?.url || "");
    if (!requestId) return;
    let allowed = false;
    try {
      const requestUrl = new URL(rawUrl);
      const host = requestUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (requestUrl.username || requestUrl.password || isPrivateOrBlockedHost(host)) throw new Error("Blocked request host");
      allowed = ["http:", "https:", "ws:", "wss:"].includes(requestUrl.protocol);
    } catch { allowed = false; }
    await page.call(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", allowed ? { requestId } : { requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
  });
  try {
    await page.call("Network.enable");
    await page.call("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    session.addCleanup(removeListener);
    session.networkGuardInstalled = true;
  } catch (error) {
    removeListener();
    throw error;
  }
}

export async function browserTool(url: string, tool: string, args: Record<string, unknown>, session?: BrowserCdpSession, browserBinding?: BrowserRun): Promise<CdpResult> {
  if (session) return session.runExclusive(() => runBrowserTool(url, tool, args, session, browserBinding));
  return runBrowserTool(url, tool, args, undefined, browserBinding);
}

async function runBrowserTool(url: string, tool: string, args: Record<string, unknown>, session?: BrowserCdpSession, browserBinding?: BrowserRun): Promise<CdpResult> {
  let page: CdpPage | undefined;
  const ownsPage = !session;
  const activeSession = session || new BrowserCdpSession();
  try {
    if (tool === 'browser_close') { await activeSession.close(); return { output: "Browser CDP session closed." }; }
    // Validate the requested navigation before opening a remote browser session.
    // This avoids spending a Browser Run session on a URL we will refuse anyway.
    const target = tool === 'browser_open' ? validateRemoteUrl(String(args.url || '')) : undefined;
    if (!browserBinding) {
      validateCdpEndpoint(url);
    }
    page = await activeSession.getPage(url, browserBinding);
    await page.call('Page.enable'); await page.call('Runtime.enable');
    await installRequestGuard(page, activeSession);
    if (tool === 'browser_open') {
      const blockedUrls = [
        'http://localhost/*', 'https://localhost/*', 'http://*.localhost/*', 'https://*.localhost/*',
        'http://0.*/*', 'https://0.*/*', 'http://10.*/*', 'https://10.*/*', 'http://127.*/*', 'https://127.*/*',
        'http://169.254.*/*', 'https://169.254.*/*', 'http://192.168.*/*', 'https://192.168.*/*',
        'http://100.*/*', 'https://100.*/*',
        'http://metadata/*', 'https://metadata/*', 'http://*.internal/*', 'https://*.internal/*',
        'http://*.local/*', 'https://*.local/*', 'http://metadata.google.internal/*', 'https://metadata.google.internal/*',
      ];
      for (let second = 16; second <= 31; second++) blockedUrls.push(`http://172.${second}.*/*`, `https://172.${second}.*/*`);
      await page.call('Network.setBlockedURLs', { urls: blockedUrls });
      const vp = args.viewport as { width?: number; height?: number } | undefined;
      if (vp) await page.call('Emulation.setDeviceMetricsOverride', { width: Math.min(3840, Math.max(320, Number(vp.width) || 1280)), height: Math.min(2160, Math.max(240, Number(vp.height) || 800)), deviceScaleFactor: 1, mobile: false });
      const nav = await page.call('Page.navigate', { url: target });
      await waitForPageReady(page, 3000);
      const info = await page.call('Runtime.evaluate', { expression: 'JSON.stringify({url:location.href,title:document.title})', returnByValue: true });
      return { output: JSON.stringify({ ...JSON.parse(info.result?.value || '{}'), errorText: nav.errorText || null }) };
    }
    if (tool === 'browser_snapshot') {
      const version = ++activeSession.snapshotVersion;
      const r = await page.call('Runtime.evaluate', { returnByValue: true, expression: `(()=>{const es=${pageElements}.slice(0,150);window.__erebusRefs=es;return JSON.stringify({snapshot_id:'s${version}',url:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,12000),elements:es.map((e,i)=>({ref:'s${version}-e'+(i+1),tag:e.tagName,text:(e.innerText||e.getAttribute('aria-label')||e.value||'').trim().slice(0,180),href:e.href||undefined,type:e.type||undefined,placeholder:e.placeholder||undefined})).filter(x=>x.text||x.tag==='INPUT'||x.tag==='TEXTAREA')})})()` });
      return { output: r.result?.value || '{}' };
    }
    if (tool === 'browser_act') {
      const action = String(args.action || ''); const ref = String(args.ref || ''); const value = String(args.value || '');
      const match = /^s(\d+)-e(\d+)$/.exec(ref);
      if (!match || Number(match[1]) !== activeSession.snapshotVersion) return { output: "stale or invalid element reference; take a fresh browser_snapshot", is_error: true };
      const index = Number(match[2]) - 1;
      const expression = `(()=>{const e=window.__erebusRefs?.[${index}];if(!e||!e.isConnected)return 'stale element reference; take a fresh browser_snapshot';${action === 'click' ? `e.click();` : action === 'fill' || action === 'type' ? `e.focus();const v=${JSON.stringify(value)};const p=Object.getPrototypeOf(e);const d=Object.getOwnPropertyDescriptor(p,'value');if(d&&d.set){d.set.call(e,${action === 'type' ? "String(e.value||'')+v" : 'v'})}else{e.value=${action === 'type' ? "String(e.value||'')+v" : 'v'}}e.dispatchEvent(new InputEvent('input',{inputType:'insertText',data:v,bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));` : action === 'press' ? `e.focus();const k=${JSON.stringify(value)};e.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true}));e.dispatchEvent(new KeyboardEvent('keyup',{key:k,bubbles:true}));` : `return 'unsupported action';`}return 'ok'})()`;
      const r = await page.call('Runtime.evaluate', { expression, returnByValue: true });
      const waitMs = action === "click" || action === "press" ? Math.min(5000, Math.max(0, Number(args.wait_ms) || 0)) : 0;
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
      return { output: waitMs ? `${String(r.result?.value ?? '')} (waited ${waitMs} ms)` : String(r.result?.value ?? '') };
    }
    if (tool === 'browser_screenshot') {
      const r = await page.call('Page.captureScreenshot', { format: 'jpeg', quality: 55, captureBeyondViewport: false });
      if (!r.data || r.data.length > 1_400_000) throw new Error('Screenshot exceeds the 1 MiB attachment limit');
      return { output: 'Captured the current browser viewport.', images: [{ mime_type: 'image/jpeg', data: r.data }] };
    }
    if (tool === 'browser_eval') { const expression = String(args.expression || ''); if (expression.length > 4000) throw new Error('Expression exceeds 4000 characters'); const r = await page.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return { output: JSON.stringify(r.result?.value ?? r.result ?? null) }; }
    return { output: `Unknown browser tool: ${tool}`, is_error: true };
  } catch (error) { return { output: error instanceof Error ? error.message : String(error), is_error: true }; }
  finally { if (ownsPage) await activeSession.close(); }
}
