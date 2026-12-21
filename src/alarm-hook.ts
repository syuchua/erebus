/**
 * QuickJS-WASM sandboxed JavaScript hook runtime for Durable Object `alarm()`.
 *
 * Runs 100% on Cloudflare Workers Free Tier using statically imported
 * `@jitl/quickjs-wasmfile-release-sync` (zero `eval()` / `new Function()`).
 * Supports `async/await` host bridges (`ctx.fetch`, `ctx.fetchJson`, `ctx.sha256`)
 * via QuickJS native Promises (`vm.newPromise()` + `executePendingJobs()`).
 */

import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  shouldInterruptAfterDeadline,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { isPrivateOrBlockedHost } from "./web-fetch.ts";

export interface AlarmHookScheduleInfo {
  id: number;
  name: string;
  prompt: string;
}

export interface AlarmHookDecision {
  action: "skip" | "notify" | "llm";
  note?: string;
  title?: string;
  body?: string;
  prompt?: string;
}

export interface AlarmHookRunResult {
  ok: boolean;
  decision?: AlarmHookDecision;
  error?: string;
  nextState: Record<string, unknown>;
  stateChanged: boolean;
  logs: string[];
  fetchCount: number;
  durationMs: number;
}

export interface AlarmHookOptions {
  code: string;
  schedule: AlarmHookScheduleInfo;
  state: Record<string, unknown>;
  wasmModule?: WebAssembly.Module;
  fetchImpl?: typeof fetch;
  maxFetches?: number;
  cpuTimeoutMs?: number;
  wallTimeoutMs?: number;
}

export const ALARM_HOOK_TEMPLATES: Array<{ id: string; label: string; description: string; code: string }> = [
  {
    id: "github-watch",
    label: "GitHub 仓库巡检",
    description: "监控 Star / Issue / 最新 Release，无变化 0 Token 休眠",
    code: `// 监控 GitHub 仓库指标，无变动返回 skip（0 Token），有变动唤醒 LLM 分析
const repo = "syuchua/zpi";
const info = await ctx.fetchJson("https://api.github.com/repos/" + repo, {
  headers: { "User-Agent": "erebus-alarm-hook" }
});
const snap = info.stargazers_count + ":" + info.open_issues_count + ":" + info.forks_count;
const prev = ctx.state.get("snap");
ctx.log("repo=" + repo + " snap=" + snap + " prev=" + (prev || "none"));

if (snap === prev) {
  return { action: "skip", note: "无变更 (" + snap + ")" };
}
ctx.state.set("snap", snap);
return {
  action: "llm",
  prompt: "仓库 " + repo + " 指标变动：" + (prev || "首次") + " -> " + snap +
    "（Stars=" + info.stargazers_count + ", Issues=" + info.open_issues_count +
    ", Forks=" + info.forks_count + "）。请简短总结最新动态。"
};`,
  },
  {
    id: "webpage-diff",
    label: "网页内容变动监控",
    description: "计算页面正文 SHA-256，内容变化时才唤醒 LLM 总结",
    code: `// 抓取目标网页并计算哈希，仅在正文变动时唤醒 LLM
const url = "https://zpi.yuchu.me/changelog/";
const res = await ctx.fetch(url);
if (!res.ok) {
  return { action: "notify", title: "网页抓取异常", body: url + " HTTP " + res.status };
}
const hash = (await ctx.sha256(res.text)).slice(0, 16);
const prev = ctx.state.get("hash");
if (hash === prev) {
  return { action: "skip", note: "内容哈希未变 (" + hash + ")" };
}
ctx.state.set("hash", hash);
return {
  action: "llm",
  prompt: "目标页面 " + url + " 内容已更新（hash: " + (prev || "首次") + " -> " + hash +
    "）。以下是最新片段，请提炼变更要点：\\n\\n" + res.text.slice(0, 4000)
};`,
  },
  {
    id: "http-watchdog",
    label: "服务健康巡检（0 Token 直推）",
    description: "200 OK 静默休眠，异常时 0 Token 直接推手机告警",
    code: `// 服务探活：正常静默，异常直接 0 Token 推送告警
const target = "https://zpi.yuchu.me";
const res = await ctx.fetch(target);
const ok = res.ok;
const wasOk = ctx.state.get("ok");
ctx.state.set("ok", ok);

if (ok && wasOk === false) {
  return { action: "notify", title: "服务已恢复", body: target + " 恢复正常 (HTTP " + res.status + ")" };
}
if (!ok) {
  return { action: "notify", title: "服务告警", body: target + " 异常响应 HTTP " + res.status };
}
return { action: "skip", note: "HTTP " + res.status + " healthy" };`,
  },
];

const MAX_CODE_CHARS = 16_000;
const MAX_STATE_BYTES = 32 * 1024;
const MAX_FETCH_BODY_BYTES = 128 * 1024;
const MAX_REDIRECTS = 4;

let cachedModule: QuickJSWASMModule | null = null;
let cachedWasmRef: WebAssembly.Module | null = null;

async function getQuickJSModule(wasmModule?: WebAssembly.Module): Promise<QuickJSWASMModule> {
  if (cachedModule && (!wasmModule || cachedWasmRef === wasmModule)) {
    return cachedModule;
  }
  const variant = wasmModule ? newVariant(RELEASE_SYNC, { wasmModule }) : RELEASE_SYNC;
  cachedModule = await newQuickJSWASMModuleFromVariant(variant);
  cachedWasmRef = wasmModule || null;
  return cachedModule;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function validateHookFetchUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error(`Refused private/blocked host: ${parsed.hostname}`);
  }
  return parsed;
}

async function safeHookFetch(
  rawUrl: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; url: string; contentType: string; text: string }> {
  let current = validateHookFetchUrl(rawUrl).toString();
  const method = String(init.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "POST" && method !== "HEAD") {
    throw new Error(`Unsupported HTTP method in hook: ${method}`);
  }
  const headers: Record<string, string> = { "User-Agent": "erebus-alarm-hook/0.2" };
  if (init.headers && typeof init.headers === "object") {
    for (const [k, v] of Object.entries(init.headers)) {
      if (typeof v === "string" && k.toLowerCase() !== "host") headers[k] = v.slice(0, 512);
    }
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const resp = await fetchImpl(current, {
      method,
      headers,
      body: method === "POST" && typeof init.body === "string" ? init.body.slice(0, 32 * 1024) : undefined,
      redirect: "manual",
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      if (!loc) throw new Error(`HTTP ${resp.status} redirect missing Location`);
      const next = new URL(loc, current);
      validateHookFetchUrl(next.toString());
      current = next.toString();
      continue;
    }

    const buf = await resp.arrayBuffer();
    const sliced = buf.byteLength > MAX_FETCH_BODY_BYTES ? buf.slice(0, MAX_FETCH_BODY_BYTES) : buf;
    const text = new TextDecoder("utf-8", { fatal: false }).decode(sliced);
    return {
      ok: resp.ok,
      status: resp.status,
      url: current,
      contentType: resp.headers.get("content-type") || "",
      text,
    };
  }
  throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
}

/**
 * Normalizes user hook code into an async runner expression `(__runHook)(ctx)`:
 *  - `export default async function hook(ctx) { ... }` -> strips `export default`
 *  - `async function hook(ctx) { ... }` / `function hook(ctx) { ... }` -> invokes `hook(ctx)`
 *  - Bare body (`const x = ...; return { action: "skip" };`) -> wraps in `async (ctx) => { ... }`
 */
export function buildHookWrapperSource(rawCode: string): string {
  const trimmed = String(rawCode || "").trim();
  if (!trimmed) throw new Error("Hook code is empty");
  if (trimmed.length > MAX_CODE_CHARS) {
    throw new Error(`Hook code exceeds ${MAX_CODE_CHARS} character limit`);
  }

  if (/^export\s+default\s+/.test(trimmed)) {
    const stripped = trimmed.replace(/^export\s+default\s+/, "");
    return `(async (ctx) => { const __fn = (${stripped}); return await __fn(ctx); })`;
  }
  if (/(?:^|\n)\s*(?:async\s+)?function\s+hook\s*\(/.test(trimmed)) {
    return `(async (ctx) => {\n${trimmed}\nreturn await hook(ctx);\n})`;
  }
  return `(async (ctx) => {\n${trimmed}\n})`;
}

function normalizeDecision(raw: unknown): AlarmHookDecision {
  if (raw === false || raw === null || raw === undefined) {
    return { action: "skip", note: "hook returned empty/false" };
  }
  if (raw === true) {
    return { action: "llm" };
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s || s.toLowerCase() === "skip") return { action: "skip" };
    return { action: "llm", prompt: s };
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const act = String(obj.action || "llm").trim().toLowerCase();
    if (act === "skip") {
      return {
        action: "skip",
        note: typeof obj.note === "string" ? obj.note.slice(0, 500) : undefined,
      };
    }
    if (act === "notify") {
      const body = String(obj.body ?? obj.message ?? obj.text ?? "").trim();
      if (!body) throw new Error('Hook returning action="notify" must provide a non-empty `body` string');
      return {
        action: "notify",
        title: typeof obj.title === "string" ? obj.title.trim().slice(0, 140) : undefined,
        body: body.slice(0, 3500),
      };
    }
    if (act === "llm") {
      return {
        action: "llm",
        prompt: typeof obj.prompt === "string" && obj.prompt.trim() ? obj.prompt.trim().slice(0, 12000) : undefined,
        note: typeof obj.note === "string" ? obj.note.slice(0, 500) : undefined,
      };
    }
    throw new Error(`Invalid hook action "${act}". Expected "skip", "notify", or "llm".`);
  }
  throw new Error("Hook must return { action: 'skip' | 'notify' | 'llm', ... }");
}

function toQuickJsValue(vm: ReturnType<QuickJSWASMModule["newContext"]>, value: unknown): QuickJSHandle {
  if (value === null) return vm.null;
  if (value === undefined) return vm.undefined;
  if (typeof value === "boolean") return value ? vm.true : vm.false;
  if (typeof value === "number") return vm.newNumber(value);
  if (typeof value === "string") return vm.newString(value);
  const jsonStr = JSON.stringify(value);
  const parsed = vm.evalCode(`(${jsonStr})`);
  if (parsed.error) {
    parsed.error.dispose();
    return vm.undefined;
  }
  return parsed.value;
}

export async function runSandboxedAlarmHook(options: AlarmHookOptions): Promise<AlarmHookRunResult> {
  const startedAt = Date.now();
  const maxFetches = Math.min(Math.max(options.maxFetches ?? 10, 1), 16);
  const cpuTimeoutMs = Math.min(Math.max(options.cpuTimeoutMs ?? 4000, 200), 10000);
  const wallTimeoutMs = Math.min(Math.max(options.wallTimeoutMs ?? 15000, 1000), 25000);
  const fetchImpl = options.fetchImpl ?? fetch;

  const workingState: Record<string, unknown> = structuredClone(options.state || {});
  const initialStateJson = JSON.stringify(workingState);
  const logs: string[] = [];
  let fetchCount = 0;

  let wrappedSource: string;
  try {
    wrappedSource = buildHookWrapperSource(options.code);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      nextState: options.state || {},
      stateChanged: false,
      logs,
      fetchCount,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const QuickJS = await getQuickJSModule(options.wasmModule);
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + cpuTimeoutMs));
  const vm = runtime.newContext();

  interface PendingHostTask {
    deferred: ReturnType<typeof vm.newPromise>;
    promise: Promise<unknown>;
  }
  const pendingTasks: PendingHostTask[] = [];
  const disposableHandles: QuickJSHandle[] = [];

  try {
    const enqueueHostPromise = (promise: Promise<unknown>): QuickJSHandle => {
      const deferred = vm.newPromise();
      pendingTasks.push({ deferred, promise });
      return deferred.handle;
    };

    // Build `ctx` object inside QuickJS
    const ctxObj = vm.newObject();
    disposableHandles.push(ctxObj);

    // ctx.schedule
    const schedHandle = toQuickJsValue(vm, options.schedule);
    vm.setProp(ctxObj, "schedule", schedHandle);
    schedHandle.dispose();

    // ctx.now()
    const nowFn = vm.newFunction("now", () => vm.newNumber(Date.now()));
    vm.setProp(ctxObj, "now", nowFn);
    nowFn.dispose();

    // ctx.log(...)
    const logFn = vm.newFunction("log", (...argHandles) => {
      if (logs.length < 30) {
        const line = argHandles
          .map((h) => {
            const v = vm.dump(h);
            return typeof v === "string" ? v : JSON.stringify(v);
          })
          .join(" ")
          .slice(0, 400);
        logs.push(line);
      }
      return vm.undefined;
    });
    vm.setProp(ctxObj, "log", logFn);
    logFn.dispose();

    // ctx.state.{get, set, delete, all}
    const stateObj = vm.newObject();
    const stateGet = vm.newFunction("get", (kHandle) => {
      const k = String(vm.dump(kHandle) ?? "");
      return toQuickJsValue(vm, workingState[k]);
    });
    const stateSet = vm.newFunction("set", (kHandle, vHandle) => {
      const k = String(vm.dump(kHandle) ?? "").slice(0, 128);
      if (!k) return vm.undefined;
      const val = vm.dump(vHandle);
      workingState[k] = val === undefined ? null : val;
      if (JSON.stringify(workingState).length > MAX_STATE_BYTES) {
        delete workingState[k];
        throw new Error(`Hook state exceeds ${MAX_STATE_BYTES} byte limit`);
      }
      return vm.undefined;
    });
    const stateDelete = vm.newFunction("delete", (kHandle) => {
      const k = String(vm.dump(kHandle) ?? "");
      delete workingState[k];
      return vm.undefined;
    });
    const stateAll = vm.newFunction("all", () => toQuickJsValue(vm, workingState));
    vm.setProp(stateObj, "get", stateGet);
    vm.setProp(stateObj, "set", stateSet);
    vm.setProp(stateObj, "delete", stateDelete);
    vm.setProp(stateObj, "all", stateAll);
    stateGet.dispose();
    stateSet.dispose();
    stateDelete.dispose();
    stateAll.dispose();
    vm.setProp(ctxObj, "state", stateObj);
    stateObj.dispose();

    // ctx.sha256(str) -> Promise<string>
    const shaFn = vm.newFunction("sha256", (sHandle) => {
      const str = String(vm.dump(sHandle) ?? "");
      return enqueueHostPromise(sha256Hex(str));
    });
    vm.setProp(ctxObj, "sha256", shaFn);
    shaFn.dispose();

    // ctx.fetch(url, opts?) -> Promise<{ ok, status, url, contentType, text }>
    const fetchFn = vm.newFunction("fetch", (urlHandle, optsHandle) => {
      const url = String(vm.dump(urlHandle) ?? "");
      const opts = optsHandle ? (vm.dump(optsHandle) as Record<string, unknown>) : {};
      if (fetchCount >= maxFetches) {
        return enqueueHostPromise(Promise.reject(new Error(`Hook exceeded max fetch limit (${maxFetches})`)));
      }
      fetchCount += 1;
      return enqueueHostPromise(
        safeHookFetch(
          url,
          {
            method: typeof opts?.method === "string" ? opts.method : "GET",
            headers: (opts?.headers as Record<string, string>) || undefined,
            body: typeof opts?.body === "string" ? opts.body : undefined,
          },
          fetchImpl,
        ),
      );
    });
    vm.setProp(ctxObj, "fetch", fetchFn);
    fetchFn.dispose();

    // ctx.fetchJson(url, opts?) -> Promise<any>
    const fetchJsonFn = vm.newFunction("fetchJson", (urlHandle, optsHandle) => {
      const url = String(vm.dump(urlHandle) ?? "");
      const opts = optsHandle ? (vm.dump(optsHandle) as Record<string, unknown>) : {};
      if (fetchCount >= maxFetches) {
        return enqueueHostPromise(Promise.reject(new Error(`Hook exceeded max fetch limit (${maxFetches})`)));
      }
      fetchCount += 1;
      return enqueueHostPromise(
        safeHookFetch(
          url,
          {
            method: typeof opts?.method === "string" ? opts.method : "GET",
            headers: (opts?.headers as Record<string, string>) || undefined,
            body: typeof opts?.body === "string" ? opts.body : undefined,
          },
          fetchImpl,
        ).then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status} from ${res.url}`);
          return JSON.parse(res.text);
        }),
      );
    });
    vm.setProp(ctxObj, "fetchJson", fetchJsonFn);
    fetchJsonFn.dispose();

    // Expose `__erebusCtx` and evaluate the hook wrapper into a Promise
    vm.setProp(vm.global, "__erebusCtx", ctxObj);
    const evalRes = vm.evalCode(`
      globalThis.__erebusHookDone = false;
      globalThis.__erebusHookValue = undefined;
      globalThis.__erebusHookError = undefined;
      Promise.resolve((${wrappedSource})(globalThis.__erebusCtx)).then(
        (v) => { globalThis.__erebusHookValue = v; globalThis.__erebusHookDone = true; },
        (e) => { globalThis.__erebusHookError = String(e && e.message ? e.message : e); globalThis.__erebusHookDone = true; }
      );
    `);
    if (evalRes.error) {
      const errDump = vm.dump(evalRes.error);
      evalRes.error.dispose();
      throw new Error(typeof errDump === "object" && errDump && "message" in errDump ? String((errDump as { message: unknown }).message) : String(errDump));
    }
    evalRes.value.dispose();

    const deadline = startedAt + wallTimeoutMs;
    for (let tick = 0; tick < 36; tick++) {
      // Refresh per-slice CPU deadline before draining JS jobs
      runtime.setInterruptHandler(shouldInterruptAfterDeadline(Math.min(deadline, Date.now() + cpuTimeoutMs)));
      const jobsRes = runtime.executePendingJobs(100);
      if (jobsRes.error) {
        const errDump = vm.dump(jobsRes.error);
        jobsRes.error.dispose();
        throw new Error(typeof errDump === "object" && errDump && "message" in errDump ? String((errDump as { message: unknown }).message) : String(errDump));
      }

      const doneHandle = vm.getProp(vm.global, "__erebusHookDone");
      const isDone = Boolean(vm.dump(doneHandle));
      doneHandle.dispose();
      if (isDone) break;

      if (pendingTasks.length === 0) break;
      if (Date.now() > deadline) {
        throw new Error(`Hook exceeded wall timeout (${wallTimeoutMs} ms)`);
      }

      const batch = pendingTasks.splice(0, pendingTasks.length);
      const settled = await Promise.allSettled(batch.map((t) => t.promise));
      for (let i = 0; i < batch.length; i++) {
        const res = settled[i];
        const deferred = batch[i].deferred;
        if (res.status === "fulfilled") {
          const valHandle = toQuickJsValue(vm, res.value);
          deferred.resolve(valHandle);
          valHandle.dispose();
        } else {
          const reason = res.reason instanceof Error ? res.reason.message : String(res.reason);
          const errHandle = vm.newError(reason);
          deferred.reject(errHandle);
          errHandle.dispose();
        }
      }
    }

    const doneFinal = vm.getProp(vm.global, "__erebusHookDone");
    const completed = Boolean(vm.dump(doneFinal));
    doneFinal.dispose();
    if (!completed) {
      throw new Error("Hook did not resolve (unresolved promise or exceeded async step limit)");
    }

    const errHandle = vm.getProp(vm.global, "__erebusHookError");
    const hookErr = vm.dump(errHandle);
    errHandle.dispose();
    if (hookErr !== undefined) {
      throw new Error(String(hookErr));
    }

    const valHandle = vm.getProp(vm.global, "__erebusHookValue");
    const rawVal = vm.dump(valHandle);
    valHandle.dispose();

    const decision = normalizeDecision(rawVal);
    const nextStateJson = JSON.stringify(workingState);
    return {
      ok: true,
      decision,
      nextState: workingState,
      stateChanged: nextStateJson !== initialStateJson,
      logs,
      fetchCount,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      nextState: options.state || {},
      stateChanged: false,
      logs,
      fetchCount,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } finally {
    for (const t of pendingTasks) {
      try { t.deferred.dispose(); } catch {}
    }
    for (const h of disposableHandles) {
      try { h.dispose(); } catch {}
    }
    try { vm.dispose(); } catch {}
    try { runtime.dispose(); } catch {}
  }
}
