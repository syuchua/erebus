import { DurableObject } from "cloudflare:workers";
import {
  ZpiMcpClient,
  ZpiMcpServer,
  fetchSseTransport,
  type ZpiSessionState,
  type ZpiToolDefinition,
  type ZpiWasmRuntime,
  type ZpiWasmSession,
} from "./vendor/zpi-core.mjs";
import { getWasmRuntime } from "./wasm-loader.ts";
import { safeEdgeWebFetch } from "./web-fetch.ts";
import { BrowserCdpSession, browserTool, validateCdpEndpoint } from "./browser-cdp.ts";
import { runEdgeShellWasm } from "./edge-shell-host.ts";
import { closeBrowserRunSession, earliestAlarmTime, runtimeJobRetryDelay } from "./runtime-jobs.ts";
import edgeShellWasm from "./vendor/edge-shell.wasm";
import quickjsWasm from "./vendor/quickjs.wasm";
import { ALARM_HOOK_TEMPLATES, runSandboxedAlarmHook, type AlarmHookRunResult } from "./alarm-hook.ts";
import {
  mintCloudflareTurnIceServers,
  parseRtcSignalMessage,
  sanitizeRtcPlatform,
  sanitizeRtcRole,
  sanitizeRtcRoom,
  type RtcIceConfig,
  type RtcPeerMeta,
} from "./webrtc.ts";
import {
  deleteTelegramMessage,
  editTelegramMessage,
  formatTelegramProgressCard,
  sendTelegramChatAction,
  sendTelegramMessage,
  sendTelegramMessageWithId,
} from "./telegram.ts";
import { applyAiGatewayToRequest, normalizeGatewayBaseUrl } from "./ai-gateway.ts";
import {
  embedTextsWithBgeM3,
  packEmbedding,
  rankHybridMemories,
  type MemoryWithEmbedding,
  type RankedMemory,
} from "./workers-ai.ts";
import {
  dispatchNotifications,
  expandWebhookPrompt,
  summarizeInboundWebhookPayload,
  validateOptionalWebhookUrl,
  verifyGitHubHmacSha256,
  type NotifyDispatchResult,
} from "./notify.ts";
import type { ParsedEmail } from "./email-parser.ts";
import { DEFAULT_SOUL_PRESET, DEFAULT_SYSTEM_PROMPT, SOUL_PRESETS, getSoulPreset } from "./soul.ts";
import { BUILTIN_SLASH_COMMANDS, parseSlashInput, sanitizeAgentSlug } from "./slash-defs.ts";
import {
  constantTimeEqual,
  isAllowedRedirectUri,
  randomToken,
  sha256Hex,
  verifyPkceS256,
} from "./oauth.ts";
import type {
  ActivityRow,
  AgentConfig,
  AgentRunState,
  AgentStatus,
  CustomCommandRow,
  EmailRow,
  Env,
  McpServerRow,
  MemoryRow,
  OAuthClientPublic,
  OAuthTokenPublic,
  PublicAgentConfig,
  PublicMcpServer,
  PublicWebhook,
  ScheduleRow,
  SessionStatsSummary,
  SlashCommandInfo,
  SlashCommandResult,
  SoulPresetId,
  SoulPresetInfo,
  SoulRevisionRow,
} from "./types.ts";

const BUILTIN_TOOLS: ZpiToolDefinition[] = [
  {
    name: "memory_save",
    description: "Save or update a durable long-term memory entry in SQLite that persists across sessions and hibernation.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short descriptive title" },
        content: { type: "string", description: "Fact, preference, note, or context to remember" },
        tags: { type: "string", description: "Optional comma-separated tags" },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_search",
    description: "Search long-term SQLite memories by keyword across titles, content, and tags.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword or phrase to search (empty lists latest)" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_delete",
    description: "Delete a long-term memory entry by its numeric ID.",
    parameters: {
      type: "object",
      properties: { id: { type: "integer", minimum: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "schedule_create",
    description:
      "Schedule a one-shot or recurring Durable Object alarm. Optionally attach a sandboxed QuickJS `hook_code` that runs BEFORE waking the LLM (0 tokens when returning `{ action: 'skip', note }` or `{ action: 'notify', title, body }`; wakes LLM only on `{ action: 'llm', prompt }`). Hook API: `await ctx.fetch(url, init)` returns `{ ok, status, url, contentType, text }` where `res.text` is a plain STRING (NOT a function `res.text()`); `await ctx.fetchJson(url, init)` returns parsed JSON; `await ctx.sha256(str)`; synchronous `ctx.state.get(k)` / `ctx.state.set(k, v)`; `ctx.log(...)`.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short label for this schedule" },
        prompt: { type: "string", description: "Default instruction Erebus runs when waking LLM" },
        delay_seconds: { type: "integer", minimum: 10, maximum: 31536000, description: "Seconds from now to first run" },
        run_at_iso: { type: "string", description: "Optional ISO-8601 timestamp for first run (overrides delay_seconds)" },
        interval_seconds: { type: "integer", minimum: 0, maximum: 2592000, description: "0 for one-shot; >=60 for recurring interval" },
        hook_code: { type: "string", description: "Optional sandboxed JavaScript pre-LLM hook body returning { action: 'skip' | 'notify' | 'llm', ... }" },
      },
      required: ["name", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "schedule_update",
    description:
      "Update an existing Durable Object alarm's prompt, interval, enabled flag, or QuickJS pre-LLM `hook_code` (pass empty string to clear hook). Note: `await ctx.fetch(url)` returns `{ ok, status, text }` where `res.text` is a plain string (not a function), and `ctx.state.get/set` are synchronous.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "integer", minimum: 1 },
        name: { type: "string" },
        prompt: { type: "string" },
        interval_seconds: { type: "integer", minimum: 0, maximum: 2592000 },
        enabled: { type: "boolean" },
        hook_code: { type: "string" },
        reset_hook_state: { type: "boolean" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "schedule_list",
    description: "List all configured Durable Object alarms / autonomous schedules.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "schedule_delete",
    description: "Delete a scheduled alarm by numeric ID.",
    parameters: {
      type: "object",
      properties: { id: { type: "integer", minimum: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "web_fetch",
    description: "Fetch a public HTTP(S) URL from the Cloudflare edge with SSRF protection. Bulky pages are automatically indexed off-context by zpi-core.wasm BM25.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http(s) URL to fetch" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "current_time",
    description: "Return the current UTC ISO-8601 timestamp and epoch milliseconds.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "edge_sh",
    description: "Run a restricted Zig/WASM shell. Supports fetch/cat with optional grep/head and VFS redirection, ls /workspace|/r2/PREFIX/, and rm /workspace|/r2/PATH. Listings are capped at 100 entries per call. Network access is public HTTP(S) only.",
    parameters: { type: "object", properties: { command: { type: "string", maxLength: 4096 } }, required: ["command"], additionalProperties: false },
  },
  {
    name: "browser_open",
    description: "Navigate the configured remote CDP page to a public URL.",
    parameters: { type: "object", properties: { url: { type: "string" }, viewport: { type: "object", properties: { width: { type: "integer" }, height: { type: "integer" } } } }, required: ["url"], additionalProperties: false },
  },
  { name: "browser_snapshot", description: "Return a compact page text and interactive element snapshot from the configured CDP browser.", parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "browser_act", description: "Act on an exact ref from the most recent browser_snapshot (format sN-eN). Stale snapshot refs are rejected. Supported actions are click, fill, type, press. For click/press, optional wait_ms adds a bounded post-action settle delay (0–5000 ms).", parameters: { type: "object", properties: { action: { type: "string", enum: ["click", "fill", "type", "press"] }, ref: { type: "string" }, value: { type: "string" }, wait_ms: { type: "integer", minimum: 0, maximum: 5000 } }, required: ["action", "ref"], additionalProperties: false } },
  { name: "browser_screenshot", description: "Capture the current page viewport as JPEG data for visual inspection.", parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "browser_close", description: "Close the current remote browser CDP connection.", parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "browser_eval", description: "Evaluate a JavaScript expression in the current remote page. Use only for trusted pages and necessary inspection.", parameters: { type: "object", properties: { expression: { type: "string", maxLength: 4000 } }, required: ["expression"], additionalProperties: false } },
  {
    name: "email_list",
    description: "List or search recent emails received by this agent's Cloudflare Email Routing inbox.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional keyword filter across sender, subject, body, and summary" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "email_read",
    description: "Read the full parsed body, metadata, and AI summary of a received email by its numeric ID.",
    parameters: {
      type: "object",
      properties: { id: { type: "integer", minimum: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "notify_send",
    description: "Send a push notification to all configured outbound channels (Telegram, Bark iOS push, Feishu/Lark bot, and custom Webhook).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short notification title" },
        body: { type: "string", description: "Notification body text" },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
];

const INBOUND_MCP_TOOLS: ZpiToolDefinition[] = [
  {
    name: "erebus_memory_search",
    description: "Search Erebus's durable long-term SQLite memories.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "erebus_memory_save",
    description: "Save a durable memory entry into Erebus's SQLite store.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        tags: { type: "string" },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "erebus_schedule_list",
    description: "List Erebus's scheduled autonomous Durable Object alarms.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "erebus_schedule_create",
    description: "Create a new Durable Object alarm for Erebus.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        prompt: { type: "string" },
        delay_seconds: { type: "integer", minimum: 10 },
        interval_seconds: { type: "integer", minimum: 0 },
      },
      required: ["name", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "erebus_email_list",
    description: "List or search recent emails stored in Erebus's Cloudflare Email Routing inbox.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "erebus_ask",
    description: "Send a prompt to Erebus's edge zpi-core.wasm session and return the assistant reply.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

function defaultEndpointFor(provider: AgentConfig["provider"]): string {
  switch (provider) {
    case "openai":
      return "https://api.openai.com/v1/chat/completions";
    case "openai-responses":
      return "https://api.openai.com/v1/responses";
    case "anthropic":
      return "https://api.anthropic.com/v1/messages";
    case "gemini":
      return "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse";
  }
}

function maskKey(k: string): string {
  if (!k) return "";
  if (k.length <= 8) return "••••";
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

const SUBREQUEST_SOFT_BUDGET = 34;
const TELEGRAM_SLICE_MAX_MS = 45_000;
const TELEGRAM_LEASE_MS = 180_000;
const BROWSER_SESSION_FALLBACK_MS = 4 * 60_000;
const CONTINUE_CHECKPOINT_PROMPT =
  "[Edge continuation checkpoint: resume directly from the tool results above and complete the user's request without repeating completed tool calls.]";

interface TelegramTurnJobPayload {
  chat_id: string;
  reply_to_message_id?: number;
  status_msg_id?: number | null;
  prompt: string;
  source: string;
  steps_done: number;
  continuation: boolean;
  checkpoints: number;
  started_at: number;
  last_tools: string[];
}

export class ErebusAgent extends DurableObject<Env> {
  private sql: SqlStorage;
  private edgeShellModule?: WebAssembly.Module;
  private browserCdpSession: BrowserCdpSession;
  private turnBusy = false;
  private runState: AgentRunState = "IDLE";
  private activeTelegramAbort: AbortController | null = null;
  private telegramCancelRequested = false;
  private mcpPool = new Map<string, { url: string; token: string; client: ZpiMcpClient; connectedAt: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.browserCdpSession = new BrowserCdpSession({
      onRemoteSessionCreated: async (sessionId, expiresAt) => {
        this.sql.exec(
          "INSERT INTO runtime_jobs (id, owner, fn, payload, run_at, attempts) VALUES (?, 'browser', 'close_session', ?, ?, 0) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, run_at = excluded.run_at, attempts = 0",
          `browser:${sessionId}`, JSON.stringify({ session_id: sessionId }), Math.min(expiresAt, Date.now() + BROWSER_SESSION_FALLBACK_MS),
        );
        await this.reconcileAlarm();
      },
      onRemoteSessionClosed: async (sessionId) => {
        this.sql.exec("DELETE FROM runtime_jobs WHERE id = ? AND owner = 'browser'", `browser:${sessionId}`);
        await this.reconcileAlarm();
      },
    });
    // Allow hibernated WebSockets to answer "ping" -> "pong" without waking the DO.
    try {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    } catch {}
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS vfs_files (
          path TEXT PRIMARY KEY,
          content BLOB NOT NULL,
          size INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS schedules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          prompt TEXT NOT NULL,
          run_at INTEGER NOT NULL,
          interval_sec INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_run_at INTEGER,
          last_result TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS runtime_jobs (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          fn TEXT NOT NULL,
          payload TEXT NOT NULL DEFAULT '{}',
          run_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_runtime_jobs_run_at ON runtime_jobs(run_at);
        CREATE TABLE IF NOT EXISTS mcp_servers (
          name TEXT PRIMARY KEY,
          url TEXT NOT NULL,
          token TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS activity_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS soul_revisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          preset TEXT NOT NULL,
          prompt TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS custom_commands (
          name TEXT PRIMARY KEY,
          description TEXT NOT NULL DEFAULT '',
          template TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS oauth_clients (
          client_id TEXT PRIMARY KEY,
          client_secret_hash TEXT NOT NULL DEFAULT '',
          client_name TEXT NOT NULL,
          redirect_uris TEXT NOT NULL,
          token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS oauth_codes (
          code_hash TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          redirect_uri TEXT NOT NULL,
          code_challenge TEXT NOT NULL,
          code_challenge_method TEXT NOT NULL,
          scope TEXT NOT NULL,
          resource TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS oauth_tokens (
          token_id TEXT PRIMARY KEY,
          access_hash TEXT UNIQUE NOT NULL,
          refresh_hash TEXT UNIQUE NOT NULL,
          client_id TEXT NOT NULL,
          client_name TEXT NOT NULL,
          scope TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          access_expires_at INTEGER NOT NULL,
          refresh_expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS emails (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          message_id TEXT NOT NULL DEFAULT '',
          sender TEXT NOT NULL,
          recipient TEXT NOT NULL,
          subject TEXT NOT NULL,
          text_body TEXT NOT NULL DEFAULT '',
          attachments_json TEXT NOT NULL DEFAULT '[]',
          received_at INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'stored',
          ai_summary TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_emails_received_at ON emails(received_at DESC);
        CREATE TABLE IF NOT EXISTS webhooks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          secret TEXT NOT NULL,
          prompt_template TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1,
          last_triggered_at INTEGER,
          trigger_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
      `);
      // Safe online migration for hybrid semantic memory embeddings.
      const memCols = this.sql.exec<{ name: string }>("PRAGMA table_info(memories)").toArray();
      if (!memCols.some((c) => c.name === "embedding")) {
        this.sql.exec("ALTER TABLE memories ADD COLUMN embedding BLOB");
      }
      // Safe online migration for QuickJS pre-LLM alarm hooks.
      const schedCols = this.sql.exec<{ name: string }>("PRAGMA table_info(schedules)").toArray();
      if (!schedCols.some((c) => c.name === "hook_code")) {
        this.sql.exec("ALTER TABLE schedules ADD COLUMN hook_code TEXT NOT NULL DEFAULT ''");
      }
      if (!schedCols.some((c) => c.name === "hook_state")) {
        this.sql.exec("ALTER TABLE schedules ADD COLUMN hook_state TEXT NOT NULL DEFAULT '{}'");
      }
      if (!schedCols.some((c) => c.name === "last_hook_status")) {
        this.sql.exec("ALTER TABLE schedules ADD COLUMN last_hook_status TEXT NOT NULL DEFAULT ''");
      }
      // Constructor initialization runs for fetch, RPC, WebSocket and alarm entrypoints.
      // Recompute the platform's single alarm from durable rows after eviction/deploy.
      await this.reconcileAlarm();
    });
  }

  /**
   * Instance fields are intentionally disposable. Durable state lives in SQLite,
   * and each cold constructor completes schema/alarm restoration before requests
   * or RPC methods proceed. Live Browser Run/CDP and MCP sockets are never reused
   * after a DO hibernation/eviction.
   */

  // -------------------------------------------------------------------------
  // WebSocket Hibernation Broadcast & Lifecycle
  // -------------------------------------------------------------------------

  private setRunState(state: AgentRunState, detail = ""): void {
    this.runState = state;
    this.broadcastWs({
      type: "state",
      state,
      detail,
      busy: this.turnBusy,
      ts: Date.now(),
    });
  }

  private broadcastWs(payload: Record<string, unknown>): void {
    let encoded: string;
    try {
      encoded = JSON.stringify(payload);
    } catch {
      return;
    }
    const sockets = this.ctx.getWebSockets("client");
    for (const ws of sockets) {
      try {
        ws.send(encoded);
      } catch {
        try {
          ws.close(1011, "send failed");
        } catch {}
      }
    }
  }

  private readRtcMeta(ws: WebSocket): RtcPeerMeta | null {
    try {
      const att = ws.deserializeAttachment() as RtcPeerMeta | null;
      return att && att.kind === "rtc" ? att : null;
    } catch {
      return null;
    }
  }

  private getRtcRoomPeers(room: string): Array<{ ws: WebSocket; meta: RtcPeerMeta }> {
    const out: Array<{ ws: WebSocket; meta: RtcPeerMeta }> = [];
    for (const sock of this.ctx.getWebSockets(`rtc:${room}`)) {
      const meta = this.readRtcMeta(sock);
      if (meta) out.push({ ws: sock, meta });
    }
    return out;
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== "string") return;
    if (message === "ping") {
      try {
        ws.send("pong");
      } catch {}
      return;
    }

    const rtcMeta = this.readRtcMeta(ws);
    if (rtcMeta) {
      const sig = parseRtcSignalMessage(message);
      if (!sig) return;
      if (sig.type === "ping") {
        try {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        } catch {}
        return;
      }
      const peers = this.getRtcRoomPeers(rtcMeta.room);
      const envelope = JSON.stringify({
        ...sig,
        from: rtcMeta.peerId,
        from_role: rtcMeta.role,
        from_label: rtcMeta.label,
        room: rtcMeta.room,
        ts: Date.now(),
      });
      for (const peer of peers) {
        if (peer.meta.peerId === rtcMeta.peerId) continue;
        if (sig.to && peer.meta.peerId !== sig.to) continue;
        try {
          peer.ws.send(envelope);
        } catch {}
      }
      return;
    }

    try {
      const parsed = JSON.parse(message) as { type?: string };
      if (parsed.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", state: this.runState, busy: this.turnBusy, ts: Date.now() }));
      }
    } catch {}
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    const rtcMeta = this.readRtcMeta(ws);
    if (rtcMeta) {
      const leaveMsg = JSON.stringify({
        type: "peer_left",
        peer_id: rtcMeta.peerId,
        role: rtcMeta.role,
        room: rtcMeta.room,
        ts: Date.now(),
      });
      for (const peer of this.getRtcRoomPeers(rtcMeta.room)) {
        if (peer.meta.peerId === rtcMeta.peerId) continue;
        try {
          peer.ws.send(leaveMsg);
        } catch {}
      }
    }
    try {
      ws.close(code || 1000, reason || "");
    } catch {}
  }

  override webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws, 1011, "socket error");
  }

  private handleRtcWebSocketUpgrade(request: Request): Response {
    const upgrade = request.headers.get("upgrade") || "";
    if (upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }
    const url = new URL(request.url);
    const room = sanitizeRtcRoom(url.searchParams.get("room"));
    const role = sanitizeRtcRole(url.searchParams.get("role"));
    const label = (url.searchParams.get("label") || (role === "host" ? "Host Screen" : "Viewer")).trim().slice(0, 48);
    const control = role === "host" && (url.searchParams.get("control") === "1" || url.searchParams.get("control") === "true");
    const platform = sanitizeRtcPlatform(url.searchParams.get("platform"));
    const peerId = randomToken(role === "host" ? "host" : "view", 6);

    const existingPeers = this.getRtcRoomPeers(room);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const meta: RtcPeerMeta = { kind: "rtc", room, peerId, role, label, control, platform, joinedAt: Date.now() };
    this.ctx.acceptWebSocket(server, ["rtc", `rtc:${room}`]);
    server.serializeAttachment(meta);

    try {
      server.send(
        JSON.stringify({
          type: "rtc_welcome",
          room,
          peer_id: peerId,
          role,
          peers: existingPeers.map((p) => ({
            peer_id: p.meta.peerId,
            role: p.meta.role,
            label: p.meta.label,
            control: Boolean(p.meta.control),
            platform: p.meta.platform || "browser",
            joined_at: p.meta.joinedAt,
          })),
          ts: Date.now(),
        }),
      );
    } catch {}

    const joinMsg = JSON.stringify({
      type: "peer_joined",
      peer_id: peerId,
      role,
      label,
      control,
      platform,
      room,
      ts: Date.now(),
    });
    for (const peer of existingPeers) {
      try {
        peer.ws.send(joinMsg);
      } catch {}
    }

    this.logActivity("webrtc", `RTC ${role} joined room "${room}" (${peerId})`);
    return new Response(null, { status: 101, webSocket: client });
  }

  private handleWebSocketUpgrade(request: Request): Response {
    const upgrade = request.headers.get("upgrade") || "";
    if (upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ["client"]);
    try {
      server.send(
        JSON.stringify({
          type: "hello",
          agent_id: this.getAgentId(),
          state: this.runState,
          busy: this.turnBusy,
          ts: Date.now(),
        }),
      );
    } catch {}
    return new Response(null, { status: 101, webSocket: client });
  }

  // -------------------------------------------------------------------------
  // SQLite KV & Config Helpers
  // -------------------------------------------------------------------------

  private getKv(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private setKv(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private delKv(key: string): void {
    this.sql.exec("DELETE FROM kv WHERE key = ?", key);
  }

  private getAgentId(): string {
    return this.getKv("agent_id") || (this.env.EREBUS_AGENT_ID || "primary").trim() || "primary";
  }

  setAgentIdentity(agentId: string): void {
    const clean = sanitizeAgentSlug(agentId, "primary");
    if (this.getKv("agent_id") !== clean) {
      this.setKv("agent_id", clean);
    }
  }

  private logActivity(kind: string, summary: string, detail = ""): void {
    const ts = Date.now();
    this.sql.exec(
      "INSERT INTO activity_log (ts, kind, summary, detail) VALUES (?, ?, ?, ?)",
      ts,
      kind,
      summary.slice(0, 240),
      detail.slice(0, 4000),
    );
    this.sql.exec("DELETE FROM activity_log WHERE id NOT IN (SELECT id FROM activity_log ORDER BY id DESC LIMIT 200)");
    this.broadcastWs({ type: "activity", kind, summary: summary.slice(0, 240), ts });
  }

  private recordSoulRevision(preset: string, prompt: string, note: string): void {
    const latest = this.sql
      .exec<{ prompt: string; preset: string }>("SELECT preset, prompt FROM soul_revisions ORDER BY id DESC LIMIT 1")
      .toArray()[0];
    if (latest && latest.prompt === prompt && latest.preset === preset) return;
    this.sql.exec(
      "INSERT INTO soul_revisions (preset, prompt, note, created_at) VALUES (?, ?, ?, ?)",
      preset,
      prompt,
      note.slice(0, 120),
      Date.now(),
    );
    this.sql.exec("DELETE FROM soul_revisions WHERE id NOT IN (SELECT id FROM soul_revisions ORDER BY id DESC LIMIT 30)");
  }

  private loadConfig(): AgentConfig {
    const raw = this.getKv("config");
    const envProvider = this.env.LLM_PROVIDER || "openai";
    const defaults: AgentConfig = {
      provider: envProvider,
      endpoint: this.env.LLM_ENDPOINT || defaultEndpointFor(envProvider),
      model: this.env.LLM_MODEL || "gpt-4.1-mini",
      api_key: this.env.LLM_API_KEY || "",
      soul_preset: DEFAULT_SOUL_PRESET,
      system_prompt: DEFAULT_SYSTEM_PROMPT,
      thinking_level: "off",
      context_mode: "auto",
      max_tokens: 16384,
      max_steps: 64,
      telegram_chat_id: this.env.TELEGRAM_ALLOWED_CHAT_ID || "",
      edge_shell_enabled: false,
      browser_enabled: Boolean(this.env.BROWSER || this.env.CDP_WS_URL),
      browser_eval_enabled: false,
      browser_provider: this.env.CDP_WS_URL && !this.env.BROWSER ? "custom-cdp" : "cf-browser-run",
      browser_cdp_ws_url: this.env.CDP_WS_URL || "",
      ai_gateway_url: this.env.AI_GATEWAY_URL || "",
      ai_gateway_token: this.env.AI_GATEWAY_TOKEN || "",
      bark_url: "",
      feishu_webhook_url: "",
      notify_webhook_url: "",
      email_auto_triage: true,
      semantic_memory_enabled: Boolean(this.env.AI),
      cf_turn_key_id: this.env.CF_TURN_KEY_ID || "",
      cf_turn_api_token: this.env.CF_TURN_API_TOKEN || "",
    };
    if (!raw) return defaults;
    try {
      const parsed = JSON.parse(raw) as Partial<AgentConfig>;
      let storedCdpUrl = parsed.browser_cdp_ws_url ?? "";
      if (storedCdpUrl) {
        try {
          validateCdpEndpoint(storedCdpUrl, { allowQuery: false });
        } catch {
          // Migrate old or malformed UI values out of DO SQLite. Secret-backed env values remain separate.
          storedCdpUrl = "";
          parsed.browser_cdp_ws_url = "";
          this.setKv("config", JSON.stringify(parsed));
        }
      }
      const provider = parsed.provider || defaults.provider;
      const preset = parsed.soul_preset || defaults.soul_preset;
      const rawSteps = Number(parsed.max_steps);
      const maxSteps = Number.isFinite(rawSteps) && rawSteps >= 8 ? Math.min(200, Math.floor(rawSteps)) : defaults.max_steps;
      const rawMaxTokens = Number(parsed.max_tokens);
      const maxTokens =
        Number.isFinite(rawMaxTokens) && rawMaxTokens >= 512
          ? Math.min(65536, Math.floor(rawMaxTokens))
          : defaults.max_tokens;
      return {
        provider,
        endpoint: parsed.endpoint || defaults.endpoint || defaultEndpointFor(provider),
        model: parsed.model || defaults.model,
        api_key: parsed.api_key ?? defaults.api_key,
        soul_preset: preset,
        system_prompt: parsed.system_prompt || defaults.system_prompt,
        thinking_level: parsed.thinking_level || defaults.thinking_level,
        context_mode: parsed.context_mode || defaults.context_mode,
        max_tokens: maxTokens,
        max_steps: maxSteps,
        telegram_chat_id: parsed.telegram_chat_id ?? defaults.telegram_chat_id,
        edge_shell_enabled: parsed.edge_shell_enabled === true,
        browser_enabled: parsed.browser_enabled === true || (parsed.browser_enabled === undefined && defaults.browser_enabled),
        browser_eval_enabled: parsed.browser_eval_enabled === true,
        browser_provider: parsed.browser_provider === "custom-cdp" ? "custom-cdp" : (parsed.browser_provider === "cf-browser-run" ? "cf-browser-run" : defaults.browser_provider),
        browser_cdp_ws_url: storedCdpUrl || defaults.browser_cdp_ws_url,
        ai_gateway_url: parsed.ai_gateway_url ?? defaults.ai_gateway_url,
        ai_gateway_token: parsed.ai_gateway_token ?? defaults.ai_gateway_token,
        bark_url: parsed.bark_url ?? defaults.bark_url,
        feishu_webhook_url: parsed.feishu_webhook_url ?? defaults.feishu_webhook_url,
        notify_webhook_url: parsed.notify_webhook_url ?? defaults.notify_webhook_url,
        email_auto_triage: parsed.email_auto_triage ?? defaults.email_auto_triage,
        semantic_memory_enabled: parsed.semantic_memory_enabled ?? defaults.semantic_memory_enabled,
        cf_turn_key_id: parsed.cf_turn_key_id ?? defaults.cf_turn_key_id,
        cf_turn_api_token: parsed.cf_turn_api_token ?? defaults.cf_turn_api_token,
      };
    } catch {
      return defaults;
    }
  }

  private toPublicConfig(cfg: AgentConfig): PublicAgentConfig {
    const {
      api_key,
      browser_cdp_ws_url,
      ai_gateway_token,
      bark_url,
      feishu_webhook_url,
      notify_webhook_url,
      cf_turn_api_token,
      ...rest
    } = cfg;
    return {
      ...rest,
      has_api_key: Boolean(api_key),
      api_key_hint: maskKey(api_key),
      has_browser_cdp_ws_url: Boolean(browser_cdp_ws_url),
      has_ai_gateway_token: Boolean(ai_gateway_token),
      has_bark_url: Boolean(bark_url),
      bark_url_hint: bark_url ? maskKey(bark_url) : "",
      has_feishu_webhook: Boolean(feishu_webhook_url),
      has_notify_webhook: Boolean(notify_webhook_url),
      has_cf_turn: Boolean(cfg.cf_turn_key_id && cf_turn_api_token),
    };
  }

  private runSseTransport(
    cfg: AgentConfig,
    req: Parameters<typeof fetchSseTransport>[0],
    onChunk: Parameters<typeof fetchSseTransport>[1],
    options?: Parameters<typeof fetchSseTransport>[2],
  ): Promise<void> {
    const routed = applyAiGatewayToRequest(req, cfg.provider, cfg.ai_gateway_url, cfg.ai_gateway_token);
    return fetchSseTransport(routed, onChunk, options);
  }

  private loadSnapshot(): ZpiSessionState | null {
    const raw = this.getKv("session_snapshot");
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ZpiSessionState;
    } catch {
      return null;
    }
  }

  private saveSnapshot(session: ZpiWasmSession): ZpiSessionState {
    const snap = session.exportState();
    this.setKv("session_snapshot", JSON.stringify(snap));
    return snap;
  }

  // -------------------------------------------------------------------------
  // Ephemeral WASM Session Hydration (Zero-cost Hibernation)
  // -------------------------------------------------------------------------

  private async openHydratedSession(onSubrequest?: (count: number) => void): Promise<{
    rt: ZpiWasmRuntime;
    session: ZpiWasmSession;
    cfg: AgentConfig;
    mcpClients: ZpiMcpClient[];
    mcpRouters: Array<{
      isMcpTool: (name: string) => boolean;
      executeTool: (call: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<{
        output: string;
        is_error?: boolean;
        hint?: string;
      }>;
    }>;
    mcpStatus: Array<{ name: string; ok: boolean; tools: number; cached?: boolean; error?: string }>;
  }> {
    const rt = await getWasmRuntime();
    const cfg = this.loadConfig();

    const recentMems = this.sql
      .exec<MemoryRow>("SELECT id, title, content, tags, created_at, updated_at FROM memories ORDER BY updated_at DESC LIMIT 12")
      .toArray();
    const memContext =
      recentMems.length > 0
        ? "\n\n[Long-Term Memories]\n" +
          recentMems.map((m) => `- (#${m.id}) ${m.title}${m.tags ? ` [${m.tags}]` : ""}: ${m.content}`).join("\n")
        : "";

    const session = rt.createSession({
      provider: cfg.provider,
      endpoint: cfg.endpoint,
      model: cfg.model,
      api_key: cfg.api_key,
      system_prompt: cfg.system_prompt + memContext,
      max_tokens: cfg.max_tokens,
      thinking_level: cfg.thinking_level,
      context_mode: cfg.context_mode,
      compaction: { enabled: true, reserve_tokens: 16384, keep_recent_tokens: 20000 },
      tools: BUILTIN_TOOLS.filter((tool) => tool.name !== "browser_eval" || cfg.browser_eval_enabled),
    });

    const snap = this.loadSnapshot();
    if (snap) {
      try {
        session.importState(snap);
        if (session.stats().phase !== "idle") {
          session.abort({ keepPartialText: true });
        }
        session.updateConfig({
          provider: cfg.provider,
          endpoint: cfg.endpoint,
          model: cfg.model,
          api_key: cfg.api_key,
          system_prompt: cfg.system_prompt + memContext,
          max_tokens: cfg.max_tokens,
          thinking_level: cfg.thinking_level,
          context_mode: cfg.context_mode,
        });
      } catch (err) {
        this.logActivity("warn", "Failed to restore previous session snapshot; starting fresh", String(err));
      }
    }

    const servers = this.sql
      .exec<McpServerRow>("SELECT name, url, token, enabled, created_at FROM mcp_servers WHERE enabled = 1 ORDER BY name ASC")
      .toArray();

    const mcpClients: ZpiMcpClient[] = [];
    const mcpRouters: Array<{
      isMcpTool: (name: string) => boolean;
      executeTool: (call: { id: string; name: string; arguments: Record<string, unknown> }) => Promise<{
        output: string;
        is_error?: boolean;
        hint?: string;
      }>;
    }> = [];
    const mcpStatus: Array<{ name: string; ok: boolean; tools: number; cached?: boolean; error?: string }> = [];

    const connectFreshMcp = async (srv: McpServerRow, signal?: AbortSignal): Promise<ZpiMcpClient> => {
      onSubrequest?.(3); // initialize + notifications/initialized + tools/list
      const client = new ZpiMcpClient(rt, {
        url: srv.url,
        token: srv.token,
        namespace: srv.name,
        clientName: "erebus-edge",
      });
      await client.connect({ signal });
      this.mcpPool.set(srv.name, { url: srv.url, token: srv.token, client, connectedAt: Date.now() });
      return client;
    };

    await Promise.all(
      servers.map(async (srv) => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8_000);
        try {
          const pooled = this.mcpPool.get(srv.name);
          const canReuse =
            pooled &&
            pooled.url === srv.url &&
            pooled.token === srv.token &&
            pooled.client.tools.length > 0 &&
            Date.now() - pooled.connectedAt < 10 * 60 * 1000;

          let client = canReuse ? pooled.client : await connectFreshMcp(srv, ac.signal);
          let binding = client.attachToSession(session, { namespace: srv.name });
          mcpClients.push(client);
          mcpRouters.push({
            isMcpTool: (name) => binding.isMcpTool(name),
            executeTool: async (call) => {
              onSubrequest?.(1);
              try {
                const r = await binding.executeTool(call);
                return typeof r === "string" ? { output: r, is_error: false } : r;
              } catch (firstErr) {
                // Retry once with a fresh MCP handshake if pooled session expired.
                this.mcpPool.delete(srv.name);
                try {
                  client = await connectFreshMcp(srv);
                  binding = client.attachToSession(session, { namespace: srv.name });
                  onSubrequest?.(1);
                  const r2 = await binding.executeTool(call);
                  return typeof r2 === "string" ? { output: r2, is_error: false } : r2;
                } catch {
                  throw firstErr;
                }
              }
            },
          });
          mcpStatus.push({ name: srv.name, ok: true, tools: binding.registered.length, cached: Boolean(canReuse) });
        } catch (err) {
          this.mcpPool.delete(srv.name);
          const msg = err instanceof Error ? err.message : String(err);
          mcpStatus.push({ name: srv.name, ok: false, tools: 0, error: msg });
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    return { rt, session, cfg, mcpClients, mcpRouters, mcpStatus };
  }

  private async closeMcpClients(_clients: ZpiMcpClient[]): Promise<void> {
    // Connections stay pooled in `this.mcpPool` while the DO is warm to save
    // 4 subrequests per MCP server per turn (handshake + close).
  }

  // -------------------------------------------------------------------------
  // Built-in Edge Tool Dispatcher
  // -------------------------------------------------------------------------

  private async executeBuiltinTool(call: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<{ output: string; is_error?: boolean; hint?: string; images?: Array<{ mime_type: string; data: string }> }> {
    const args = call.arguments || {};
    switch (call.name) {
      case "memory_save": {
        const title = String(args.title || "").trim();
        const content = String(args.content || "").trim();
        const tags = String(args.tags || "").trim();
        if (!title || !content) return { output: "title and content are required", is_error: true };
        const row = await this.saveMemory(title, content, tags);
        return { output: `Saved memory #${row.id}: ${row.title}`, hint: "memory_save" };
      }
      case "memory_search": {
        const query = String(args.query || "").trim();
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
        const rows = await this.searchMemories(query, limit);
        if (rows.length === 0) return { output: "(no matching memories)", hint: "memory_search" };
        return {
          output: rows
            .map((m) => `#${m.id} ${m.title}${m.tags ? ` [${m.tags}]` : ""}${m.match_mode ? ` (${m.match_mode})` : ""}\n${m.content}`)
            .join("\n---\n"),
          hint: "memory_search",
        };
      }
      case "memory_delete": {
        const id = Number(args.id);
        const deleted = this.deleteMemory(id);
        return { output: deleted ? `Deleted memory #${id}` : `Memory #${id} not found`, is_error: !deleted };
      }
      case "schedule_create": {
        const name = String(args.name || "").trim();
        const prompt = String(args.prompt || "").trim();
        if (!name || !prompt) return { output: "name and prompt are required", is_error: true };
        let runAt = Date.now() + Math.max(Number(args.delay_seconds) || 60, 10) * 1000;
        if (typeof args.run_at_iso === "string" && args.run_at_iso.trim()) {
          const parsed = Date.parse(args.run_at_iso.trim());
          if (!Number.isFinite(parsed)) return { output: `Invalid run_at_iso: ${args.run_at_iso}`, is_error: true };
          runAt = Math.max(parsed, Date.now() + 5_000);
        }
        const intervalSec = Math.max(0, Math.floor(Number(args.interval_seconds) || 0));
        if (intervalSec > 0 && intervalSec < 60) {
          return { output: "Recurring interval_seconds must be at least 60 seconds (or 0 for one-shot).", is_error: true };
        }
        const hookCode = typeof args.hook_code === "string" ? args.hook_code.trim() : "";
        const row = await this.createSchedule({ name, prompt, run_at: runAt, interval_sec: intervalSec, hook_code: hookCode });
        return {
          output: `Scheduled #${row.id} "${row.name}" for ${new Date(row.run_at).toISOString()}${row.interval_sec ? ` (every ${row.interval_sec}s)` : " (one-shot)"}${hookCode ? " [QuickJS pre-LLM hook attached]" : ""}`,
          hint: "schedule_create",
        };
      }
      case "schedule_update": {
        const id = Number(args.id);
        if (!Number.isInteger(id) || id < 1) return { output: "Valid numeric schedule id is required", is_error: true };
        const updated = await this.updateSchedule(id, {
          name: typeof args.name === "string" ? args.name : undefined,
          prompt: typeof args.prompt === "string" ? args.prompt : undefined,
          interval_sec: args.interval_seconds !== undefined ? Number(args.interval_seconds) : undefined,
          enabled: typeof args.enabled === "boolean" ? args.enabled : undefined,
          hook_code: typeof args.hook_code === "string" ? args.hook_code : undefined,
          reset_hook_state: args.reset_hook_state === true,
        });
        return {
          output: `Updated schedule #${updated.id} "${updated.name}"${updated.hook_code ? " [QuickJS hook active]" : " [no hook]"}`,
          hint: "schedule_update",
        };
      }
      case "schedule_list": {
        const rows = this.listSchedules();
        if (rows.length === 0) return { output: "(no schedules configured)" };
        return {
          output: rows
            .map(
              (s) =>
                `#${s.id} [${s.enabled ? "ACTIVE" : "DONE"}] ${s.name} · next=${new Date(s.run_at).toISOString()}${s.interval_sec ? ` · every ${s.interval_sec}s` : ""}${s.hook_code ? ` · QuickJS Hook (${s.last_hook_status || "armed"})` : ""}\nPrompt: ${s.prompt}`,
            )
            .join("\n---\n"),
        };
      }
      case "schedule_delete": {
        const id = Number(args.id);
        const ok = await this.deleteSchedule(id);
        return { output: ok ? `Deleted schedule #${id}` : `Schedule #${id} not found`, is_error: !ok };
      }
      case "web_fetch": {
        return safeEdgeWebFetch(String(args.url || ""));
      }
      case "edge_sh": {
        const cfg = this.loadConfig();
        if (!cfg.edge_shell_enabled) return { output: "edge_sh is disabled in configuration", is_error: true };
        return this.executeEdgeShell(String(args.command || ""));
      }
      case "browser_open": case "browser_snapshot": case "browser_act": case "browser_screenshot": case "browser_eval": case "browser_close": {
        const cfg = this.loadConfig();
        if (!cfg.browser_enabled) return { output: "Browser tools are disabled in configuration", is_error: true };
        if (call.name === "browser_eval" && !cfg.browser_eval_enabled) return { output: "browser_eval is disabled. Enable it in /admin only for trusted pages.", is_error: true };
        const endpoint = cfg.browser_cdp_ws_url || this.env.CDP_WS_URL || "";
        const browserBinding = cfg.browser_provider === "cf-browser-run" ? this.env.BROWSER : undefined;
        if (!browserBinding && !endpoint) return { output: "Browser Run binding unavailable. Choose custom-cdp and configure a CDP WebSocket URL, or deploy with the BROWSER binding.", is_error: true };
        return browserTool(endpoint, call.name, args, this.browserCdpSession, browserBinding);
      }
      case "current_time": {
        const now = Date.now();
        return { output: JSON.stringify({ iso: new Date(now).toISOString(), epoch_ms: now }) };
      }
      case "email_list": {
        const query = String(args.query || "").trim();
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30);
        const rows = this.listEmails(limit, query);
        if (rows.length === 0) return { output: "(no matching emails in inbox)", hint: "email_list" };
        return {
          output: rows
            .map(
              (e) =>
                `#${e.id} [${new Date(e.received_at).toISOString()}] From: ${e.sender} · Subject: ${e.subject}${e.ai_summary ? `\nSummary: ${e.ai_summary.slice(0, 280)}` : `\nPreview: ${e.text_body.slice(0, 200)}`}`,
            )
            .join("\n---\n"),
          hint: "email_list",
        };
      }
      case "email_read": {
        const id = Number(args.id);
        const row = this.getEmail(id);
        if (!row) return { output: `Email #${id} not found`, is_error: true };
        return {
          output: [
            `Email #${row.id}`,
            `From: ${row.sender}`,
            `To: ${row.recipient}`,
            `Received: ${new Date(row.received_at).toISOString()}`,
            `Subject: ${row.subject}`,
            row.ai_summary ? `\n[AI Triage Summary]\n${row.ai_summary}` : "",
            `\n[Body]\n${row.text_body || "(empty body)"}`,
          ]
            .filter(Boolean)
            .join("\n"),
          hint: "email_read",
        };
      }
      case "notify_send": {
        const title = String(args.title || "").trim() || "Erebus";
        const body = String(args.body || "").trim();
        if (!body) return { output: "body is required", is_error: true };
        const res = await this.dispatchNotification(title, body, "tool");
        if (res.sent.length === 0 && res.failed.length === 0) {
          return { output: "No outbound notification channels configured (set Telegram, Bark, Feishu, or Webhook in /admin).", is_error: true };
        }
        return {
          output: `Notification dispatched: sent=[${res.sent.join(", ")}]${res.failed.length ? ` failed=${JSON.stringify(res.failed)}` : ""}`,
          is_error: res.sent.length === 0,
        };
      }
      default:
        return { output: `Unknown tool: ${call.name}`, is_error: true };
    }
  }

  private async executeEdgeShell(command: string): Promise<{ output: string; is_error?: boolean }> {
    try {
      if (!this.edgeShellModule) this.edgeShellModule = edgeShellWasm;
      const encoder = new TextEncoder(); const decoder = new TextDecoder();
      return runEdgeShellWasm(command, {
        fetchUrl: async (url) => {
          const fetched = await safeEdgeWebFetch(url, { maxBytes: 64 * 1024 - 128 });
          if (fetched.is_error) throw new Error(fetched.output.slice(0, 500));
          const split = fetched.output.indexOf("\n\n");
          return encoder.encode(split >= 0 ? fetched.output.slice(split + 2) : fetched.output);
        },
        vfsGet: (path) => this.readShellVfs(path),
        vfsPut: (path, bytes) => this.writeShellVfs(path, bytes),
        vfsList: (path) => this.listShellVfs(path),
        vfsDelete: (path) => this.deleteShellVfs(path),
      }, this.edgeShellModule);
    } catch (error) { return { output: error instanceof Error ? error.message : String(error), is_error: true }; }
  }

  private async readShellVfs(path: string): Promise<Uint8Array> {
    if (path.startsWith("/workspace/")) {
      const row = this.sql.exec<{ content: ArrayBuffer }>("SELECT content FROM vfs_files WHERE path = ?", path).toArray()[0];
      if (!row) throw new Error(`VFS file not found: ${path}`);
      return new Uint8Array(row.content);
    }
    if (path.startsWith("/r2/")) {
      if (!this.env.EREBUS_R2) throw new Error("R2 VFS is unavailable. Configure EREBUS_R2_BUCKET.");
      const object = await this.env.EREBUS_R2.get(this.shellR2Key(path));
      if (!object) throw new Error(`R2 object not found: ${path}`);
      if (object.size > 64 * 1024) throw new Error("R2 object exceeds the 64 KiB shell limit");
      const bytes = new Uint8Array(await object.arrayBuffer());
      if (bytes.byteLength > 64 * 1024) throw new Error("R2 object exceeds the 64 KiB shell limit");
      return bytes;
    }
    throw new Error(`Unsupported VFS path: ${path}`);
  }

  private async writeShellVfs(path: string, bytes: Uint8Array): Promise<void> {
    if (path.startsWith("/workspace/")) {
      if (bytes.byteLength > 64 * 1024) throw new Error("Workspace file exceeds 64 KiB limit");
      const usage = this.sql.exec<{ files: number; bytes: number | null }>("SELECT COUNT(*) AS files, SUM(size) AS bytes FROM vfs_files").toArray()[0];
      const existing = this.sql.exec<{ size: number }>("SELECT size FROM vfs_files WHERE path = ?", path).toArray()[0];
      const filesAfter = Number(usage?.files || 0) + (existing ? 0 : 1);
      const bytesAfter = Number(usage?.bytes || 0) - Number(existing?.size || 0) + bytes.byteLength;
      if (filesAfter > 128) throw new Error("Workspace VFS is limited to 128 files per agent");
      if (bytesAfter > 2 * 1024 * 1024) throw new Error("Workspace VFS is limited to 2 MiB per agent");
      const blob = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(blob).set(bytes);
      this.sql.exec(
        "INSERT INTO vfs_files (path, content, size, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET content = excluded.content, size = excluded.size, updated_at = excluded.updated_at",
        path,
        blob,
        bytes.byteLength,
        Date.now(),
      );
      return;
    }
    if (path.startsWith("/r2/")) {
      if (!this.env.EREBUS_R2) throw new Error("R2 VFS is unavailable. Configure EREBUS_R2_BUCKET.");
      await this.env.EREBUS_R2.put(this.shellR2Key(path), bytes, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
      return;
    }
    throw new Error(`Unsupported VFS path: ${path}`);
  }

  private async listShellVfs(path: string): Promise<string> {
    let entries: string[];
    let truncated = false;
    if (path.startsWith("/workspace/")) {
      const all = this.sql.exec<{ path: string }>("SELECT path FROM vfs_files ORDER BY path").toArray()
        .map((row) => row.path).filter((candidate) => candidate.startsWith(path));
      entries = all.slice(0, 100);
      truncated = all.length > 100;
    } else if (path.startsWith("/r2/")) {
      if (!this.env.EREBUS_R2) throw new Error("R2 VFS is unavailable. Configure EREBUS_R2_BUCKET.");
      const result = await this.env.EREBUS_R2.list({ prefix: this.shellR2Key(path), limit: 101 });
      entries = result.objects.slice(0, 100).map((object) => `/r2/${object.key.slice(`shards/${this.getAgentId()}/`.length)}`);
      truncated = result.truncated || result.objects.length > 100;
    } else throw new Error(`Unsupported VFS path: ${path}`);
    const encoder = new TextEncoder();
    const maxListingBytes = 32 * 1024;
    const visible: string[] = [];
    let visibleBytes = 0;
    for (const entry of entries) {
      const entryBytes = encoder.encode(`${entry}\n`).byteLength;
      if (visibleBytes + entryBytes > maxListingBytes) { truncated = true; break; }
      visible.push(entry);
      visibleBytes += entryBytes;
    }
    const note = truncated ? "[listing truncated; narrow the prefix]\n" : "";
    return `${visible.join("\n")}${visible.length ? "\n" : ""}${note}`;
  }

  private async deleteShellVfs(path: string): Promise<void> {
    if (path.startsWith("/workspace/")) {
      const result = this.sql.exec("DELETE FROM vfs_files WHERE path = ?", path);
      if (result.rowsWritten === 0) throw new Error(`VFS file not found: ${path}`);
      return;
    }
    if (path.startsWith("/r2/")) {
      if (!this.env.EREBUS_R2) throw new Error("R2 VFS is unavailable. Configure EREBUS_R2_BUCKET.");
      const key = this.shellR2Key(path);
      if (!await this.env.EREBUS_R2.head(key)) throw new Error(`VFS file not found: ${path}`);
      await this.env.EREBUS_R2.delete(key);
      return;
    }
    throw new Error(`Unsupported VFS path: ${path}`);
  }

  private shellR2Key(path: string): string {
    return `shards/${this.getAgentId()}/${path.slice("/r2/".length)}`;
  }

  // -------------------------------------------------------------------------
  // Durable Object Alarm Loop (Autonomous Wakeup + Live WS Push)
  // -------------------------------------------------------------------------

  private async reconcileAlarm(): Promise<number | null> {
    const scheduleRows = this.sql
      .exec<{ next_at: number | null }>("SELECT MIN(run_at) AS next_at FROM schedules WHERE enabled = 1")
      .toArray();
    const runtimeRows = this.sql
      .exec<{ next_at: number | null }>("SELECT MIN(run_at) AS next_at FROM runtime_jobs")
      .toArray();
    const nextAt = earliestAlarmTime(scheduleRows[0]?.next_at, runtimeRows[0]?.next_at);
    if (nextAt !== null) {
      await this.ctx.storage.setAlarm(Math.max(nextAt, Date.now() + 300));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
    return nextAt;
  }

  async enqueueTelegramTurn(input: {
    chat_id: string | number;
    prompt: string;
    reply_to_message_id?: number;
    source?: string;
  }): Promise<{ job_id: string; queued_ahead: number; status_msg_id: number | null }> {
    const chatId = String(input.chat_id || "").trim();
    const prompt = String(input.prompt || "").trim();
    if (!chatId || !prompt) throw new Error("chat_id and prompt are required");

    const cfg = this.loadConfig();
    if (!cfg.api_key) {
      const errMsg = "No LLM API key configured yet. Open /admin → Models & Keys to configure your model.";
      if (this.env.TELEGRAM_BOT_TOKEN) {
        await sendTelegramMessage(this.env.TELEGRAM_BOT_TOKEN, chatId, `❌ ${errMsg}`, {
          replyToMessageId: input.reply_to_message_id,
        });
      }
      throw new Error(errMsg);
    }

    const pendingRows = this.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM runtime_jobs WHERE owner = 'telegram' AND fn = 'run_turn'")
      .one();
    const queuedAhead = Number(pendingRows.c || 0) + (this.turnBusy && Number(pendingRows.c || 0) === 0 ? 1 : 0);

    let statusMsgId: number | null = null;
    if (this.env.TELEGRAM_BOT_TOKEN) {
      const initialText = formatTelegramProgressCard({
        phase: queuedAhead > 0 ? "QUEUED" : "WAKING_DO",
        model: cfg.model,
        detail: queuedAhead > 0 ? "已加入队列，等待前序任务完成…" : "已收到请求，正在边缘唤醒 DO 节点…",
        queuedAhead,
      });
      statusMsgId = await sendTelegramMessageWithId(this.env.TELEGRAM_BOT_TOKEN, chatId, initialText, {
        replyToMessageId: input.reply_to_message_id,
      });
    }

    const jobId = `tg:${Date.now()}:${randomToken("j", 4)}`;
    const payload: TelegramTurnJobPayload = {
      chat_id: chatId,
      reply_to_message_id: input.reply_to_message_id,
      status_msg_id: statusMsgId,
      prompt,
      source: input.source || "telegram",
      steps_done: 0,
      continuation: false,
      checkpoints: 0,
      started_at: Date.now(),
      last_tools: [],
    };
    this.sql.exec(
      "INSERT INTO runtime_jobs (id, owner, fn, payload, run_at, attempts) VALUES (?, 'telegram', 'run_turn', ?, ?, 0)",
      jobId,
      JSON.stringify(payload),
      Date.now() + 200,
    );
    await this.reconcileAlarm();
    this.logActivity("telegram", `Queued durable Telegram turn ${jobId}`, prompt.slice(0, 140));
    return { job_id: jobId, queued_ahead: queuedAhead, status_msg_id: statusMsgId };
  }

  async cancelTelegramTasks(): Promise<{ cancelled: number; was_running: boolean }> {
    const rows = this.sql
      .exec<{ id: string; payload: string }>(
        "SELECT id, payload FROM runtime_jobs WHERE owner = 'telegram' AND fn = 'run_turn'",
      )
      .toArray();
    const wasRunning = Boolean(this.activeTelegramAbort);
    this.telegramCancelRequested = true;
    try {
      this.activeTelegramAbort?.abort();
    } catch {}
    if (rows.length > 0) {
      this.sql.exec("DELETE FROM runtime_jobs WHERE owner = 'telegram' AND fn = 'run_turn'");
      await this.reconcileAlarm();
      if (this.env.TELEGRAM_BOT_TOKEN) {
        for (const r of rows) {
          try {
            const p = JSON.parse(r.payload) as TelegramTurnJobPayload;
            if (p.status_msg_id) {
              await editTelegramMessage(
                this.env.TELEGRAM_BOT_TOKEN,
                p.chat_id,
                p.status_msg_id,
                formatTelegramProgressCard({
                  phase: "CANCELLED",
                  detail: "任务已由 /stop 中止。",
                  elapsedMs: Date.now() - (p.started_at || Date.now()),
                  step: p.steps_done,
                  checkpoints: p.checkpoints,
                }),
              );
            }
          } catch {}
        }
      }
    }
    if (rows.length > 0 || wasRunning) {
      this.logActivity("telegram", `Cancelled ${rows.length} Telegram job(s)`);
    }
    return { cancelled: rows.length, was_running: wasRunning };
  }

  private async runTelegramTurnJob(job: { id: string; payload: string; attempts: number }): Promise<void> {
    let data: TelegramTurnJobPayload;
    try {
      data = JSON.parse(job.payload) as TelegramTurnJobPayload;
    } catch {
      this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
      return;
    }

    const botToken = this.env.TELEGRAM_BOT_TOKEN || "";
    const cfg = this.loadConfig();

    const finishWithError = async (errMsg: string) => {
      this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
      this.logActivity("error", "Telegram durable turn failed", errMsg);
      if (botToken) {
        if (data.status_msg_id) {
          await editTelegramMessage(
            botToken,
            data.chat_id,
            data.status_msg_id,
            formatTelegramProgressCard({
              phase: "ERROR",
              model: cfg.model,
              detail: errMsg.slice(0, 1200),
              elapsedMs: Date.now() - data.started_at,
              step: data.steps_done,
              checkpoints: data.checkpoints,
              recentTools: data.last_tools,
            }),
          );
        }
        await sendTelegramMessage(botToken, data.chat_id, `❌ Erebus error: ${errMsg}`, {
          replyToMessageId: data.reply_to_message_id,
        });
      }
    };

    if (job.attempts >= 3) {
      await finishWithError("任务多次在边缘节点重启中断，请重试或发送 /status 查看日志。");
      return;
    }

    if (this.turnBusy) {
      this.sql.exec("UPDATE runtime_jobs SET run_at = ? WHERE id = ?", Date.now() + 5_000, job.id);
      if (botToken && data.status_msg_id) {
        await editTelegramMessage(
          botToken,
          data.chat_id,
          data.status_msg_id,
          formatTelegramProgressCard({
            phase: "QUEUED",
            model: cfg.model,
            detail: "当前有其他对话正在执行，等待接管中…",
            elapsedMs: Date.now() - data.started_at,
            step: data.steps_done,
          }),
        );
      }
      return;
    }

    if (!cfg.api_key) {
      await finishWithError("No LLM API key configured yet. Open /admin → Models & Keys.");
      return;
    }

    // Acquire a durable lease on this job so concurrent alarms won't double-run while slow LLM calls stream.
    this.sql.exec(
      "UPDATE runtime_jobs SET attempts = attempts + 1, run_at = ? WHERE id = ?",
      Date.now() + TELEGRAM_LEASE_MS,
      job.id,
    );

    const isJobCancelled = (): boolean => {
      if (this.telegramCancelRequested) return true;
      const exists = this.sql.exec<{ id: string }>("SELECT id FROM runtime_jobs WHERE id = ?", job.id).toArray();
      return exists.length === 0;
    };

    const ac = new AbortController();
    this.activeTelegramAbort = ac;
    this.telegramCancelRequested = false;
    this.turnBusy = true;
    this.setRunState("WAKING_DO", data.continuation ? "telegram resume" : "telegram");

    let subrequestsUsed = 0;
    const countSubrequest = (n = 1) => {
      subrequestsUsed += n;
    };

    let lastStatusPushAt = 0;
    let lastTypingAt = 0;
    let currentPhase: "WAKING_DO" | "THINKING" | "TOOL_CALL" | "CHECKPOINT" = "WAKING_DO";
    let currentDetail = data.continuation ? "正在从断点快照恢复思考…" : "正在装载 WASM 上下文…";
    let stepsDone = data.steps_done || 0;
    let streamedChars = 0;
    const recentTools = [...(data.last_tools || [])];
    const sliceStartedAt = Date.now();

    const pushProgress = async (
      phase: "WAKING_DO" | "THINKING" | "TOOL_CALL" | "CHECKPOINT",
      detail: string,
      force = false,
    ) => {
      currentPhase = phase;
      currentDetail = detail;
      if (!botToken) return;
      const now = Date.now();
      const canSpend = subrequestsUsed < SUBREQUEST_SOFT_BUDGET - 4;
      if (force || (now - lastStatusPushAt >= 6_000 && canSpend)) {
        lastStatusPushAt = now;
        if (data.status_msg_id) {
          countSubrequest(1);
          await editTelegramMessage(
            botToken,
            data.chat_id,
            data.status_msg_id,
            formatTelegramProgressCard({
              phase,
              model: cfg.model,
              detail,
              step: stepsDone,
              maxSteps: cfg.max_steps,
              elapsedMs: now - data.started_at,
              checkpoints: data.checkpoints,
              recentTools,
            }),
          );
        }
      }
      if ((force || now - lastTypingAt >= 8_000) && canSpend) {
        lastTypingAt = now;
        countSubrequest(1);
        await sendTelegramChatAction(botToken, data.chat_id, "typing");
      }
    };

    const heartbeatTimer = setInterval(() => {
      if (isJobCancelled()) {
        ac.abort();
        return;
      }
      const suffix = streamedChars > 0 ? `（已生成约 ${streamedChars} 字）` : "";
      void pushProgress(currentPhase, `${currentDetail}${suffix}`, false);
    }, 7_000);

    const { session, mcpClients, mcpRouters } = await this.openHydratedSession(countSubrequest);
    try {
      const promptToPush = data.continuation ? CONTINUE_CHECKPOINT_PROMPT : data.prompt;
      session.pushUser(promptToPush);
      await pushProgress("THINKING", data.continuation ? "已恢复断点快照，继续执行…" : "正在请求模型思考…", true);

      const maxSteps = cfg.max_steps;
      let finished = false;
      let checkpointed = false;
      let finalText = "";

      while (stepsDone < maxSteps) {
        if (isJobCancelled() || ac.signal.aborted) {
          session.abort({ keepPartialText: true });
          this.saveSnapshot(session);
          this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
          if (botToken && data.status_msg_id) {
            await editTelegramMessage(
              botToken,
              data.chat_id,
              data.status_msg_id,
              formatTelegramProgressCard({
                phase: "CANCELLED",
                model: cfg.model,
                detail: "已中止当前任务（已保留已生成的上下文快照）。",
                elapsedMs: Date.now() - data.started_at,
                step: stepsDone,
                checkpoints: data.checkpoints,
              }),
            );
          }
          finished = true;
          break;
        }

        const action = session.step();
        stepsDone += 1;

        if (action.action === "http_request") {
          const hitSubrequestCap = subrequestsUsed >= SUBREQUEST_SOFT_BUDGET;
          const hitSliceTimeCap = stepsDone > data.steps_done + 1 && Date.now() - sliceStartedAt >= TELEGRAM_SLICE_MAX_MS;
          if (hitSubrequestCap || hitSliceTimeCap) {
            this.saveSnapshot(session);
            const nextPayload: TelegramTurnJobPayload = {
              ...data,
              steps_done: stepsDone - 1,
              continuation: true,
              checkpoints: (data.checkpoints || 0) + 1,
              last_tools: recentTools.slice(-8),
            };
            this.sql.exec(
              "UPDATE runtime_jobs SET payload = ?, run_at = ?, attempts = 0 WHERE id = ?",
              JSON.stringify(nextPayload),
              Date.now() + 400,
              job.id,
            );
            this.logActivity(
              "telegram",
              `Telegram checkpoint #${nextPayload.checkpoints} (step ${stepsDone - 1}, subreq ${subrequestsUsed})`,
            );
            await pushProgress(
              "CHECKPOINT",
              `已保存 WASM 快照，自动切换新边缘实例继续执行（#${nextPayload.checkpoints}）…`,
              true,
            );
            checkpointed = true;
            finished = true;
            break;
          }

          this.setRunState("THINKING", cfg.model);
          streamedChars = 0;
          await pushProgress("THINKING", "模型推理中…", stepsDone === 1);
          countSubrequest(1);
          await this.runSseTransport(
            cfg,
            action,
            (chunk) => {
              const events = session.feedSse(chunk);
              for (const ev of events) {
                if (ev.type === "text_delta" || ev.type === "thinking_delta") {
                  streamedChars += String((ev as { text?: string }).text || "").length;
                }
              }
            },
            {
              retries: 2,
              signal: ac.signal,
              onRetry: () => countSubrequest(1),
            },
          );
          session.finishStream();
        } else if (action.action === "tool_calls") {
          const names = action.calls.map((c) => c.name);
          for (const n of names) {
            recentTools.push(n);
            if (recentTools.length > 8) recentTools.shift();
          }
          this.setRunState("TOOL_CALL", names.join(", "));
          await pushProgress("TOOL_CALL", `正在调用工具：${names.join(", ")}`, true);

          const results = await Promise.all(
            action.calls.map(async (call) => {
              try {
                for (const r of mcpRouters) {
                  if (r.isMcpTool(call.name)) {
                    countSubrequest(1);
                    return await r.executeTool(call);
                  }
                }
                if (call.name === "web_fetch") countSubrequest(2);
                if (call.name === "edge_sh") countSubrequest(8);
                if (call.name.startsWith("browser_")) countSubrequest(4);
                return await this.executeBuiltinTool(call);
              } catch (toolErr) {
                const emsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
                return { output: `Tool error: ${emsg}`, is_error: true };
              }
            }),
          );

          for (let idx = 0; idx < action.calls.length; idx++) {
            const call = action.calls[idx];
            const result = results[idx];
            session.submitToolResult({
              tool_call_id: call.id,
              tool_name: call.name,
              output: result.output ?? "",
              is_error: Boolean(result.is_error),
              hint: result.hint ?? "",
              images: (result as { images?: Array<{ mime_type: string; data: string }> }).images,
            });
          }
        } else if (action.action === "done" || action.action === "idle") {
          finalText = action.action === "done" ? action.text : "";
          const hitLength = action.action === "done" && action.stop_reason === "length";
          if (hitLength) {
            finalText += `\n\n[⚠️ 输出达到 max_tokens (${cfg.max_tokens}) 上限，可在 /admin → Models & Keys 调大 Max Output Tokens]`;
          }
          this.saveSnapshot(session);
          this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
          this.logActivity(data.source || "telegram", `Telegram turn complete (${cfg.model})`, finalText.slice(0, 300));
          this.broadcastWs({ type: "session_updated", reason: data.source || "telegram", ts: Date.now() });

          if (botToken) {
            await sendTelegramMessage(botToken, data.chat_id, finalText || "(empty reply)", {
              replyToMessageId: data.reply_to_message_id,
            });
            if (data.status_msg_id) {
              const deleted = await deleteTelegramMessage(botToken, data.chat_id, data.status_msg_id);
              if (!deleted) {
                await editTelegramMessage(
                  botToken,
                  data.chat_id,
                  data.status_msg_id,
                  formatTelegramProgressCard({
                    phase: "DONE",
                    model: cfg.model,
                    elapsedMs: Date.now() - data.started_at,
                    step: stepsDone,
                    checkpoints: data.checkpoints,
                    recentTools,
                  }),
                );
              }
            }
          }
          finished = true;
          break;
        } else {
          throw new Error(`Unexpected WASM action: ${JSON.stringify(action)}`);
        }
      }

      if (!finished) {
        throw new Error(`Exceeded max_steps (${maxSteps}). Raise Max Steps in /admin → Models & Keys if needed.`);
      }
      if (checkpointed) {
        await this.reconcileAlarm();
      }
    } catch (err) {
      try {
        if (session.stats().phase !== "idle") {
          session.abort({ keepPartialText: true });
        }
        this.saveSnapshot(session);
      } catch {}
      if (isJobCancelled() || ac.signal.aborted) {
        this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        await finishWithError(msg);
      }
    } finally {
      clearInterval(heartbeatTimer);
      await this.browserCdpSession.close();
      await this.closeMcpClients(mcpClients);
      session.destroy();
      this.activeTelegramAbort = null;
      this.telegramCancelRequested = false;
      this.turnBusy = false;
      this.setRunState("IDLE");
    }
  }

  private async runRuntimeJob(job: { id: string; owner: string; fn: string; payload: string; attempts: number }): Promise<void> {
    if (job.owner === "telegram" && job.fn === "run_turn") {
      await this.runTelegramTurnJob(job);
      return;
    }
    if (job.owner === "browser" && job.fn === "close_session") {
      if (this.turnBusy) {
        this.sql.exec("UPDATE runtime_jobs SET run_at = ? WHERE id = ?", Date.now() + 60_000, job.id);
        return;
      }
      const payload = JSON.parse(job.payload) as { session_id?: string };
      const sessionId = String(payload.session_id || "");
      if (!sessionId) {
        this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
        return;
      }
      if (!this.env.BROWSER) {
        // Browser Run will expire the session through its bounded keepAlive.
        // Without the binding we cannot actively close it or retry successfully.
        this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
        this.logActivity("browser", "Browser Run binding unavailable; provider keepAlive will expire the orphaned session");
        return;
      }
      const closeStatus = await closeBrowserRunSession(this.env.BROWSER, sessionId);
      if (closeStatus === "missing" || closeStatus === "closed") {
        this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
        if (closeStatus === "closed") this.logActivity("browser", "Released an orphaned Browser Run session");
      } else {
        const retryMs = runtimeJobRetryDelay(job.attempts);
        this.sql.exec("UPDATE runtime_jobs SET attempts = attempts + 1, run_at = ? WHERE id = ?", Date.now() + retryMs, job.id);
      }
      return;
    }
    this.sql.exec("DELETE FROM runtime_jobs WHERE id = ?", job.id);
    this.logActivity("runtime", `Discarded unknown durable job ${job.owner}/${job.fn}`, job.id);
  }

  private async drainRuntimeJobs(now = Date.now()): Promise<void> {
    const due = this.sql
      .exec<{ id: string; owner: string; fn: string; payload: string; attempts: number }>(
        "SELECT id, owner, fn, payload, attempts FROM runtime_jobs WHERE run_at <= ? ORDER BY run_at ASC LIMIT 20", now,
      )
      .toArray();
    for (const job of due) {
      try {
        await this.runRuntimeJob(job);
      } catch (error) {
        const retryMs = runtimeJobRetryDelay(job.attempts);
        this.sql.exec("UPDATE runtime_jobs SET attempts = attempts + 1, run_at = ? WHERE id = ?", Date.now() + retryMs, job.id);
        this.logActivity("error", `Runtime job ${job.owner}/${job.fn} failed`, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async executeScheduleJob(job: ScheduleRow, source: "alarm" | "manual"): Promise<{ ok: boolean; text: string; error?: string; hook_action?: string }> {
    const now = Date.now();
    try {
      let promptToRun = job.prompt;

      // Optional QuickJS-WASM pre-LLM routing hook (runs at 0 LLM tokens!)
      if (job.hook_code && job.hook_code.trim()) {
        let prevState: Record<string, unknown> = {};
        try {
          prevState = JSON.parse(job.hook_state || "{}") as Record<string, unknown>;
        } catch {}

        const hookRes = await runSandboxedAlarmHook({
          code: job.hook_code,
          schedule: { id: job.id, name: job.name, prompt: job.prompt },
          state: prevState,
          wasmModule: quickjsWasm,
        });

        if (!hookRes.ok || !hookRes.decision) {
          const hErr = hookRes.error || "Hook execution failed";
          this.sql.exec(
            "UPDATE schedules SET last_run_at = ?, last_result = ?, last_hook_status = ? WHERE id = ?",
            now,
            `Hook Error: ${hErr}`,
            `error (${hookRes.durationMs}ms): ${hErr.slice(0, 180)}`,
            job.id,
          );
          this.logActivity("error", `Alarm hook "${job.name}" failed`, hErr);
          return { ok: false, text: "", error: `Hook error: ${hErr}`, hook_action: "error" };
        }

        const nextStateJson = JSON.stringify(hookRes.nextState || {});
        const d = hookRes.decision;

        if (d.action === "skip") {
          const note = d.note || "No change detected";
          const statusLine = `skip · 0 tokens · ${hookRes.durationMs}ms · ${note}`;
          this.sql.exec(
            "UPDATE schedules SET last_run_at = ?, last_result = ?, hook_state = ?, last_hook_status = ? WHERE id = ?",
            now,
            `[Hook skipped · 0 LLM tokens] ${note}`,
            nextStateJson,
            statusLine.slice(0, 240),
            job.id,
          );
          this.logActivity("alarm", `Hook skipped "${job.name}" (0 tokens)`, note);
          return { ok: true, text: `[Hook skipped · 0 LLM tokens] ${note}`, hook_action: "skip" };
        }

        if (d.action === "notify") {
          const title = d.title ? `⚡ [${job.name}] ${d.title}` : `⚡ [Erebus · ${job.name}]`;
          const body = d.body || "(empty notification)";
          const statusLine = `notify · 0 tokens · ${hookRes.durationMs}ms`;
          this.sql.exec(
            "UPDATE schedules SET last_run_at = ?, last_result = ?, hook_state = ?, last_hook_status = ? WHERE id = ?",
            now,
            body.slice(0, 2000),
            nextStateJson,
            statusLine,
            job.id,
          );
          this.logActivity("alarm", `Hook notified "${job.name}" (0 tokens)`, body.slice(0, 240));
          this.broadcastWs({ type: "alarm_fired", id: job.id, name: job.name, text: body, ts: now });
          await this.dispatchNotification(title, body, "alarm_hook");
          return { ok: true, text: body, hook_action: "notify" };
        }

        // action === "llm": save updated hook state and wake LLM with custom or default prompt
        const llmStatus = `llm · ${hookRes.durationMs}ms${d.note ? ` · ${d.note}` : ""}`;
        this.sql.exec(
          "UPDATE schedules SET hook_state = ?, last_hook_status = ? WHERE id = ?",
          nextStateJson,
          llmStatus.slice(0, 240),
          job.id,
        );
        if (d.prompt) promptToRun = d.prompt;
      }

      const res = await this.runPrompt(`[Scheduled Alarm: ${job.name}]\n${promptToRun}`, source === "alarm" ? "alarm" : "manual_alarm");
      const summary = res.text.slice(0, 2000);
      this.sql.exec("UPDATE schedules SET last_run_at = ?, last_result = ? WHERE id = ?", now, summary, job.id);
      this.logActivity("alarm", `Ran schedule "${job.name}"`, summary);
      this.broadcastWs({
        type: "alarm_fired",
        id: job.id,
        name: job.name,
        text: res.text,
        ts: now,
      });

      await this.dispatchNotification(`⏰ [Erebus · ${job.name}]`, res.text || "(empty reply)", "alarm");
      return { ok: true, text: res.text, hook_action: job.hook_code?.trim() ? "llm" : undefined };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sql.exec("UPDATE schedules SET last_run_at = ?, last_result = ? WHERE id = ?", now, `Error: ${msg}`, job.id);
      this.logActivity("error", `Schedule "${job.name}" failed`, msg);
      this.broadcastWs({
        type: "alarm_fired",
        id: job.id,
        name: job.name,
        text: "",
        error: msg,
        ts: now,
      });
      return { ok: false, text: "", error: msg };
    }
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    await this.drainRuntimeJobs(now);
    const due = this.sql
      .exec<ScheduleRow>(
        "SELECT id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result, hook_code, hook_state, last_hook_status FROM schedules WHERE enabled = 1 AND run_at <= ? ORDER BY run_at ASC",
        now + 1_000,
      )
      .toArray();

    for (const job of due) {
      if (job.interval_sec > 0) {
        const nextRun = Math.max(now + job.interval_sec * 1000, job.run_at + job.interval_sec * 1000);
        this.sql.exec("UPDATE schedules SET run_at = ?, last_run_at = ? WHERE id = ?", nextRun, now, job.id);
      } else {
        this.sql.exec("UPDATE schedules SET enabled = 0, last_run_at = ? WHERE id = ?", now, job.id);
      }
      await this.executeScheduleJob(job, "alarm");
    }

    await this.reconcileAlarm();
  }

  async runScheduleNow(id: number): Promise<{ ok: boolean; name: string; text: string; error?: string; hook_action?: string }> {
    const job = this.sql
      .exec<ScheduleRow>(
        "SELECT id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result, hook_code, hook_state, last_hook_status FROM schedules WHERE id = ?",
        id,
      )
      .toArray()[0];
    if (!job) throw new Error(`Schedule #${id} not found`);
    const result = await this.executeScheduleJob(job, "manual");
    return {
      ok: result.ok,
      name: job.name,
      text: result.text,
      ...(result.hook_action ? { hook_action: result.hook_action } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
  }

  getAlarmHookTemplates() {
    return ALARM_HOOK_TEMPLATES;
  }

  async testScheduleHook(input: {
    code: string;
    schedule_id?: number;
    name?: string;
    prompt?: string;
    state?: Record<string, unknown>;
  }): Promise<AlarmHookRunResult> {
    let baseState: Record<string, unknown> = input.state || {};
    let schedInfo = { id: input.schedule_id || 0, name: input.name || "Dry Run Hook", prompt: input.prompt || "" };
    if (input.schedule_id && !input.state) {
      const existing = this.sql
        .exec<ScheduleRow>("SELECT id, name, prompt, hook_state FROM schedules WHERE id = ?", input.schedule_id)
        .toArray()[0];
      if (existing) {
        schedInfo = { id: existing.id, name: existing.name, prompt: existing.prompt };
        try {
          baseState = JSON.parse(existing.hook_state || "{}") as Record<string, unknown>;
        } catch {}
      }
    }
    return runSandboxedAlarmHook({
      code: input.code,
      schedule: schedInfo,
      state: baseState,
      wasmModule: quickjsWasm,
    });
  }

  async getRtcIceConfig(ttl = 3600): Promise<RtcIceConfig> {
    const cfg = this.loadConfig();
    return mintCloudflareTurnIceServers(
      cfg.cf_turn_key_id || this.env.CF_TURN_KEY_ID,
      cfg.cf_turn_api_token || this.env.CF_TURN_API_TOKEN,
      { ttl, customIdentifier: `erebus-${this.getAgentId()}` },
    );
  }

  listRtcRooms(): Array<{
    room: string;
    hosts: number;
    viewers: number;
    control_ready: boolean;
    host_labels: string[];
    platforms: string[];
  }> {
    const counts = new Map<
      string,
      { hosts: number; viewers: number; control_ready: boolean; host_labels: string[]; platforms: string[] }
    >();
    for (const sock of this.ctx.getWebSockets("rtc")) {
      const meta = this.readRtcMeta(sock);
      if (!meta) continue;
      const cur = counts.get(meta.room) || { hosts: 0, viewers: 0, control_ready: false, host_labels: [], platforms: [] };
      if (meta.role === "host") {
        cur.hosts += 1;
        if (meta.control) cur.control_ready = true;
        if (meta.label && !cur.host_labels.includes(meta.label)) cur.host_labels.push(meta.label);
        if (meta.platform && !cur.platforms.includes(meta.platform)) cur.platforms.push(meta.platform);
      } else {
        cur.viewers += 1;
      }
      counts.set(meta.room, cur);
    }
    return Array.from(counts.entries()).map(([room, c]) => ({ room, ...c }));
  }

  // -------------------------------------------------------------------------
  // Unified Slash Command Engine (Shared by Web PWA & Telegram)
  // -------------------------------------------------------------------------

  listCustomCommands(): CustomCommandRow[] {
    return this.sql
      .exec<CustomCommandRow>("SELECT name, description, template, created_at FROM custom_commands ORDER BY name ASC")
      .toArray();
  }

  upsertCustomCommand(input: { name: string; description?: string; template: string }): CustomCommandRow {
    const cleanName = input.name.trim().toLowerCase().replace(/^\/+/, "").replace(/[^a-z0-9_-]/g, "");
    if (!cleanName || cleanName.length > 24) throw new Error("Command name must be 1–24 chars (a-z, 0-9, -, _)");
    if (BUILTIN_SLASH_COMMANDS.some((c) => c.name === cleanName)) {
      throw new Error(`/${cleanName} is a built-in command and cannot be overwritten`);
    }
    const template = input.template.trim();
    if (!template) throw new Error("template is required");
    const desc = (input.description || "").trim().slice(0, 140) || "Custom prompt template";
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO custom_commands (name, description, template, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET description = excluded.description, template = excluded.template",
      cleanName,
      desc,
      template,
      now,
    );
    this.logActivity("command", `Saved custom command /${cleanName}`);
    return { name: cleanName, description: desc, template, created_at: now };
  }

  deleteCustomCommand(name: string): boolean {
    const clean = name.trim().toLowerCase().replace(/^\/+/, "");
    const existing = this.sql.exec<{ name: string }>("SELECT name FROM custom_commands WHERE name = ?", clean).toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM custom_commands WHERE name = ?", clean);
    this.logActivity("command", `Deleted custom command /${clean}`);
    return true;
  }

  listSlashCommands(): SlashCommandInfo[] {
    const custom = this.listCustomCommands().map<SlashCommandInfo>((c) => ({
      name: c.name,
      usage: `/${c.name}${c.template.includes("{{args}}") ? " <args>" : ""}`,
      description: c.description,
      category: "custom",
    }));
    return [...BUILTIN_SLASH_COMMANDS, ...custom];
  }

  async searchContextIndex(query: string): Promise<string> {
    const snap = this.loadSnapshot();
    if (!snap) return "(no active session context indexed yet)";
    const rt = await getWasmRuntime();
    const cfg = this.loadConfig();
    const s = rt.createSession({ provider: cfg.provider, model: cfg.model, context_mode: cfg.context_mode });
    try {
      s.importState(snap);
      return s.searchContext(query, { limit: 5 }) || "(no matches in BM25 off-context index)";
    } finally {
      s.destroy();
    }
  }

  async executeSlashCommand(rawInput: string): Promise<SlashCommandResult> {
    const parsed = parseSlashInput(rawInput);
    if (!parsed) return { handled: false };
    const { name, args } = parsed;

    switch (name) {
      case "help":
      case "start": {
        const all = this.listSlashCommands();
        const lines = all.map((c) => `\`${c.usage}\` — ${c.description}`);
        return {
          handled: true,
          kind: "reply",
          title: "SLASH COMMANDS",
          text: lines.join("\n"),
        };
      }

      case "status": {
        const st = await this.getStatus();
        const nextStr = st.next_alarm_at ? new Date(st.next_alarm_at).toISOString() : "none";
        const caps = st.capabilities;
        const capTags = caps
          ? [
              caps.workers_ai ? "Workers AI (Whisper+BGE-M3)" : null,
              caps.browser_run ? "Browser Run" : null,
              caps.r2 ? "R2" : null,
              caps.email_worker ? "Email Worker" : null,
              caps.ai_gateway ? "AI Gateway" : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : "DO SQLite";
        const lines = [
          `DO Instance: \`${st.agent_id}\` · State: \`${st.state}\``,
          `Kernel: \`zpi-core.wasm ${st.wasm.version}\` (${st.wasm.target})`,
          `Model: \`${st.config.provider} / ${st.config.model}\` · Thinking: \`${st.config.thinking_level}\` · Max Tokens: \`${st.config.max_tokens}\``,
          `Soul: \`${st.config.soul_preset}\` · Context Mode: \`${st.config.context_mode}\``,
          `CF Edge Stack: ${capTags || "DO SQLite"}`,
          `SQLite Vault: **${st.counts.memories}** memories (${st.counts.indexed_memories ?? 0} semantic) · **${st.counts.emails ?? 0}** emails · **${st.counts.active_schedules}** alarms · **${st.counts.webhooks ?? 0}** webhooks · **${st.counts.enabled_mcp_servers}** MCP`,
          `Push Channels: ${caps?.channels.length ? caps.channels.map((c) => `\`${c}\``).join(", ") : "none"} · Live WS: **${st.ws_clients}**`,
          `Next Alarm: \`${nextStr}\``,
        ];
        return { handled: true, kind: "reply", title: "SYSTEM TELEMETRY", text: lines.join("\n") };
      }

      case "cost": {
        const st = await this.getStatus();
        if (!st.stats) {
          return { handled: true, kind: "reply", title: "TOKEN & BM25 METRICS", text: "No turns recorded in the active thread yet." };
        }
        const s = st.stats;
        const hitPct = `${Math.round((s.usage.cache_hit_ratio || 0) * 100)}%`;
        const lines = [
          `Turns: **${s.turns}** · Messages: **${s.messages}** · Compactions: **${s.compactions}**`,
          `Estimated Context: **${s.estimated_context_tokens.toLocaleString()}** tokens`,
          `Usage: in **${s.usage.input_tokens.toLocaleString()}** / out **${s.usage.output_tokens.toLocaleString()}** / total **${s.usage.total_tokens.toLocaleString()}**`,
          `Prompt Cache: read **${s.usage.cache_read_tokens.toLocaleString()}** · write **${s.usage.cache_write_tokens.toLocaleString()}** · hit rate **${hitPct}**`,
          `BM25 Context Mode (\`${s.context_mode.mode}\`): **${s.context_mode.indexed_count}** indexed · saved **${formatBytes(s.context_mode.bytes_saved_total)}** (~${s.context_mode.tokens_saved_estimate.toLocaleString()} tokens)`,
        ];
        return { handled: true, kind: "reply", title: "TOKEN & BM25 METRICS", text: lines.join("\n") };
      }

      case "soul": {
        const cfg = this.loadConfig();
        if (!args) {
          const list = SOUL_PRESETS.map((p) => `- \`${p.id}\` (${p.label})${cfg.soul_preset === p.id ? " **[ACTIVE]**" : ""} — ${p.tagline}`).join("\n");
          return {
            handled: true,
            kind: "reply",
            title: `SOUL // ${cfg.soul_preset.toUpperCase()}`,
            text: `${list}\n\nSwitch with \`/soul blackwall\`, \`/soul minimal\`, or \`/soul watchdog\`, or customize in \`/admin\`.`,
          };
        }
        const preset = getSoulPreset(args.toLowerCase());
        if (!preset) {
          return {
            handled: true,
            kind: "reply",
            title: "SOUL ERROR",
            text: `Unknown soul preset \`${args}\`. Available: \`blackwall\`, \`minimal\`, \`watchdog\`.`,
          };
        }
        await this.updateConfig({ soul_preset: preset.id, system_prompt: preset.prompt });
        return {
          handled: true,
          kind: "reply",
          title: `SOUL ENGAGED // ${preset.label}`,
          text: `Active persona switched to **${preset.label}**.\n${preset.tagline}`,
          action: { type: "refresh_status" },
        };
      }

      case "model": {
        const cfg = this.loadConfig();
        if (!args) {
          return {
            handled: true,
            kind: "reply",
            title: "ACTIVE MODEL",
            text: `Provider: \`${cfg.provider}\`\nModel: \`${cfg.model}\`\nEndpoint: \`${cfg.endpoint}\`\n\nSwitch model with \`/model <model-id>\` or edit full routing in \`/admin\`.`,
          };
        }
        const nextModel = args.trim();
        await this.updateConfig({ model: nextModel });
        return {
          handled: true,
          kind: "reply",
          title: "MODEL UPDATED",
          text: `Switched model to \`${nextModel}\` on provider \`${cfg.provider}\`.`,
          action: { type: "refresh_status" },
        };
      }

      case "thinking": {
        const allowed: AgentConfig["thinking_level"][] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
        const cfg = this.loadConfig();
        if (!args) {
          return {
            handled: true,
            kind: "reply",
            title: "THINKING LEVEL",
            text: `Current: \`${cfg.thinking_level}\`. Options: ${allowed.map((x) => `\`${x}\``).join(", ")}.`,
          };
        }
        const lvl = args.toLowerCase() as AgentConfig["thinking_level"];
        if (!allowed.includes(lvl)) {
          return { handled: true, kind: "reply", title: "INVALID LEVEL", text: `Use one of: ${allowed.join(", ")}` };
        }
        await this.updateConfig({ thinking_level: lvl });
        return {
          handled: true,
          kind: "reply",
          title: "THINKING UPDATED",
          text: `Reasoning effort set to \`${lvl}\`.`,
          action: { type: "refresh_status" },
        };
      }

      case "remember": {
        if (!args) {
          return { handled: true, kind: "reply", title: "USAGE", text: "`/remember <title> :: <content>` (or `/remember <note>`)" };
        }
        let title = "";
        let content = "";
        const sepIdx = args.indexOf("::");
        if (sepIdx !== -1) {
          title = args.slice(0, sepIdx).trim();
          content = args.slice(sepIdx + 2).trim();
        } else {
          content = args.trim();
          title = content.slice(0, 44) + (content.length > 44 ? "…" : "");
        }
        if (!title || !content) {
          return { handled: true, kind: "reply", title: "USAGE", text: "Provide both title and content." };
        }
        const row = await this.saveMemory(title, content, "slash");
        return {
          handled: true,
          kind: "reply",
          title: `ENGRAM SAVED #${row.id}`,
          text: `**${row.title}**\n${row.content}`,
          action: { type: "refresh_status" },
        };
      }

      case "memory": {
        const rows = args ? await this.searchMemories(args, 15) : this.listMemories(15);
        if (rows.length === 0) {
          return {
            handled: true,
            kind: "reply",
            title: "SQLITE MEMORY VAULT",
            text: args ? `No memories matching \`${args}\`.` : "Vault is empty. Use `/remember <title> :: <content>`.",
          };
        }
        const text = rows
          .map((m) => {
            const modeTag = "match_mode" in m && m.match_mode ? ` *(${m.match_mode})*` : "";
            return `- **#${m.id} ${m.title}**${m.tags ? ` \`[${m.tags}]\`` : ""}${modeTag}: ${m.content}`;
          })
          .join("\n");
        return { handled: true, kind: "reply", title: `MEMORY VAULT (${rows.length})`, text };
      }

      case "forget": {
        const id = Number(args);
        if (!Number.isInteger(id) || id < 1) {
          return { handled: true, kind: "reply", title: "USAGE", text: "Provide a valid numeric memory ID: `/forget 3`" };
        }
        const ok = this.deleteMemory(id);
        return {
          handled: true,
          kind: "reply",
          title: ok ? "ENGRAM PURGED" : "NOT FOUND",
          text: ok ? `Deleted memory #${id} from SQLite.` : `Memory #${id} does not exist.`,
          action: { type: "refresh_status" },
        };
      }

      case "search": {
        if (!args) {
          return { handled: true, kind: "reply", title: "USAGE", text: "`/search <query>` searches the zpi-core.wasm BM25 off-context index." };
        }
        const out = await this.searchContextIndex(args);
        return { handled: true, kind: "reply", title: `BM25 INDEX // "${args}"`, text: out };
      }

      case "inbox": {
        const rows = this.listEmails(12, args);
        if (rows.length === 0) {
          return {
            handled: true,
            kind: "reply",
            title: "EDGE EMAIL INBOX",
            text: args
              ? `No emails matching \`${args}\`.`
              : "Inbox is empty. Bind a Cloudflare Email Routing rule to this Worker to receive emails autonomously.",
          };
        }
        const text = rows
          .map((e) => {
            const snippet = (e.ai_summary || e.text_body || "").replace(/\s+/g, " ").slice(0, 140);
            return `- **#${e.id} ${e.subject}** · \`${e.sender}\` · ${new Date(e.received_at).toISOString().slice(0, 16).replace("T", " ")}\n  ${snippet}`;
          })
          .join("\n");
        return { handled: true, kind: "reply", title: `EDGE INBOX (${rows.length})`, text };
      }

      case "notify": {
        if (!args) {
          return {
            handled: true,
            kind: "reply",
            title: "USAGE",
            text: "`/notify <message>` pushes an alert to all configured channels (Telegram, Bark, Feishu, Webhook).",
          };
        }
        const res = await this.dispatchNotification(`Erebus (${this.getAgentId()})`, args, "slash");
        if (res.sent.length === 0 && res.failed.length === 0) {
          return {
            handled: true,
            kind: "reply",
            title: "NO CHANNELS",
            text: "No push channels configured yet. Configure Telegram, Bark, Feishu, or Webhook in `/admin` → MCP & Bridges.",
          };
        }
        return {
          handled: true,
          kind: "reply",
          title: "NOTIFICATION DISPATCHED",
          text: `Sent: ${res.sent.length ? res.sent.map((c) => `\`${c}\``).join(", ") : "none"}${res.failed.length ? `\nFailed: ${res.failed.map((f) => `\`${f.channel}\` (${f.error})`).join(", ")}` : ""}`,
        };
      }

      case "alarm": {
        const m = /^(\d+)([smhd])?\s+([\s\S]+)$/i.exec(args);
        if (!m) {
          return {
            handled: true,
            kind: "reply",
            title: "USAGE",
            text: "`/alarm <delay> <prompt>` — e.g. `/alarm 300 Check HN front page` or `/alarm 2h Remind me to push the release`",
          };
        }
        const num = Number(m[1]);
        const unit = (m[2] || "s").toLowerCase();
        const mult = unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 1;
        const delaySec = Math.max(10, num * mult);
        const prompt = m[3].trim();
        const label = prompt.slice(0, 42) + (prompt.length > 42 ? "…" : "");
        const row = await this.createSchedule({
          name: label,
          prompt,
          run_at: Date.now() + delaySec * 1000,
          interval_sec: 0,
        });
        return {
          handled: true,
          kind: "reply",
          title: `ALARM ARMED #${row.id}`,
          text: `**${row.name}**\nFires at \`${new Date(row.run_at).toISOString()}\` (in ${delaySec}s).`,
          action: { type: "refresh_status" },
        };
      }

      case "alarms":
      case "schedules": {
        const rows = this.listSchedules();
        if (rows.length === 0) {
          return { handled: true, kind: "reply", title: "DURABLE OBJECT ALARMS", text: "No alarms configured. Try `/alarm 120 Summarize my memories`." };
        }
        const text = rows
          .map(
            (s) =>
              `- **#${s.id}** \`[${s.enabled ? "ACTIVE" : "DONE"}]\` **${s.name}** · next \`${new Date(s.run_at).toISOString()}\`${s.interval_sec ? ` · every ${s.interval_sec}s` : ""}`,
          )
          .join("\n");
        return { handled: true, kind: "reply", title: `ALARMS (${rows.length})`, text };
      }

      case "run": {
        const id = Number(args);
        if (!Number.isInteger(id) || id < 1) {
          return { handled: true, kind: "reply", title: "USAGE", text: "`/run <alarm_id>` triggers an existing alarm immediately." };
        }
        const res = await this.runScheduleNow(id);
        return {
          handled: true,
          kind: "reply",
          title: res.ok ? `ALARM EXECUTED // ${res.name}` : `ALARM FAILED // ${res.name}`,
          text: res.ok ? res.text || "(empty reply)" : `Error: ${res.error}`,
          action: { type: "refresh_messages" },
        };
      }

      case "mcp": {
        if (args.toLowerCase().startsWith("probe ")) {
          const target = args.slice(6).trim();
          const probed = await this.probeMcpServer(target);
          const tools = probed.tools.map((t) => `\`${t.name}\``).join(", ") || "(none)";
          return {
            handled: true,
            kind: "reply",
            title: `MCP PROBE // ${target}`,
            text: `Server: **${probed.serverInfo?.name || "mcp"}** (${probed.protocolVersion})\nTools (${probed.tools.length}): ${tools}`,
          };
        }
        const servers = this.listMcpServers();
        if (servers.length === 0) {
          return {
            handled: true,
            kind: "reply",
            title: "MCP EXTERNAL RIGS",
            text: "No external MCP servers linked. Mount your local `zpi mcp serve` in `/admin` → MCP Links.",
          };
        }
        const text = servers.map((s) => `- **${s.name}** \`[${s.enabled ? "ON" : "OFF"}]\` — \`${s.url}\``).join("\n");
        return { handled: true, kind: "reply", title: `MCP RIGS (${servers.length})`, text: `${text}\n\nRun \`/mcp probe <name>\` to live-check a link.` };
      }

      case "rewind": {
        const turns = Math.max(1, Math.min(20, Number(args) || 1));
        const rw = await this.rewind(turns);
        return {
          handled: true,
          kind: "reply",
          title: "THREAD REWOUND",
          text: `Removed **${rw.removed_turns}** turn(s) (${rw.removed_messages} messages). Remaining: ${rw.remaining_messages}.`,
          action: { type: "refresh_messages" },
        };
      }

      case "stop":
      case "cancel": {
        const res = await this.cancelTelegramTasks();
        return {
          handled: true,
          kind: "reply",
          title: "TASK CONTROL",
          text:
            res.cancelled > 0 || res.was_running
              ? `Stopped active/queued Telegram task(s) (cleared **${res.cancelled}** job(s)).`
              : "No active or queued Telegram background tasks.",
          action: { type: "refresh_status" },
        };
      }

      case "compact": {
        const c = await this.compactSession(args);
        return {
          handled: true,
          kind: "reply",
          title: "CONTEXT COMPACTION",
          text: c.compacted
            ? `Compacted context: **${c.before_messages} → ${c.after_messages}** messages.`
            : "Context is already lean — compaction skipped.",
          action: { type: "refresh_messages" },
        };
      }

      case "reset": {
        this.resetSession();
        return {
          handled: true,
          kind: "reply",
          title: "THREAD CLEARED",
          text: "Active conversation wiped. Long-term SQLite memories and alarms remain intact.",
          action: { type: "refresh_messages" },
        };
      }

      case "agent": {
        const cur = this.getAgentId();
        if (!args) {
          return {
            handled: true,
            kind: "reply",
            title: "DURABLE OBJECT INSTANCE",
            text: `Current DO shard: \`${cur}\`. Switch with \`/agent <name>\` (e.g. \`/agent work\`, \`/agent research\`). Each shard has isolated SQLite storage.`,
          };
        }
        const nextSlug = sanitizeAgentSlug(args, "");
        if (!nextSlug) {
          return { handled: true, kind: "reply", title: "INVALID AGENT ID", text: "Use 1–32 chars of `a-z`, `0-9`, `-`, `_`." };
        }
        return {
          handled: true,
          kind: "reply",
          title: `SWITCHING DO SHARD → ${nextSlug}`,
          text: `Routing neural link to Durable Object instance \`${nextSlug}\`.`,
          action: { type: "switch_agent", value: nextSlug },
        };
      }

      case "admin": {
        return {
          handled: true,
          kind: "reply",
          title: "CONTROL PLANE",
          text: "Opening `/admin` control plane…",
          action: { type: "navigate", value: "/admin" },
        };
      }

      default: {
        const custom = this.sql
          .exec<CustomCommandRow>("SELECT name, description, template, created_at FROM custom_commands WHERE name = ?", name)
          .toArray()[0];
        if (custom) {
          const expanded = custom.template.includes("{{args}}")
            ? custom.template.replaceAll("{{args}}", args)
            : args
              ? `${custom.template}\n\n${args}`
              : custom.template;
          return {
            handled: true,
            kind: "expand_prompt",
            command: custom.name,
            prompt: expanded.trim(),
          };
        }
        return {
          handled: true,
          kind: "reply",
          title: "UNKNOWN COMMAND",
          text: `Unknown command \`/${name}\`. Type \`/help\` to list available commands.`,
        };
      }
    }
  }

  // -------------------------------------------------------------------------
  // Public RPC Methods (called by Worker router, Telegram, and /mcp)
  // -------------------------------------------------------------------------

  async getStatus(): Promise<AgentStatus> {
    const rt = await getWasmRuntime();
    const ver = rt.version();
    const cfg = this.loadConfig();
    const snap = this.loadSnapshot();
    const memCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM memories").one().c;
    const indexedMemCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM memories WHERE embedding IS NOT NULL").one().c;
    const emailCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM emails").one().c;
    const webhookCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM webhooks WHERE enabled = 1").one().c;
    const schedCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM schedules WHERE enabled = 1").one().c;
    const mcpCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM mcp_servers WHERE enabled = 1").one().c;
    const cmdCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM custom_commands").one().c;
    const revCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM soul_revisions").one().c;
    const nextAlarm = await this.ctx.storage.getAlarm();
    const channels: string[] = [];
    if (this.env.TELEGRAM_BOT_TOKEN && (cfg.telegram_chat_id || this.env.TELEGRAM_ALLOWED_CHAT_ID)) channels.push("telegram");
    if (cfg.bark_url) channels.push("bark");
    if (cfg.feishu_webhook_url) channels.push("feishu");
    if (cfg.notify_webhook_url) channels.push("webhook");

    let stats: SessionStatsSummary | null = null;
    if (snap) {
      const s = rt.createSession({
        provider: cfg.provider,
        endpoint: cfg.endpoint,
        model: cfg.model,
        context_mode: cfg.context_mode,
      });
      try {
        s.importState(snap);
        const raw = s.stats();
        stats = {
          turns: raw.turns,
          compactions: raw.compactions,
          messages: raw.messages,
          estimated_context_tokens: raw.estimated_context_tokens,
          usage: {
            input_tokens: raw.usage.input_tokens,
            output_tokens: raw.usage.output_tokens,
            total_tokens: raw.usage.total_tokens,
            cache_read_tokens: raw.usage.cache_read_tokens,
            cache_write_tokens: raw.usage.cache_write_tokens,
            cache_hit_ratio: raw.usage.cache_hit_ratio,
          },
          context_mode: {
            mode: raw.context_mode.mode,
            indexed_count: raw.context_mode.indexed_count,
            active_entries: raw.context_mode.active_entries,
            bytes_saved_total: raw.context_mode.bytes_saved_total,
            tokens_saved_estimate: raw.context_mode.tokens_saved_estimate,
          },
        };
      } catch {}
      s.destroy();
    }

    return {
      agent: "erebus",
      agent_id: this.getAgentId(),
      wasm: ver,
      busy: this.turnBusy,
      state: this.runState,
      ws_clients: this.ctx.getWebSockets("client").length,
      config: this.toPublicConfig(cfg),
      counts: {
        memories: memCount,
        indexed_memories: indexedMemCount,
        emails: emailCount,
        webhooks: webhookCount,
        active_schedules: schedCount,
        enabled_mcp_servers: mcpCount,
        custom_commands: cmdCount,
        soul_revisions: revCount,
      },
      capabilities: {
        workers_ai: Boolean(this.env.AI),
        browser_run: Boolean(this.env.BROWSER),
        r2: Boolean(this.env.EREBUS_R2),
        email_worker: true,
        ai_gateway: Boolean(cfg.ai_gateway_url),
        quickjs_hooks: true,
        webrtc_turn: Boolean((cfg.cf_turn_key_id || this.env.CF_TURN_KEY_ID) && (cfg.cf_turn_api_token || this.env.CF_TURN_API_TOKEN)),
        channels,
      },
      next_alarm_at: nextAlarm,
      stats,
    };
  }

  listSoulPresets(): SoulPresetInfo[] {
    return SOUL_PRESETS;
  }

  listSoulRevisions(limit = 20): SoulRevisionRow[] {
    return this.sql
      .exec<SoulRevisionRow>(
        "SELECT id, preset, prompt, note, created_at FROM soul_revisions ORDER BY id DESC LIMIT ?",
        Math.min(Math.max(limit, 1), 30),
      )
      .toArray();
  }

  async rollbackSoulRevision(id: number): Promise<PublicAgentConfig> {
    const rev = this.sql
      .exec<SoulRevisionRow>("SELECT id, preset, prompt, note, created_at FROM soul_revisions WHERE id = ?", id)
      .toArray()[0];
    if (!rev) throw new Error(`Soul revision #${id} not found`);
    const preset = (["blackwall", "minimal", "watchdog", "custom"].includes(rev.preset) ? rev.preset : "custom") as SoulPresetId;
    return this.updateConfig({ soul_preset: preset, system_prompt: rev.prompt }, `Rollback to #${id}`);
  }

  async updateConfig(patch: Partial<AgentConfig>, revisionNote = ""): Promise<PublicAgentConfig> {
    if (patch.browser_cdp_ws_url?.trim()) {
      validateCdpEndpoint(patch.browser_cdp_ws_url.trim(), { allowQuery: false });
    }
    const cleanGatewayUrl =
      patch.ai_gateway_url !== undefined ? normalizeGatewayBaseUrl(patch.ai_gateway_url) : undefined;
    const cleanBarkUrl =
      patch.bark_url !== undefined ? validateOptionalWebhookUrl(patch.bark_url, "Bark URL") : undefined;
    const cleanFeishuUrl =
      patch.feishu_webhook_url !== undefined
        ? validateOptionalWebhookUrl(patch.feishu_webhook_url, "Feishu webhook URL")
        : undefined;
    const cleanNotifyUrl =
      patch.notify_webhook_url !== undefined
        ? validateOptionalWebhookUrl(patch.notify_webhook_url, "Notify webhook URL")
        : undefined;
    const cur = this.loadConfig();
    const nextProvider = patch.provider ?? cur.provider;
    let nextPreset: SoulPresetId = patch.soul_preset ?? cur.soul_preset;
    let nextPrompt = patch.system_prompt !== undefined ? patch.system_prompt : cur.system_prompt;

    if (patch.soul_preset && patch.soul_preset !== "custom" && patch.system_prompt === undefined) {
      const presetObj = getSoulPreset(patch.soul_preset);
      if (presetObj) nextPrompt = presetObj.prompt;
    } else if (patch.system_prompt !== undefined && patch.soul_preset === undefined) {
      const matched = SOUL_PRESETS.find((p) => p.prompt === patch.system_prompt);
      nextPreset = matched ? matched.id : "custom";
    }

    const soulChanged = nextPrompt !== cur.system_prompt || nextPreset !== cur.soul_preset;
    if (soulChanged) {
      // Snapshot previous version first so first-time edits can always roll back to default.
      this.recordSoulRevision(cur.soul_preset, cur.system_prompt, "Previous soul");
    }

    const next: AgentConfig = {
      provider: nextProvider,
      endpoint:
        patch.endpoint !== undefined
          ? patch.endpoint.trim() || defaultEndpointFor(nextProvider)
          : patch.provider && patch.provider !== cur.provider
            ? defaultEndpointFor(nextProvider)
            : cur.endpoint,
      model: patch.model !== undefined ? patch.model.trim() || cur.model : cur.model,
      api_key: patch.api_key !== undefined ? patch.api_key.trim() : cur.api_key,
      soul_preset: nextPreset,
      system_prompt: nextPrompt,
      thinking_level: patch.thinking_level ?? cur.thinking_level,
      context_mode: patch.context_mode ?? cur.context_mode,
      max_tokens:
        patch.max_tokens !== undefined && Number.isFinite(Number(patch.max_tokens))
          ? Math.min(65536, Math.max(512, Math.floor(Number(patch.max_tokens))))
          : cur.max_tokens,
      max_steps:
        patch.max_steps !== undefined && Number.isFinite(Number(patch.max_steps))
          ? Math.min(200, Math.max(8, Math.floor(Number(patch.max_steps))))
          : cur.max_steps,
      telegram_chat_id: patch.telegram_chat_id !== undefined ? patch.telegram_chat_id.trim() : cur.telegram_chat_id,
      edge_shell_enabled: patch.edge_shell_enabled ?? cur.edge_shell_enabled ?? false,
      browser_enabled: patch.browser_enabled ?? cur.browser_enabled ?? Boolean(this.env.BROWSER || this.env.CDP_WS_URL),
      browser_eval_enabled: patch.browser_eval_enabled ?? cur.browser_eval_enabled ?? false,
      browser_provider: patch.browser_provider ?? cur.browser_provider ?? (this.env.BROWSER ? "cf-browser-run" : "custom-cdp"),
      browser_cdp_ws_url: patch.browser_cdp_ws_url !== undefined ? patch.browser_cdp_ws_url.trim() : (cur.browser_cdp_ws_url || this.env.CDP_WS_URL || ""),
      ai_gateway_url: cleanGatewayUrl !== undefined ? cleanGatewayUrl : (cur.ai_gateway_url || ""),
      ai_gateway_token:
        patch.ai_gateway_token !== undefined ? patch.ai_gateway_token.trim() : (cur.ai_gateway_token || ""),
      bark_url: cleanBarkUrl !== undefined ? cleanBarkUrl : (cur.bark_url || ""),
      feishu_webhook_url: cleanFeishuUrl !== undefined ? cleanFeishuUrl : (cur.feishu_webhook_url || ""),
      notify_webhook_url: cleanNotifyUrl !== undefined ? cleanNotifyUrl : (cur.notify_webhook_url || ""),
      email_auto_triage: patch.email_auto_triage ?? cur.email_auto_triage ?? true,
      semantic_memory_enabled: patch.semantic_memory_enabled ?? cur.semantic_memory_enabled ?? Boolean(this.env.AI),
      cf_turn_key_id: patch.cf_turn_key_id !== undefined ? patch.cf_turn_key_id.trim() : (cur.cf_turn_key_id || ""),
      cf_turn_api_token: patch.cf_turn_api_token !== undefined ? patch.cf_turn_api_token.trim() : (cur.cf_turn_api_token || ""),
    };
    this.setKv("config", JSON.stringify(next));

    if (soulChanged) {
      this.recordSoulRevision(next.soul_preset, next.system_prompt, revisionNote || `Soul: ${next.soul_preset}`);
    }

    this.logActivity("config", `Updated config (${next.provider} / ${next.model})`);
    this.broadcastWs({ type: "session_updated", reason: "config", ts: Date.now() });
    return this.toPublicConfig(next);
  }

  async getMessages(limit = 200): Promise<{
    total: number;
    messages: Array<{
      role: string;
      text: string;
      thinking?: string;
      tool_call_id?: string;
      tool_name?: string;
      is_error?: boolean;
      tool_calls?: Array<{ id: string; name: string; args_json: string }>;
    }>;
  }> {
    const snap = this.loadSnapshot();
    if (!snap) return { total: 0, messages: [] };
    const rt = await getWasmRuntime();
    const cfg = this.loadConfig();
    const s = rt.createSession({ provider: cfg.provider, model: cfg.model, context_mode: cfg.context_mode });
    try {
      s.importState(snap);
      const res = s.getMessages({ limit, includeSystem: false });
      return {
        total: res.total,
        messages: res.messages
          .filter((m) => !(m.role === "user" && m.text === CONTINUE_CHECKPOINT_PROMPT))
          .map((m) => ({
            role: m.role,
            text: m.text,
            ...(m.thinking ? { thinking: m.thinking } : {}),
            ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            ...(m.tool_name ? { tool_name: m.tool_name } : {}),
            ...(m.is_error ? { is_error: m.is_error } : {}),
            ...(m.tool_calls && m.tool_calls.length > 0
              ? {
                  tool_calls: m.tool_calls.map((tc) => ({
                    id: tc.id,
                    name: tc.name,
                    args_json: JSON.stringify(tc.arguments || {}, null, 2),
                  })),
                }
              : {}),
          })),
      };
    } finally {
      s.destroy();
    }
  }

  async rewind(turns = 1): Promise<{ ok: boolean; removed_turns: number; removed_messages: number; remaining_messages: number }> {
    const snap = this.loadSnapshot();
    if (!snap) return { ok: true, removed_turns: 0, removed_messages: 0, remaining_messages: 0 };
    const rt = await getWasmRuntime();
    const cfg = this.loadConfig();
    const s = rt.createSession({ provider: cfg.provider, model: cfg.model, context_mode: cfg.context_mode });
    try {
      s.importState(snap);
      const res = s.rewind(turns);
      this.saveSnapshot(s);
      this.logActivity("session", `Rewound ${res.removed_turns} turn(s)`);
      this.broadcastWs({ type: "session_updated", reason: "rewind", ts: Date.now() });
      return {
        ok: true,
        removed_turns: res.removed_turns,
        removed_messages: res.removed_messages,
        remaining_messages: res.remaining_messages,
      };
    } finally {
      s.destroy();
    }
  }

  resetSession(): { ok: boolean } {
    this.delKv("session_snapshot");
    this.logActivity("session", "Reset conversation session (long-term memories preserved)");
    this.broadcastWs({ type: "session_updated", reason: "reset", ts: Date.now() });
    return { ok: true };
  }

  async compactSession(instructions = ""): Promise<{
    compacted: boolean;
    before_messages?: number;
    after_messages?: number;
    compactions?: number;
  }> {
    if (this.turnBusy) throw new Error("Agent is currently running a turn");
    const cfg = this.loadConfig();
    if (!cfg.api_key) throw new Error("Configure an LLM API key in /admin → Models & Keys first.");
    this.turnBusy = true;
    this.setRunState("THINKING", "compacting context");
    const { session, mcpClients } = await this.openHydratedSession();
    try {
      const res = await session.compact({
        force: true,
        instructions: instructions || undefined,
        transport: (req, onChunk) => this.runSseTransport(cfg, req, onChunk, { retries: 2 }),
      });
      this.saveSnapshot(session);
      this.logActivity("session", `Compacted context (${res.before_messages ?? 0} -> ${res.after_messages ?? 0} msgs)`);
      this.broadcastWs({ type: "session_updated", reason: "compact", ts: Date.now() });
      return {
        compacted: res.compacted,
        before_messages: res.before_messages,
        after_messages: res.after_messages,
        compactions: res.compactions,
      };
    } finally {
      await this.browserCdpSession.close();
      await this.closeMcpClients(mcpClients);
      session.destroy();
      this.turnBusy = false;
      this.setRunState("IDLE");
    }
  }

  // --- Memories ---
  listMemories(limit = 50): MemoryRow[] {
    return this.sql
      .exec<MemoryRow>(
        "SELECT id, title, content, tags, created_at, updated_at FROM memories ORDER BY updated_at DESC LIMIT ?",
        Math.min(Math.max(limit, 1), 200),
      )
      .toArray();
  }

  private async computeMemoryEmbedding(title: string, content: string, tags: string): Promise<Uint8Array | null> {
    const cfg = this.loadConfig();
    if (!this.env.AI || cfg.semantic_memory_enabled === false) return null;
    try {
      const text = `${title}\n${tags ? `[${tags}]\n` : ""}${content}`;
      const [vec] = await embedTextsWithBgeM3(this.env.AI, [text]);
      return vec && vec.length > 0 ? packEmbedding(vec) : null;
    } catch (err) {
      this.logActivity("warn", "Workers AI embedding skipped", err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  async saveMemory(title: string, content: string, tags = ""): Promise<MemoryRow> {
    const now = Date.now();
    const embBlob = await this.computeMemoryEmbedding(title, content, tags);
    const existing = this.sql
      .exec<{ id: number }>("SELECT id FROM memories WHERE lower(title) = lower(?) LIMIT 1", title)
      .toArray();
    if (existing.length > 0) {
      this.sql.exec(
        "UPDATE memories SET content = ?, tags = ?, updated_at = ?, embedding = ? WHERE id = ?",
        content,
        tags,
        now,
        embBlob,
        existing[0].id,
      );
      return this.sql
        .exec<MemoryRow>("SELECT id, title, content, tags, created_at, updated_at FROM memories WHERE id = ?", existing[0].id)
        .one();
    }
    const inserted = this.sql
      .exec<MemoryRow>(
        "INSERT INTO memories (title, content, tags, created_at, updated_at, embedding) VALUES (?, ?, ?, ?, ?, ?) RETURNING id, title, content, tags, created_at, updated_at",
        title,
        content,
        tags,
        now,
        now,
        embBlob,
      )
      .one();
    this.logActivity("memory", `Saved memory "${title}"${embBlob ? " (+BGE-M3)" : ""}`);
    return inserted;
  }

  async searchMemories(query: string, limit = 20): Promise<RankedMemory[]> {
    const q = query.trim();
    const capped = Math.min(Math.max(limit, 1), 100);
    if (!q) return this.listMemories(capped);

    const cfg = this.loadConfig();
    const allRows = this.sql
      .exec<MemoryWithEmbedding>(
        "SELECT id, title, content, tags, created_at, updated_at, embedding FROM memories ORDER BY updated_at DESC LIMIT 500",
      )
      .toArray();

    let queryVec: Float32Array | null = null;
    if (this.env.AI && cfg.semantic_memory_enabled !== false && allRows.some((r) => Boolean(r.embedding))) {
      try {
        const [vec] = await embedTextsWithBgeM3(this.env.AI, [q]);
        if (vec && vec.length > 0) queryVec = vec;
      } catch (err) {
        this.logActivity("warn", "Workers AI query embedding fallback", err instanceof Error ? err.message : String(err));
      }
    }

    return rankHybridMemories(q, allRows, queryVec, capped);
  }

  async reindexMemoryEmbeddings(): Promise<{ indexed: number; total: number; workers_ai: boolean }> {
    const total = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM memories").one().c;
    if (!this.env.AI) return { indexed: 0, total, workers_ai: false };
    const missing = this.sql
      .exec<MemoryRow>("SELECT id, title, content, tags, created_at, updated_at FROM memories WHERE embedding IS NULL ORDER BY updated_at DESC LIMIT 50")
      .toArray();
    if (missing.length === 0) return { indexed: 0, total, workers_ai: true };

    const texts = missing.map((m) => `${m.title}\n${m.tags ? `[${m.tags}]\n` : ""}${m.content}`);
    const vectors = await embedTextsWithBgeM3(this.env.AI, texts);
    let indexed = 0;
    for (let i = 0; i < missing.length && i < vectors.length; i++) {
      if (vectors[i] && vectors[i].length > 0) {
        this.sql.exec("UPDATE memories SET embedding = ? WHERE id = ?", packEmbedding(vectors[i]), missing[i].id);
        indexed += 1;
      }
    }
    this.logActivity("memory", `Indexed ${indexed} memory embedding(s) via Workers AI BGE-M3`);
    return { indexed, total, workers_ai: true };
  }

  // --- Unified Outbound Notifications ---
  async dispatchNotification(title: string, body: string, source = "system"): Promise<NotifyDispatchResult> {
    const cfg = this.loadConfig();
    const res = await dispatchNotifications(
      {
        telegramBotToken: this.env.TELEGRAM_BOT_TOKEN,
        telegramChatId: cfg.telegram_chat_id || this.env.TELEGRAM_ALLOWED_CHAT_ID || "",
        barkUrl: cfg.bark_url,
        feishuWebhookUrl: cfg.feishu_webhook_url,
        notifyWebhookUrl: cfg.notify_webhook_url,
      },
      { title, body, source, agentId: this.getAgentId() },
    );
    if (res.sent.length > 0 || res.failed.length > 0) {
      this.logActivity(
        "notify",
        `Push (${source}): sent=[${res.sent.join(",")}]${res.failed.length ? ` failed=[${res.failed.map((f) => f.channel).join(",")}]` : ""}`,
        title.slice(0, 140),
      );
    }
    return res;
  }

  // --- Edge Email Inbox (Cloudflare Email Routing Worker) ---
  listEmails(limit = 30, query = ""): EmailRow[] {
    const capped = Math.min(Math.max(limit, 1), 100);
    const q = query.trim();
    if (!q) {
      return this.sql
        .exec<EmailRow>(
          "SELECT id, message_id, sender, recipient, subject, text_body, attachments_json, received_at, status, ai_summary FROM emails ORDER BY received_at DESC LIMIT ?",
          capped,
        )
        .toArray();
    }
    const pat = `%${q}%`;
    return this.sql
      .exec<EmailRow>(
        "SELECT id, message_id, sender, recipient, subject, text_body, attachments_json, received_at, status, ai_summary FROM emails WHERE sender LIKE ? OR subject LIKE ? OR text_body LIKE ? OR ai_summary LIKE ? ORDER BY received_at DESC LIMIT ?",
        pat,
        pat,
        pat,
        pat,
        capped,
      )
      .toArray();
  }

  getEmail(id: number): EmailRow | null {
    return (
      this.sql
        .exec<EmailRow>(
          "SELECT id, message_id, sender, recipient, subject, text_body, attachments_json, received_at, status, ai_summary FROM emails WHERE id = ?",
          id,
        )
        .toArray()[0] || null
    );
  }

  deleteEmail(id: number): boolean {
    const existing = this.sql.exec<{ id: number }>("SELECT id FROM emails WHERE id = ?", id).toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM emails WHERE id = ?", id);
    this.logActivity("email", `Deleted email #${id}`);
    return true;
  }

  async ingestEmail(parsed: ParsedEmail): Promise<EmailRow> {
    const now = Date.now();
    const row = this.sql
      .exec<EmailRow>(
        "INSERT INTO emails (message_id, sender, recipient, subject, text_body, attachments_json, received_at, status, ai_summary) VALUES (?, ?, ?, ?, ?, ?, ?, 'stored', '') RETURNING id, message_id, sender, recipient, subject, text_body, attachments_json, received_at, status, ai_summary",
        parsed.message_id || "",
        parsed.from || "unknown",
        parsed.to || "",
        parsed.subject || "(no subject)",
        parsed.text || parsed.html_excerpt || "",
        JSON.stringify(parsed.attachments || []),
        now,
      )
      .one();
    // Keep latest 100 emails per DO shard to stay compact.
    this.sql.exec("DELETE FROM emails WHERE id NOT IN (SELECT id FROM emails ORDER BY received_at DESC LIMIT 100)");
    this.logActivity("email", `Received email #${row.id}: ${row.subject}`, `From: ${row.sender}`);

    let aiSummary = "";
    const cfg = this.loadConfig();
    if (cfg.email_auto_triage !== false && cfg.api_key && !this.turnBusy) {
      try {
        const triagePrompt = [
          `[Autonomous Email Triage — Email #${row.id}]`,
          `From: ${row.sender}`,
          `To: ${row.recipient}`,
          `Subject: ${row.subject}`,
          parsed.attachments.length > 0
            ? `Attachments: ${parsed.attachments.map((a) => `${a.filename} (${a.content_type})`).join(", ")}`
            : "",
          "",
          "Body:",
          (row.text_body || "(empty)").slice(0, 6000),
          "",
          "Concisely summarize this email (3–5 bullet points max), highlight any verification codes, deadlines, or required actions. If it contains durable facts worth remembering long-term, call memory_save.",
        ]
          .filter(Boolean)
          .join("\n");
        const res = await this.runPrompt(triagePrompt, "email");
        aiSummary = res.text.slice(0, 2000);
        this.sql.exec("UPDATE emails SET status = 'triaged', ai_summary = ? WHERE id = ?", aiSummary, row.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sql.exec("UPDATE emails SET status = 'triage_error', ai_summary = ? WHERE id = ?", `Error: ${msg}`, row.id);
        this.logActivity("error", `Email #${row.id} triage failed`, msg);
      }
    }

    const updated = this.getEmail(row.id) || row;
    this.broadcastWs({
      type: "email_received",
      id: updated.id,
      sender: updated.sender,
      subject: updated.subject,
      summary: updated.ai_summary,
      ts: now,
    });

    const pushBody = updated.ai_summary
      ? `From: ${updated.sender}\n\n${updated.ai_summary}`
      : `From: ${updated.sender}\n\n${updated.text_body.slice(0, 500)}`;
    await this.dispatchNotification(`✉️ [Erebus Inbox] ${updated.subject}`, pushBody, "email");
    return updated;
  }

  // --- Inbound Event Webhooks (/hooks/:id) ---
  listWebhooks(): PublicWebhook[] {
    return this.sql
      .exec<{
        id: string;
        name: string;
        prompt_template: string;
        enabled: number;
        last_triggered_at: number | null;
        trigger_count: number;
        created_at: number;
      }>(
        "SELECT id, name, prompt_template, enabled, last_triggered_at, trigger_count, created_at FROM webhooks ORDER BY created_at DESC LIMIT 50",
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        name: r.name,
        prompt_template: r.prompt_template,
        enabled: r.enabled === 1,
        last_triggered_at: r.last_triggered_at,
        trigger_count: r.trigger_count,
        created_at: r.created_at,
      }));
  }

  createWebhook(input: { name: string; prompt_template?: string }): { webhook: PublicWebhook; secret: string } {
    const cleanName = input.name.trim().slice(0, 64);
    if (!cleanName) throw new Error("Webhook name is required");
    const id = randomToken("wh", 8);
    const secret = randomToken("erbwh", 24);
    const template = (input.prompt_template || "").trim().slice(0, 2000) ||
      "Summarize this incoming {{event}} webhook event concisely and extract any action items:\n\n{{payload}}";
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO webhooks (id, name, secret, prompt_template, enabled, last_triggered_at, trigger_count, created_at) VALUES (?, ?, ?, ?, 1, NULL, 0, ?)",
      id,
      cleanName,
      secret,
      template,
      now,
    );
    this.logActivity("webhook", `Created inbound webhook "${cleanName}" (${id})`);
    return {
      webhook: {
        id,
        name: cleanName,
        prompt_template: template,
        enabled: true,
        last_triggered_at: null,
        trigger_count: 0,
        created_at: now,
      },
      secret,
    };
  }

  deleteWebhook(id: string): boolean {
    const existing = this.sql.exec<{ id: string }>("SELECT id FROM webhooks WHERE id = ?", id).toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM webhooks WHERE id = ?", id);
    this.logActivity("webhook", `Deleted inbound webhook ${id}`);
    return true;
  }

  async verifyInboundWebhook(
    id: string,
    rawBody: string,
    githubSig: string,
    bearerSecret: string,
  ): Promise<{ ok: boolean; name?: string; prompt_template?: string; error?: string }> {
    const row = this.sql
      .exec<{ id: string; name: string; secret: string; prompt_template: string; enabled: number }>(
        "SELECT id, name, secret, prompt_template, enabled FROM webhooks WHERE id = ?",
        id,
      )
      .toArray()[0];
    if (!row || row.enabled !== 1) return { ok: false, error: "Webhook not found" };

    const hmacOk = githubSig ? await verifyGitHubHmacSha256(rawBody, row.secret, githubSig) : false;
    const tokenOk = Boolean(bearerSecret) && constantTimeEqual(bearerSecret, row.secret);
    if (!hmacOk && !tokenOk) return { ok: false, error: "Invalid webhook signature or secret" };

    return { ok: true, name: row.name, prompt_template: row.prompt_template };
  }

  async processInboundWebhook(id: string, eventName: string, rawBody: string): Promise<{ ok: boolean; text: string }> {
    const row = this.sql
      .exec<{ id: string; name: string; prompt_template: string }>(
        "SELECT id, name, prompt_template FROM webhooks WHERE id = ?",
        id,
      )
      .toArray()[0];
    if (!row) return { ok: false, text: "Webhook not found" };

    const now = Date.now();
    this.sql.exec(
      "UPDATE webhooks SET last_triggered_at = ?, trigger_count = trigger_count + 1 WHERE id = ?",
      now,
      id,
    );

    const summary = summarizeInboundWebhookPayload(eventName, rawBody);
    const prompt = expandWebhookPrompt(row.prompt_template, eventName, summary);
    const cfg = this.loadConfig();

    let outputText = summary;
    if (cfg.api_key && !this.turnBusy) {
      try {
        const res = await this.runPrompt(`[Inbound Webhook: ${row.name} · ${eventName}]\n${prompt}`, "webhook");
        outputText = res.text || summary;
      } catch (err) {
        outputText = `${summary}\n\n(Agent run error: ${err instanceof Error ? err.message : String(err)})`;
      }
    }

    this.logActivity("webhook", `Webhook "${row.name}" (${eventName})`, outputText.slice(0, 240));
    this.broadcastWs({
      type: "webhook_fired",
      id: row.id,
      name: row.name,
      event: eventName,
      text: outputText,
      ts: now,
    });
    await this.dispatchNotification(`⚡ [Erebus Hook · ${row.name}]`, outputText, "webhook");
    return { ok: true, text: outputText };
  }

  deleteMemory(id: number): boolean {
    const existing = this.sql.exec<{ id: number }>("SELECT id FROM memories WHERE id = ?", id).toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM memories WHERE id = ?", id);
    this.logActivity("memory", `Deleted memory #${id}`);
    return true;
  }

  // --- Schedules ---
  listSchedules(): ScheduleRow[] {
    return this.sql
      .exec<ScheduleRow>(
        "SELECT id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result, hook_code, hook_state, last_hook_status FROM schedules ORDER BY enabled DESC, run_at ASC",
      )
      .toArray();
  }

  async createSchedule(input: {
    name: string;
    prompt: string;
    run_at: number;
    interval_sec?: number;
    hook_code?: string;
  }): Promise<ScheduleRow> {
    const cleanHook = (input.hook_code || "").trim();
    const row = this.sql
      .exec<ScheduleRow>(
        "INSERT INTO schedules (name, prompt, run_at, interval_sec, enabled, last_result, hook_code, hook_state, last_hook_status) VALUES (?, ?, ?, ?, 1, '', ?, '{}', '') RETURNING id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result, hook_code, hook_state, last_hook_status",
        input.name,
        input.prompt,
        input.run_at,
        input.interval_sec || 0,
        cleanHook,
      )
      .one();
    await this.reconcileAlarm();
    this.logActivity(
      "schedule",
      `Created alarm "${row.name}"${cleanHook ? " (+QuickJS hook)" : ""} for ${new Date(row.run_at).toISOString()}`,
    );
    return row;
  }

  async updateSchedule(
    id: number,
    patch: {
      name?: string;
      prompt?: string;
      interval_sec?: number;
      enabled?: boolean;
      hook_code?: string;
      reset_hook_state?: boolean;
    },
  ): Promise<ScheduleRow> {
    const cur = this.sql
      .exec<ScheduleRow>(
        "SELECT id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result, hook_code, hook_state, last_hook_status FROM schedules WHERE id = ?",
        id,
      )
      .toArray()[0];
    if (!cur) throw new Error(`Schedule #${id} not found`);

    const nextName = patch.name !== undefined && patch.name.trim() ? patch.name.trim() : cur.name;
    const nextPrompt = patch.prompt !== undefined && patch.prompt.trim() ? patch.prompt.trim() : cur.prompt;
    const nextInterval =
      patch.interval_sec !== undefined && Number.isFinite(patch.interval_sec)
        ? Math.max(0, Math.floor(patch.interval_sec))
        : cur.interval_sec;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled;
    const nextHookCode = patch.hook_code !== undefined ? patch.hook_code.trim() : (cur.hook_code || "");
    const nextHookState = patch.reset_hook_state ? "{}" : (cur.hook_state || "{}");

    this.sql.exec(
      "UPDATE schedules SET name = ?, prompt = ?, interval_sec = ?, enabled = ?, hook_code = ?, hook_state = ? WHERE id = ?",
      nextName,
      nextPrompt,
      nextInterval,
      nextEnabled,
      nextHookCode,
      nextHookState,
      id,
    );
    await this.reconcileAlarm();
    this.logActivity("schedule", `Updated alarm #${id} "${nextName}"${nextHookCode ? " (+QuickJS hook)" : ""}`);
    return this.sql
      .exec<ScheduleRow>(
        "SELECT id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result, hook_code, hook_state, last_hook_status FROM schedules WHERE id = ?",
        id,
      )
      .one();
  }

  async deleteSchedule(id: number): Promise<boolean> {
    const existing = this.sql.exec<{ id: number }>("SELECT id FROM schedules WHERE id = ?", id).toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM schedules WHERE id = ?", id);
    await this.reconcileAlarm();
    this.logActivity("schedule", `Deleted alarm #${id}`);
    return true;
  }

  // --- Outbound MCP Servers ---
  listMcpServers(): PublicMcpServer[] {
    return this.sql
      .exec<McpServerRow>("SELECT name, url, token, enabled, created_at FROM mcp_servers ORDER BY name ASC")
      .toArray()
      .map((r) => ({
        name: r.name,
        url: r.url,
        has_token: Boolean(r.token),
        enabled: r.enabled === 1,
        created_at: r.created_at,
      }));
  }

  upsertMcpServer(input: { name: string; url: string; token?: string; enabled?: boolean }): PublicMcpServer {
    const cleanName = input.name.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
    if (!cleanName) throw new Error("Invalid MCP server name");
    const u = new URL(input.url.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      throw new Error("MCP URL must use http:// or https://");
    }
    const existing = this.sql
      .exec<McpServerRow>("SELECT name, url, token, enabled, created_at FROM mcp_servers WHERE name = ?", cleanName)
      .toArray()[0];
    const token = input.token !== undefined ? input.token.trim() : existing?.token || "";
    const enabled = input.enabled === undefined ? 1 : input.enabled ? 1 : 0;
    const now = existing?.created_at || Date.now();
    this.sql.exec(
      "INSERT INTO mcp_servers (name, url, token, enabled, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET url = excluded.url, token = excluded.token, enabled = excluded.enabled",
      cleanName,
      u.href,
      token,
      enabled,
      now,
    );
    this.mcpPool.delete(cleanName);
    this.logActivity("mcp", `Configured MCP server "${cleanName}" (${u.host})`);
    return { name: cleanName, url: u.href, has_token: Boolean(token), enabled: enabled === 1, created_at: now };
  }

  deleteMcpServer(name: string): boolean {
    const existing = this.sql.exec<{ name: string }>("SELECT name FROM mcp_servers WHERE name = ?", name).toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM mcp_servers WHERE name = ?", name);
    this.mcpPool.delete(name);
    this.logActivity("mcp", `Removed MCP server "${name}"`);
    return true;
  }

  async probeMcpServer(name: string) {
    const row = this.sql
      .exec<McpServerRow>("SELECT name, url, token, enabled, created_at FROM mcp_servers WHERE name = ?", name)
      .toArray()[0];
    if (!row) throw new Error(`MCP server "${name}" not found`);
    const rt = await getWasmRuntime();
    const client = new ZpiMcpClient(rt, { url: row.url, token: row.token, namespace: row.name, clientName: "erebus-probe" });
    try {
      const info = await client.connect();
      return {
        ok: true,
        serverInfo: info.serverInfo,
        protocolVersion: info.protocolVersion,
        tools: info.tools.map((t) => ({ name: t.name, description: t.description || "" })),
      };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.includes("error code: 1003")) {
        throw new Error(
          `${raw} — Cloudflare Workers cannot reach direct IPs / 127.0.0.1. Expose your local MCP via HTTPS using \`cloudflared tunnel --url http://127.0.0.1:3927\` or \`tailscale funnel 3927\`.`,
        );
      }
      if (raw.includes("Invalid Host header")) {
        throw new Error(
          `${raw} — Restart your local MCP bridge with \`--trust-proxy\` (e.g. \`zpi mcp serve --http --port 3927 --token <secret> --trust-proxy --allow-playground\`).`,
        );
      }
      throw err;
    } finally {
      await client.close().catch(() => {});
    }
  }

  listActivity(limit = 40): ActivityRow[] {
    return this.sql
      .exec<ActivityRow>(
        "SELECT id, ts, kind, summary, detail FROM activity_log ORDER BY id DESC LIMIT ?",
        Math.min(Math.max(limit, 1), 200),
      )
      .toArray();
  }

  // -------------------------------------------------------------------------
  // Single-User OAuth 2.1 + PKCE + DCR (for Gemini / Claude / ChatGPT / MCP)
  // -------------------------------------------------------------------------

  async registerOAuthClient(input: {
    client_name?: string;
    redirect_uris: string[];
    token_endpoint_auth_method?: string;
  }): Promise<{
    client_id: string;
    client_secret?: string;
    client_name: string;
    redirect_uris: string[];
    token_endpoint_auth_method: string;
    client_id_issued_at: number;
    client_secret_expires_at?: number;
  }> {
    const uris = (input.redirect_uris || []).map((u) => String(u || "").trim()).filter(Boolean);
    if (uris.length === 0 || uris.length > 10) {
      throw new Error("redirect_uris must contain 1 to 10 valid callback URLs");
    }
    for (const u of uris) {
      if (!isAllowedRedirectUri(u)) {
        throw new Error(`Invalid or disallowed redirect_uri: ${u}`);
      }
    }
    const name = String(input.client_name || "").trim().slice(0, 80) || "MCP Client";
    const reqAuth = String(input.token_endpoint_auth_method || "none").trim();
    const authMethod =
      reqAuth === "client_secret_post" || reqAuth === "client_secret_basic" ? reqAuth : "none";

    const clientId = randomToken("erbc", 16);
    const clientSecret = authMethod === "none" ? "" : randomToken("erbs", 24);
    const secretHash = clientSecret ? await sha256Hex(clientSecret) : "";
    const now = Date.now();

    this.sql.exec(
      "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      clientId,
      secretHash,
      name,
      JSON.stringify(uris),
      authMethod,
      now,
    );
    // Keep DCR registrations bounded to latest 100 clients.
    this.sql.exec(
      "DELETE FROM oauth_clients WHERE client_id NOT IN (SELECT client_id FROM oauth_clients ORDER BY created_at DESC LIMIT 100)",
    );
    this.logActivity("oauth", `Registered OAuth client "${name}" (${clientId})`);

    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: authMethod,
      client_id_issued_at: Math.floor(now / 1000),
    };
  }

  getOAuthClient(clientId: string): OAuthClientPublic | null {
    const row = this.sql
      .exec<{
        client_id: string;
        client_secret_hash: string;
        client_name: string;
        redirect_uris: string;
        token_endpoint_auth_method: string;
        created_at: number;
      }>(
        "SELECT client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at FROM oauth_clients WHERE client_id = ?",
        clientId,
      )
      .toArray()[0];
    if (!row) return null;
    let uris: string[] = [];
    try {
      uris = JSON.parse(row.redirect_uris) as string[];
    } catch {}
    return {
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_uris: uris,
      has_secret: Boolean(row.client_secret_hash),
      token_endpoint_auth_method: row.token_endpoint_auth_method,
      created_at: row.created_at,
    };
  }

  listOAuthClients(): OAuthClientPublic[] {
    return this.sql
      .exec<{
        client_id: string;
        client_secret_hash: string;
        client_name: string;
        redirect_uris: string;
        token_endpoint_auth_method: string;
        created_at: number;
      }>(
        "SELECT client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at FROM oauth_clients ORDER BY created_at DESC LIMIT 50",
      )
      .toArray()
      .map((r) => {
        let uris: string[] = [];
        try {
          uris = JSON.parse(r.redirect_uris) as string[];
        } catch {}
        return {
          client_id: r.client_id,
          client_name: r.client_name,
          redirect_uris: uris,
          has_secret: Boolean(r.client_secret_hash),
          token_endpoint_auth_method: r.token_endpoint_auth_method,
          created_at: r.created_at,
        };
      });
  }

  deleteOAuthClient(clientId: string): boolean {
    const existing = this.sql
      .exec<{ client_id: string }>("SELECT client_id FROM oauth_clients WHERE client_id = ?", clientId)
      .toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM oauth_tokens WHERE client_id = ?", clientId);
    this.sql.exec("DELETE FROM oauth_codes WHERE client_id = ?", clientId);
    this.sql.exec("DELETE FROM oauth_clients WHERE client_id = ?", clientId);
    this.logActivity("oauth", `Deleted OAuth client ${clientId} and revoked its tokens`);
    return true;
  }

  async createOAuthCode(input: {
    client_id: string;
    redirect_uri: string;
    code_challenge: string;
    code_challenge_method: string;
    scope: string;
    resource: string;
    agent_id: string;
  }): Promise<{ code: string }> {
    const client = this.getOAuthClient(input.client_id);
    if (!client) throw new Error("Unknown client_id");
    if (!client.redirect_uris.includes(input.redirect_uri)) {
      throw new Error("redirect_uri does not match registered client");
    }
    const now = Date.now();
    this.sql.exec("DELETE FROM oauth_codes WHERE expires_at < ?", now);
    const code = randomToken("erba", 24);
    const codeHash = await sha256Hex(code);
    this.sql.exec(
      "INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, agent_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      codeHash,
      input.client_id,
      input.redirect_uri,
      input.code_challenge || "",
      input.code_challenge_method || "S256",
      input.scope || "mcp",
      input.resource || "",
      sanitizeAgentSlug(input.agent_id, "primary"),
      now + 60_000,
    );
    this.logActivity("oauth", `Approved OAuth code for "${client.client_name}" (DO:${input.agent_id})`);
    return { code };
  }

  async exchangeOAuthCode(input: {
    code: string;
    client_id: string;
    client_secret?: string;
    redirect_uri: string;
    code_verifier?: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    error_description?: string;
    access_token?: string;
    token_type?: string;
    expires_in?: number;
    refresh_token?: string;
    scope?: string;
  }> {
    const codeHash = await sha256Hex(input.code);
    const row = this.sql
      .exec<{
        code_hash: string;
        client_id: string;
        redirect_uri: string;
        code_challenge: string;
        code_challenge_method: string;
        scope: string;
        agent_id: string;
        expires_at: number;
      }>(
        "SELECT code_hash, client_id, redirect_uri, code_challenge, code_challenge_method, scope, agent_id, expires_at FROM oauth_codes WHERE code_hash = ?",
        codeHash,
      )
      .toArray()[0];

    // Single-use: consume immediately if present.
    if (row) this.sql.exec("DELETE FROM oauth_codes WHERE code_hash = ?", codeHash);

    if (!row || row.expires_at < Date.now()) {
      return { ok: false, error: "invalid_grant", error_description: "Authorization code is invalid or expired" };
    }
    if (row.client_id !== input.client_id) {
      return { ok: false, error: "invalid_grant", error_description: "client_id mismatch" };
    }
    if (input.redirect_uri && row.redirect_uri !== input.redirect_uri) {
      return { ok: false, error: "invalid_grant", error_description: "redirect_uri mismatch" };
    }

    const clientRow = this.sql
      .exec<{ client_secret_hash: string; client_name: string }>(
        "SELECT client_secret_hash, client_name FROM oauth_clients WHERE client_id = ?",
        row.client_id,
      )
      .toArray()[0];
    if (!clientRow) {
      return { ok: false, error: "invalid_client", error_description: "Unknown OAuth client" };
    }

    if (clientRow.client_secret_hash) {
      const providedHash = input.client_secret ? await sha256Hex(input.client_secret) : "";
      if (!providedHash || !constantTimeEqual(providedHash, clientRow.client_secret_hash)) {
        return { ok: false, error: "invalid_client", error_description: "Invalid client_secret" };
      }
    }

    // Verify PKCE S256 (required whenever code_challenge was supplied or public client).
    if (row.code_challenge) {
      const validPkce = await verifyPkceS256(input.code_verifier || "", row.code_challenge);
      if (!validPkce) {
        return { ok: false, error: "invalid_grant", error_description: "PKCE code_verifier verification failed" };
      }
    } else if (!clientRow.client_secret_hash) {
      return { ok: false, error: "invalid_grant", error_description: "PKCE code_challenge is required for public clients" };
    }

    const now = Date.now();
    const accessTtlSec = 3600; // 1 hour
    const refreshTtlSec = 60 * 60 * 24 * 30; // 30 days
    const tokenId = randomToken("tok", 12);
    const accessToken = randomToken("erbo", 28);
    const refreshToken = randomToken("erbr", 28);
    const [accessHash, refreshHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);

    this.sql.exec(
      "INSERT INTO oauth_tokens (token_id, access_hash, refresh_hash, client_id, client_name, scope, agent_id, access_expires_at, refresh_expires_at, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      tokenId,
      accessHash,
      refreshHash,
      row.client_id,
      clientRow.client_name,
      row.scope || "mcp",
      row.agent_id,
      now + accessTtlSec * 1000,
      now + refreshTtlSec * 1000,
      now,
      null,
    );
    this.logActivity("oauth", `Issued MCP OAuth token for "${clientRow.client_name}" (DO:${row.agent_id})`);

    return {
      ok: true,
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: accessTtlSec,
      refresh_token: refreshToken,
      scope: row.scope || "mcp",
    };
  }

  async refreshOAuthToken(input: {
    refresh_token: string;
    client_id?: string;
    client_secret?: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    error_description?: string;
    access_token?: string;
    token_type?: string;
    expires_in?: number;
    refresh_token?: string;
    scope?: string;
  }> {
    const refreshHash = await sha256Hex(input.refresh_token);
    const row = this.sql
      .exec<{
        token_id: string;
        client_id: string;
        client_name: string;
        scope: string;
        agent_id: string;
        refresh_expires_at: number;
      }>(
        "SELECT token_id, client_id, client_name, scope, agent_id, refresh_expires_at FROM oauth_tokens WHERE refresh_hash = ?",
        refreshHash,
      )
      .toArray()[0];

    const now = Date.now();
    if (!row || row.refresh_expires_at < now) {
      return { ok: false, error: "invalid_grant", error_description: "Refresh token is invalid or expired" };
    }
    if (input.client_id && row.client_id !== input.client_id) {
      return { ok: false, error: "invalid_grant", error_description: "client_id mismatch" };
    }

    const clientRow = this.sql
      .exec<{ client_secret_hash: string }>("SELECT client_secret_hash FROM oauth_clients WHERE client_id = ?", row.client_id)
      .toArray()[0];
    if (clientRow?.client_secret_hash) {
      const providedHash = input.client_secret ? await sha256Hex(input.client_secret) : "";
      if (!providedHash || !constantTimeEqual(providedHash, clientRow.client_secret_hash)) {
        return { ok: false, error: "invalid_client", error_description: "Invalid client_secret" };
      }
    }

    const accessTtlSec = 3600;
    const refreshTtlSec = 60 * 60 * 24 * 30;
    const nextAccess = randomToken("erbo", 28);
    const nextRefresh = randomToken("erbr", 28);
    const [nextAccessHash, nextRefreshHash] = await Promise.all([sha256Hex(nextAccess), sha256Hex(nextRefresh)]);

    this.sql.exec(
      "UPDATE oauth_tokens SET access_hash = ?, refresh_hash = ?, access_expires_at = ?, refresh_expires_at = ?, last_used_at = ? WHERE token_id = ?",
      nextAccessHash,
      nextRefreshHash,
      now + accessTtlSec * 1000,
      now + refreshTtlSec * 1000,
      now,
      row.token_id,
    );

    return {
      ok: true,
      access_token: nextAccess,
      token_type: "Bearer",
      expires_in: accessTtlSec,
      refresh_token: nextRefresh,
      scope: row.scope || "mcp",
    };
  }

  async verifyOAuthAccessToken(accessToken: string): Promise<{ valid: boolean; agent_id: string; client_name: string }> {
    const hash = await sha256Hex(accessToken);
    const row = this.sql
      .exec<{ token_id: string; agent_id: string; client_name: string; access_expires_at: number }>(
        "SELECT token_id, agent_id, client_name, access_expires_at FROM oauth_tokens WHERE access_hash = ?",
        hash,
      )
      .toArray()[0];
    const now = Date.now();
    if (!row || row.access_expires_at < now) {
      return { valid: false, agent_id: "primary", client_name: "" };
    }
    this.sql.exec("UPDATE oauth_tokens SET last_used_at = ? WHERE token_id = ?", now, row.token_id);
    return { valid: true, agent_id: row.agent_id, client_name: row.client_name };
  }

  listOAuthTokens(): OAuthTokenPublic[] {
    return this.sql
      .exec<OAuthTokenPublic>(
        "SELECT token_id, client_id, client_name, scope, agent_id, access_expires_at, refresh_expires_at, created_at, last_used_at FROM oauth_tokens ORDER BY created_at DESC LIMIT 50",
      )
      .toArray();
  }

  revokeOAuthToken(tokenId: string): boolean {
    const existing = this.sql
      .exec<{ token_id: string }>("SELECT token_id FROM oauth_tokens WHERE token_id = ?", tokenId)
      .toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM oauth_tokens WHERE token_id = ?", tokenId);
    this.logActivity("oauth", `Revoked OAuth token ${tokenId}`);
    return true;
  }

  // -------------------------------------------------------------------------
  // Non-streaming Prompt Runner (for Telegram, Alarms, and Inbound /mcp)
  // -------------------------------------------------------------------------

  async runPrompt(prompt: string, source = "api"): Promise<{ text: string; thinking: string; turns: number }> {
    if (this.turnBusy) throw new Error("Erebus is already processing a turn. Please wait.");
    const cfg = this.loadConfig();
    if (!cfg.api_key) {
      throw new Error("No LLM API key configured yet. Open /admin → Models & Keys to configure your model.");
    }
    this.turnBusy = true;
    this.setRunState("WAKING_DO", source);
    const { session, mcpClients, mcpRouters } = await this.openHydratedSession();
    try {
      this.setRunState("THINKING", cfg.model);
      const done = await session.runTurn(prompt, {
        maxSteps: cfg.max_steps,
        parallelTools: true,
        transport: (req, onChunk) => this.runSseTransport(cfg, req, onChunk, { retries: 2 }),
        onAction: (act) => {
          if (act.action === "tool_calls") {
            const names = act.calls.map((c) => c.name).join(", ");
            this.setRunState("TOOL_CALL", names);
          } else if (act.action === "http_request") {
            this.setRunState("THINKING", cfg.model);
          }
        },
        executeTool: async (call) => {
          for (const r of mcpRouters) {
            if (r.isMcpTool(call.name)) return r.executeTool(call);
          }
          return this.executeBuiltinTool(call);
        },
      });
      this.saveSnapshot(session);
      const text = done.action === "done" ? done.text : "";
      const thinking = done.action === "done" ? done.thinking : "";
      const stats = done.action === "done" ? done.stats : session.stats();
      this.logActivity(source, `Turn complete (${cfg.model})`, text.slice(0, 300));
      this.broadcastWs({ type: "session_updated", reason: source, ts: Date.now() });
      return { text, thinking, turns: stats.turns };
    } finally {
      await this.browserCdpSession.close();
      await this.closeMcpClients(mcpClients);
      session.destroy();
      this.turnBusy = false;
      this.setRunState("IDLE");
    }
  }

  // -------------------------------------------------------------------------
  // Inbound /mcp Server (powered by zpi-core.wasm ZpiMcpServer)
  // -------------------------------------------------------------------------

  async handleInboundMcp(request: Request): Promise<Response> {
    const rt = await getWasmRuntime();
    const server = new ZpiMcpServer(rt, {
      name: "erebus",
      version: "0.2.0",
      instructions: "Erebus edge personal agent MCP interface (memories, inbox emails, schedules, and ask).",
      tools: INBOUND_MCP_TOOLS,
      corsOrigins: ["*"],
      executeTool: async (call) => {
        const args = call.arguments || {};
        if (call.name === "erebus_memory_search") {
          return this.executeBuiltinTool({ name: "memory_search", arguments: args });
        }
        if (call.name === "erebus_memory_save") {
          return this.executeBuiltinTool({ name: "memory_save", arguments: args });
        }
        if (call.name === "erebus_schedule_list") {
          return this.executeBuiltinTool({ name: "schedule_list", arguments: {} });
        }
        if (call.name === "erebus_schedule_create") {
          return this.executeBuiltinTool({ name: "schedule_create", arguments: args });
        }
        if (call.name === "erebus_email_list") {
          return this.executeBuiltinTool({ name: "email_list", arguments: args });
        }
        if (call.name === "erebus_ask") {
          const res = await this.runPrompt(String(args.prompt || ""), "mcp");
          return { output: res.text };
        }
        return { output: `Unknown tool: ${call.name}`, is_error: true };
      },
    });
    return server.handleFetch(request);
  }

  // -------------------------------------------------------------------------
  // Internal HTTP / WebSocket Entrypoint via DO `fetch()`
  // -------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const agentHeader = request.headers.get("x-erebus-agent-id");
    if (agentHeader) this.setAgentIdentity(agentHeader);

    if (request.method === "GET" && url.pathname === "/internal/ws") {
      return this.handleWebSocketUpgrade(request);
    }
    if (request.method === "GET" && url.pathname === "/internal/rtc-ws") {
      return this.handleRtcWebSocketUpgrade(request);
    }
    if (request.method === "POST" && url.pathname === "/internal/chat") {
      return this.handleStreamingChat(request);
    }
    if (url.pathname === "/internal/mcp") {
      return this.handleInboundMcp(request);
    }
    return new Response("Not found", { status: 404 });
  }

  private async handleStreamingChat(request: Request): Promise<Response> {
    if (this.turnBusy) {
      return Response.json({ error: "Erebus is already running a turn." }, { status: 409 });
    }
    let body: { prompt?: string; continue?: boolean; steps_done?: number };
    try {
      body = (await request.json()) as { prompt?: string; continue?: boolean; steps_done?: number };
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const isContinue = Boolean(body.continue);
    const prompt = isContinue ? CONTINUE_CHECKPOINT_PROMPT : String(body.prompt || "").trim();
    if (!prompt) {
      return Response.json({ error: "prompt is required" }, { status: 400 });
    }
    const initialStepsDone = Math.max(0, Math.floor(Number(body.steps_done) || 0));

    const cfg = this.loadConfig();
    if (!cfg.api_key) {
      return Response.json(
        { error: "No LLM API key configured. Open /admin → Models & Keys to configure your provider." },
        { status: 400 },
      );
    }

    this.turnBusy = true;
    this.setRunState("WAKING_DO", isContinue ? "continuing turn" : "hydrating wasm");
    const encoder = new TextEncoder();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();

    const emit = async (event: string, data: unknown) => {
      try {
        await writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      } catch {}
    };

    const toolStartTimes = new Map<string, number>();
    let subrequestsUsed = 0;
    const countSubrequest = (n = 1) => {
      subrequestsUsed += n;
    };

    const runPromise = (async () => {
      const { session, mcpClients, mcpRouters, mcpStatus } = await this.openHydratedSession(countSubrequest);
      try {
        await emit("meta", {
          agent_id: this.getAgentId(),
          provider: cfg.provider,
          model: cfg.model,
          mcp: mcpStatus,
          continued: isContinue,
        });
        this.setRunState("THINKING", cfg.model);

        session.pushUser(prompt);

        let stepsDone = initialStepsDone;
        const maxSteps = cfg.max_steps;
        let finished = false;
        let finalText = "";
        let finalThinking = "";

        while (stepsDone < maxSteps) {
          if (request.signal.aborted) {
            session.abort({ keepPartialText: true });
            throw new DOMException("Aborted", "AbortError");
          }

          const action = session.step();
          stepsDone += 1;

          if (action.action === "http_request") {
            // Checkpoint cleanly before exceeding Cloudflare Workers' 50-subrequest Free plan limit.
            if (subrequestsUsed >= SUBREQUEST_SOFT_BUDGET) {
              this.saveSnapshot(session);
              this.logActivity("chat", `Edge subrequest checkpoint (${subrequestsUsed} subrequests, step ${stepsDone})`);
              await emit("continue", {
                subrequests: subrequestsUsed,
                steps_done: stepsDone,
              });
              finished = true;
              break;
            }

            this.setRunState("THINKING", cfg.model);
            countSubrequest(1);
            await this.runSseTransport(
              cfg,
              action,
              (chunk) => {
                const events = session.feedSse(chunk);
                for (const ev of events) {
                  if (ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "usage") {
                    void emit(ev.type, ev);
                  }
                }
              },
              {
                retries: 2,
                signal: request.signal,
                onRetry: () => countSubrequest(1),
              },
            );
            session.finishStream();
          } else if (action.action === "tool_calls") {
            this.setRunState("TOOL_CALL", action.calls.map((c) => c.name).join(", "));
            for (const c of action.calls) {
              toolStartTimes.set(c.id, Date.now());
              await emit("tool_start", {
                id: c.id,
                name: c.name,
                arguments: c.arguments,
                is_mcp: mcpRouters.some((r) => r.isMcpTool(c.name)),
              });
            }

            const results = await Promise.all(
              action.calls.map(async (call) => {
                try {
                  for (const r of mcpRouters) {
                    if (r.isMcpTool(call.name)) return await r.executeTool(call);
                  }
                  if (call.name === "web_fetch") countSubrequest(2);
                  if (call.name === "edge_sh") countSubrequest(8); // one fetch (up to 5 redirects) + one VFS write
                  if (call.name.startsWith("browser_")) countSubrequest(4); // Browser Run launch/connect/upgrade/close, conservatively per tool
                  return await this.executeBuiltinTool(call);
                } catch (toolErr) {
                  const emsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
                  return { output: `Tool error: ${emsg}`, is_error: true };
                }
              }),
            );

            for (let idx = 0; idx < action.calls.length; idx++) {
              const call = action.calls[idx];
              const result = results[idx];
              const meta = session.submitToolResult({
                tool_call_id: call.id,
                tool_name: call.name,
                output: result.output ?? "",
                is_error: Boolean(result.is_error),
                hint: result.hint ?? "",
                images: (result as { images?: Array<{ mime_type: string; data: string }> }).images,
              });
              const started = toolStartTimes.get(call.id);
              const durationMs = started ? Math.max(1, Date.now() - started) : 0;
              toolStartTimes.delete(call.id);
              await emit("tool_end", {
                id: call.id,
                name: call.name,
                output: (result.output ?? "").slice(0, 2000),
                is_error: Boolean(result.is_error),
                indexed: meta.indexed,
                bytes_saved: meta.bytes_saved,
                duration_ms: durationMs,
              });
            }
          } else if (action.action === "done" || action.action === "idle") {
            finalText = action.action === "done" ? action.text : "";
            finalThinking = action.action === "done" ? action.thinking : "";
            if (action.action === "done" && action.stop_reason === "length") {
              const warn = `\n\n[⚠️ 输出达到 max_tokens (${cfg.max_tokens}) 上限，可在 /admin → Models & Keys 调大 Max Output Tokens]`;
              finalText += warn;
              await emit("text_delta", { type: "text_delta", text: warn });
            }
            this.saveSnapshot(session);
            const stats = action.action === "done" ? action.stats : session.stats();
            this.logActivity("chat", `Web chat turn (${cfg.model})`, finalText.slice(0, 240));
            await emit("done", {
              text: finalText,
              thinking: finalThinking,
              stats,
            });
            finished = true;
            break;
          } else {
            throw new Error(`Unexpected WASM action: ${JSON.stringify(action)}`);
          }
        }

        if (!finished) {
          throw new Error(`Exceeded max_steps (${maxSteps}). Raise Max Steps in /admin → Models & Keys if needed.`);
        }
      } catch (err) {
        try {
          if (session.stats().phase !== "idle") {
            session.abort({ keepPartialText: true });
          }
          this.saveSnapshot(session);
        } catch {}
        const msg = err instanceof Error ? err.message : String(err);
        this.logActivity("error", "Web chat turn failed", msg);
        await emit("error", { error: msg });
      } finally {
        await this.browserCdpSession.close();
        await this.closeMcpClients(mcpClients);
        session.destroy();
        this.turnBusy = false;
        this.setRunState("IDLE");
        await writer.close().catch(() => {});
      }
    })();

    this.ctx.waitUntil(runPromise);

    return new Response(readable, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
}
