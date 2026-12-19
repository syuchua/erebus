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
import { sendTelegramMessage } from "./telegram.ts";
import type {
  ActivityRow,
  AgentConfig,
  AgentStatus,
  Env,
  McpServerRow,
  MemoryRow,
  PublicAgentConfig,
  PublicMcpServer,
  ScheduleRow,
  SessionStatsSummary,
} from "./types.ts";

const DEFAULT_SYSTEM_PROMPT = [
  "You are EREBUS — an autonomous personal AI agent living inside a Cloudflare Durable Object, powered by the freestanding zpi-core.wasm kernel.",
  "You persist across sessions, maintain long-term SQLite memories, schedule self-waking alarms, fetch public web pages, and dynamically connect to external/local MCP servers.",
  "Be concise, sharp, and proactive. When the user asks you to remember something important, call `memory_save`. When asked to check back or remind later, call `schedule_create`.",
].join(" ");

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
    description: "Schedule a one-shot or recurring Durable Object alarm that will wake Erebus up to execute a prompt and optionally notify Telegram.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short label for this schedule" },
        prompt: { type: "string", description: "Instruction Erebus will run when the alarm fires" },
        delay_seconds: { type: "integer", minimum: 10, maximum: 31536000, description: "Seconds from now to first run" },
        run_at_iso: { type: "string", description: "Optional ISO-8601 timestamp for first run (overrides delay_seconds)" },
        interval_seconds: { type: "integer", minimum: 0, maximum: 2592000, description: "0 for one-shot; >=60 for recurring interval" },
      },
      required: ["name", "prompt"],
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

export class ErebusAgent extends DurableObject<Env> {
  private sql: SqlStorage;
  private turnBusy = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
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
      `);
    });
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

  private logActivity(kind: string, summary: string, detail = ""): void {
    this.sql.exec(
      "INSERT INTO activity_log (ts, kind, summary, detail) VALUES (?, ?, ?, ?)",
      Date.now(),
      kind,
      summary.slice(0, 240),
      detail.slice(0, 4000),
    );
    // Keep log bounded to latest 200 rows.
    this.sql.exec(
      "DELETE FROM activity_log WHERE id NOT IN (SELECT id FROM activity_log ORDER BY id DESC LIMIT 200)",
    );
  }

  private loadConfig(): AgentConfig {
    const raw = this.getKv("config");
    const envProvider = this.env.LLM_PROVIDER || "openai";
    const defaults: AgentConfig = {
      provider: envProvider,
      endpoint: this.env.LLM_ENDPOINT || defaultEndpointFor(envProvider),
      model: this.env.LLM_MODEL || "gpt-4.1-mini",
      api_key: this.env.LLM_API_KEY || "",
      system_prompt: DEFAULT_SYSTEM_PROMPT,
      thinking_level: "off",
      context_mode: "auto",
      telegram_chat_id: this.env.TELEGRAM_ALLOWED_CHAT_ID || "",
    };
    if (!raw) return defaults;
    try {
      const parsed = JSON.parse(raw) as Partial<AgentConfig>;
      const provider = parsed.provider || defaults.provider;
      return {
        provider,
        endpoint: parsed.endpoint || defaults.endpoint || defaultEndpointFor(provider),
        model: parsed.model || defaults.model,
        api_key: parsed.api_key ?? defaults.api_key,
        system_prompt: parsed.system_prompt || defaults.system_prompt,
        thinking_level: parsed.thinking_level || defaults.thinking_level,
        context_mode: parsed.context_mode || defaults.context_mode,
        telegram_chat_id: parsed.telegram_chat_id ?? defaults.telegram_chat_id,
      };
    } catch {
      return defaults;
    }
  }

  private toPublicConfig(cfg: AgentConfig): PublicAgentConfig {
    const { api_key, ...rest } = cfg;
    return {
      ...rest,
      has_api_key: Boolean(api_key),
      api_key_hint: maskKey(api_key),
    };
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

  private async openHydratedSession(): Promise<{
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
    mcpStatus: Array<{ name: string; ok: boolean; tools: number; error?: string }>;
  }> {
    const rt = await getWasmRuntime();
    const cfg = this.loadConfig();

    // Inject top recent long-term memories into system prompt dynamically.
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
      thinking_level: cfg.thinking_level,
      context_mode: cfg.context_mode,
      compaction: { enabled: true, reserve_tokens: 16384, keep_recent_tokens: 20000 },
      tools: BUILTIN_TOOLS,
    });

    const snap = this.loadSnapshot();
    if (snap) {
      try {
        session.importState(snap);
        // Re-apply latest hot config (including fresh memories in system_prompt)
        session.updateConfig({
          provider: cfg.provider,
          endpoint: cfg.endpoint,
          model: cfg.model,
          api_key: cfg.api_key,
          system_prompt: cfg.system_prompt + memContext,
          thinking_level: cfg.thinking_level,
          context_mode: cfg.context_mode,
        });
      } catch (err) {
        this.logActivity("warn", "Failed to restore previous session snapshot; starting fresh", String(err));
      }
    }

    // Dynamically connect enabled external/local Streamable HTTP MCP servers.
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
    const mcpStatus: Array<{ name: string; ok: boolean; tools: number; error?: string }> = [];

    await Promise.all(
      servers.map(async (srv) => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 8_000);
        try {
          const client = new ZpiMcpClient(rt, {
            url: srv.url,
            token: srv.token,
            namespace: srv.name,
            clientName: "erebus-edge",
          });
          await client.connect({ signal: ac.signal });
          const binding = client.attachToSession(session, { namespace: srv.name });
          mcpClients.push(client);
          mcpRouters.push({
            isMcpTool: binding.isMcpTool,
            executeTool: async (call) => {
              const r = await binding.executeTool(call);
              return typeof r === "string" ? { output: r, is_error: false } : r;
            },
          });
          mcpStatus.push({ name: srv.name, ok: true, tools: binding.registered.length });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          mcpStatus.push({ name: srv.name, ok: false, tools: 0, error: msg });
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    return { rt, session, cfg, mcpClients, mcpRouters, mcpStatus };
  }

  private async closeMcpClients(clients: ZpiMcpClient[]): Promise<void> {
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
  }

  // -------------------------------------------------------------------------
  // Built-in Edge Tool Dispatcher
  // -------------------------------------------------------------------------

  private async executeBuiltinTool(call: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<{ output: string; is_error?: boolean; hint?: string }> {
    const args = call.arguments || {};
    switch (call.name) {
      case "memory_save": {
        const title = String(args.title || "").trim();
        const content = String(args.content || "").trim();
        const tags = String(args.tags || "").trim();
        if (!title || !content) return { output: "title and content are required", is_error: true };
        const row = this.saveMemory(title, content, tags);
        return { output: `Saved memory #${row.id}: ${row.title}`, hint: "memory_save" };
      }
      case "memory_search": {
        const query = String(args.query || "").trim();
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
        const rows = this.searchMemories(query, limit);
        if (rows.length === 0) return { output: "(no matching memories)", hint: "memory_search" };
        return {
          output: rows
            .map((m) => `#${m.id} ${m.title}${m.tags ? ` [${m.tags}]` : ""}\n${m.content}`)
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
        const row = await this.createSchedule({ name, prompt, run_at: runAt, interval_sec: intervalSec });
        return {
          output: `Scheduled #${row.id} "${row.name}" for ${new Date(row.run_at).toISOString()}${row.interval_sec ? ` (every ${row.interval_sec}s)` : " (one-shot)"}`,
          hint: "schedule_create",
        };
      }
      case "schedule_list": {
        const rows = this.listSchedules();
        if (rows.length === 0) return { output: "(no schedules configured)" };
        return {
          output: rows
            .map(
              (s) =>
                `#${s.id} [${s.enabled ? "ACTIVE" : "DONE"}] ${s.name} · next=${new Date(s.run_at).toISOString()}${s.interval_sec ? ` · every ${s.interval_sec}s` : ""}\nPrompt: ${s.prompt}`,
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
      case "current_time": {
        const now = Date.now();
        return { output: JSON.stringify({ iso: new Date(now).toISOString(), epoch_ms: now }) };
      }
      default:
        return { output: `Unknown tool: ${call.name}`, is_error: true };
    }
  }

  // -------------------------------------------------------------------------
  // Durable Object Alarm Loop (Autonomous Wakeup)
  // -------------------------------------------------------------------------

  private async reconcileAlarm(): Promise<number | null> {
    const rows = this.sql
      .exec<{ next_at: number | null }>("SELECT MIN(run_at) AS next_at FROM schedules WHERE enabled = 1")
      .toArray();
    const nextAt = rows[0]?.next_at ?? null;
    if (nextAt !== null) {
      await this.ctx.storage.setAlarm(Math.max(nextAt, Date.now() + 1_000));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
    return nextAt;
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const due = this.sql
      .exec<ScheduleRow>(
        "SELECT id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result FROM schedules WHERE enabled = 1 AND run_at <= ? ORDER BY run_at ASC",
        now + 1_000,
      )
      .toArray();

    for (const job of due) {
      // Persist schedule advancement BEFORE executing external LLM fetch so retries don't double-fire.
      if (job.interval_sec > 0) {
        const nextRun = Math.max(now + job.interval_sec * 1000, job.run_at + job.interval_sec * 1000);
        this.sql.exec("UPDATE schedules SET run_at = ?, last_run_at = ? WHERE id = ?", nextRun, now, job.id);
      } else {
        this.sql.exec("UPDATE schedules SET enabled = 0, last_run_at = ? WHERE id = ?", now, job.id);
      }

      try {
        const res = await this.runPrompt(`[Scheduled Alarm: ${job.name}]\n${job.prompt}`, "alarm");
        const summary = res.text.slice(0, 2000);
        this.sql.exec("UPDATE schedules SET last_result = ? WHERE id = ?", summary, job.id);
        this.logActivity("alarm", `Ran schedule "${job.name}"`, summary);

        const cfg = this.loadConfig();
        const chatId = cfg.telegram_chat_id || this.env.TELEGRAM_ALLOWED_CHAT_ID || "";
        if (this.env.TELEGRAM_BOT_TOKEN && chatId) {
          await sendTelegramMessage(this.env.TELEGRAM_BOT_TOKEN, chatId, `⏰ [Erebus · ${job.name}]\n\n${res.text}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sql.exec("UPDATE schedules SET last_result = ? WHERE id = ?", `Error: ${msg}`, job.id);
        this.logActivity("error", `Schedule "${job.name}" failed`, msg);
      }
    }

    await this.reconcileAlarm();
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
    const schedCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM schedules WHERE enabled = 1").one().c;
    const mcpCount = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM mcp_servers WHERE enabled = 1").one().c;
    const nextAlarm = await this.ctx.storage.getAlarm();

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
      wasm: ver,
      busy: this.turnBusy,
      config: this.toPublicConfig(cfg),
      counts: {
        memories: memCount,
        active_schedules: schedCount,
        enabled_mcp_servers: mcpCount,
      },
      next_alarm_at: nextAlarm,
      stats,
    };
  }

  async updateConfig(patch: Partial<AgentConfig>): Promise<PublicAgentConfig> {
    const cur = this.loadConfig();
    const nextProvider = patch.provider ?? cur.provider;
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
      system_prompt: patch.system_prompt !== undefined ? patch.system_prompt : cur.system_prompt,
      thinking_level: patch.thinking_level ?? cur.thinking_level,
      context_mode: patch.context_mode ?? cur.context_mode,
      telegram_chat_id: patch.telegram_chat_id !== undefined ? patch.telegram_chat_id.trim() : cur.telegram_chat_id,
    };
    this.setKv("config", JSON.stringify(next));
    this.logActivity("config", `Updated config (${next.provider} / ${next.model})`);
    return this.toPublicConfig(next);
  }

  async getMessages(limit = 80): Promise<{
    total: number;
    messages: Array<{ role: string; text: string; thinking?: string; tool_name?: string; is_error?: boolean }>;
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
        messages: res.messages.map((m) => ({
          role: m.role,
          text: m.text,
          ...(m.thinking ? { thinking: m.thinking } : {}),
          ...(m.tool_name ? { tool_name: m.tool_name } : {}),
          ...(m.is_error ? { is_error: m.is_error } : {}),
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
    if (!cfg.api_key) throw new Error("Configure an LLM API key in the Config tab first.");
    this.turnBusy = true;
    const { session, mcpClients } = await this.openHydratedSession();
    try {
      const res = await session.compact({
        force: true,
        instructions: instructions || undefined,
        transport: (req, onChunk) => fetchSseTransport(req, onChunk, { retries: 2 }),
      });
      this.saveSnapshot(session);
      this.logActivity("session", `Compacted context (${res.before_messages ?? 0} -> ${res.after_messages ?? 0} msgs)`);
      return {
        compacted: res.compacted,
        before_messages: res.before_messages,
        after_messages: res.after_messages,
        compactions: res.compactions,
      };
    } finally {
      await this.closeMcpClients(mcpClients);
      session.destroy();
      this.turnBusy = false;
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

  saveMemory(title: string, content: string, tags = ""): MemoryRow {
    const now = Date.now();
    const existing = this.sql
      .exec<{ id: number }>("SELECT id FROM memories WHERE lower(title) = lower(?) LIMIT 1", title)
      .toArray();
    if (existing.length > 0) {
      this.sql.exec(
        "UPDATE memories SET content = ?, tags = ?, updated_at = ? WHERE id = ?",
        content,
        tags,
        now,
        existing[0].id,
      );
      return this.sql
        .exec<MemoryRow>("SELECT id, title, content, tags, created_at, updated_at FROM memories WHERE id = ?", existing[0].id)
        .one();
    }
    const inserted = this.sql
      .exec<MemoryRow>(
        "INSERT INTO memories (title, content, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id, title, content, tags, created_at, updated_at",
        title,
        content,
        tags,
        now,
        now,
      )
      .one();
    this.logActivity("memory", `Saved memory "${title}"`);
    return inserted;
  }

  searchMemories(query: string, limit = 20): MemoryRow[] {
    const q = query.trim();
    if (!q) return this.listMemories(limit);
    const pat = `%${q}%`;
    return this.sql
      .exec<MemoryRow>(
        "SELECT id, title, content, tags, created_at, updated_at FROM memories WHERE title LIKE ? OR content LIKE ? OR tags LIKE ? ORDER BY updated_at DESC LIMIT ?",
        pat,
        pat,
        pat,
        Math.min(Math.max(limit, 1), 100),
      )
      .toArray();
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
        "SELECT id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result FROM schedules ORDER BY enabled DESC, run_at ASC",
      )
      .toArray();
  }

  async createSchedule(input: {
    name: string;
    prompt: string;
    run_at: number;
    interval_sec?: number;
  }): Promise<ScheduleRow> {
    const row = this.sql
      .exec<ScheduleRow>(
        "INSERT INTO schedules (name, prompt, run_at, interval_sec, enabled, last_result) VALUES (?, ?, ?, ?, 1, '') RETURNING id, name, prompt, run_at, interval_sec, enabled, last_run_at, last_result",
        input.name,
        input.prompt,
        input.run_at,
        input.interval_sec || 0,
      )
      .one();
    await this.reconcileAlarm();
    this.logActivity("schedule", `Created alarm "${row.name}" for ${new Date(row.run_at).toISOString()}`);
    return row;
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
    this.logActivity("mcp", `Configured MCP server "${cleanName}" (${u.host})`);
    return { name: cleanName, url: u.href, has_token: Boolean(token), enabled: enabled === 1, created_at: now };
  }

  deleteMcpServer(name: string): boolean {
    const existing = this.sql.exec<{ name: string }>("SELECT name FROM mcp_servers WHERE name = ?", name).toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM mcp_servers WHERE name = ?", name);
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
  // Non-streaming Prompt Runner (for Telegram, Alarms, and Inbound /mcp)
  // -------------------------------------------------------------------------

  async runPrompt(prompt: string, source = "api"): Promise<{ text: string; thinking: string; turns: number }> {
    if (this.turnBusy) throw new Error("Erebus is already processing a turn. Please wait.");
    const cfg = this.loadConfig();
    if (!cfg.api_key) {
      throw new Error("No LLM API key configured yet. Open the Erebus Web UI → Config tab to configure your model.");
    }
    this.turnBusy = true;
    const { session, mcpClients, mcpRouters } = await this.openHydratedSession();
    try {
      const done = await session.runTurn(prompt, {
        maxSteps: 12,
        parallelTools: true,
        transport: (req, onChunk) => fetchSseTransport(req, onChunk, { retries: 2 }),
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
      return { text, thinking, turns: stats.turns };
    } finally {
      await this.closeMcpClients(mcpClients);
      session.destroy();
      this.turnBusy = false;
    }
  }

  // -------------------------------------------------------------------------
  // Inbound /mcp Server (powered by zpi-core.wasm ZpiMcpServer)
  // -------------------------------------------------------------------------

  async handleInboundMcp(request: Request): Promise<Response> {
    const rt = await getWasmRuntime();
    const server = new ZpiMcpServer(rt, {
      name: "erebus",
      version: "0.1.0",
      instructions: "Erebus edge personal agent MCP interface (memories, schedules, and ask).",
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
  // Streaming SSE Chat Endpoint via DO `fetch()` (`/internal/chat`)
  // -------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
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
    let body: { prompt?: string };
    try {
      body = (await request.json()) as { prompt?: string };
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const prompt = String(body.prompt || "").trim();
    if (!prompt) {
      return Response.json({ error: "prompt is required" }, { status: 400 });
    }

    const cfg = this.loadConfig();
    if (!cfg.api_key) {
      return Response.json(
        { error: "No LLM API key configured. Set provider, endpoint, model, and API key in the Config tab." },
        { status: 400 },
      );
    }

    this.turnBusy = true;
    const encoder = new TextEncoder();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();

    const emit = async (event: string, data: unknown) => {
      try {
        await writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      } catch {}
    };

    const runPromise = (async () => {
      const { session, mcpClients, mcpRouters, mcpStatus } = await this.openHydratedSession();
      try {
        await emit("meta", {
          provider: cfg.provider,
          model: cfg.model,
          mcp: mcpStatus,
        });

        const done = await session.runTurn(prompt, {
          maxSteps: 12,
          parallelTools: true,
          transport: (req, onChunk) => fetchSseTransport(req, onChunk, { retries: 2, signal: request.signal }),
          signal: request.signal,
          keepPartialTextOnAbort: true,
          onEvent: (ev) => {
            if (ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "usage") {
              void emit(ev.type, ev);
            }
          },
          onAction: (act) => {
            if (act.action === "tool_calls") {
              for (const c of act.calls) {
                void emit("tool_start", {
                  id: c.id,
                  name: c.name,
                  arguments: c.arguments,
                  is_mcp: mcpRouters.some((r) => r.isMcpTool(c.name)),
                });
              }
            }
          },
          executeTool: async (call) => {
            for (const r of mcpRouters) {
              if (r.isMcpTool(call.name)) return r.executeTool(call);
            }
            return this.executeBuiltinTool(call);
          },
          onToolResult: (call, result, meta) => {
            void emit("tool_end", {
              id: call.id,
              name: call.name,
              output: result.output.slice(0, 2000),
              is_error: Boolean(result.is_error),
              indexed: meta.indexed,
              bytes_saved: meta.bytes_saved,
            });
          },
        });

        this.saveSnapshot(session);
        const stats = done.action === "done" ? done.stats : session.stats();
        this.logActivity("chat", `Web chat turn (${cfg.model})`, done.action === "done" ? done.text.slice(0, 240) : "");
        await emit("done", {
          text: done.action === "done" ? done.text : "",
          thinking: done.action === "done" ? done.thinking : "",
          stats,
        });
      } catch (err) {
        try {
          this.saveSnapshot(session);
        } catch {}
        const msg = err instanceof Error ? err.message : String(err);
        this.logActivity("error", "Web chat turn failed", msg);
        await emit("error", { error: msg });
      } finally {
        await this.closeMcpClients(mcpClients);
        session.destroy();
        this.turnBusy = false;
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
