import type { SlashCommandInfo } from "./types.ts";

export const BUILTIN_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: "help", usage: "/help", description: "List all built-in and custom slash commands", category: "session" },
  { name: "status", usage: "/status", description: "Show kernel, DO instance, model, and telemetry", category: "session" },
  { name: "cost", usage: "/cost", description: "Show token usage, cache hit ratio, and BM25 savings", category: "session" },
  { name: "soul", usage: "/soul [blackwall|minimal|watchdog]", description: "Inspect or switch the active Soul persona", category: "persona" },
  { name: "model", usage: "/model [model-id]", description: "Inspect or switch the active LLM model", category: "session" },
  { name: "thinking", usage: "/thinking [off|minimal|low|medium|high|xhigh|max]", description: "Set reasoning/thinking effort level", category: "session" },
  { name: "remember", usage: "/remember <title> :: <content>", description: "Save a durable memory directly into SQLite", category: "memory" },
  { name: "memory", usage: "/memory [query]", description: "List or search long-term SQLite memories", category: "memory" },
  { name: "forget", usage: "/forget <id>", description: "Delete a long-term memory by ID", category: "memory" },
  { name: "search", usage: "/search <query>", description: "Search zpi-core.wasm BM25 off-context index", category: "memory" },
  { name: "inbox", usage: "/inbox [query]", description: "List or search emails received by Email Routing Worker", category: "memory" },
  { name: "notify", usage: "/notify <message>", description: "Push a notification to Telegram, Bark, Feishu, and Webhook", category: "rig" },
  { name: "alarm", usage: "/alarm <delay_sec> <prompt>", description: "Schedule a one-shot Durable Object alarm", category: "alarms" },
  { name: "alarms", usage: "/alarms", description: "List configured autonomous DO alarms", category: "alarms" },
  { name: "run", usage: "/run <alarm_id>", description: "Manually trigger an existing alarm right now", category: "alarms" },
  { name: "mcp", usage: "/mcp [probe <name>]", description: "List or live-probe mounted MCP rigs", category: "rig" },
  { name: "rewind", usage: "/rewind [n]", description: "Undo the last N conversation turns", category: "session" },
  { name: "stop", usage: "/stop", description: "Cancel active or queued Telegram background turns", category: "session" },
  { name: "compact", usage: "/compact [instructions]", description: "Compact conversation context via LLM summary", category: "session" },
  { name: "reset", usage: "/reset", description: "Clear active thread (keeps SQLite memories & alarms)", category: "session" },
  { name: "agent", usage: "/agent <name>", description: "Switch active Durable Object persona instance", category: "persona" },
  { name: "admin", usage: "/admin", description: "Open the /admin control plane", category: "session" },
];

export function parseSlashInput(raw: string): { name: string; args: string } | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] || "").trim(),
  };
}

export function sanitizeAgentSlug(raw: string | null | undefined, fallback = "primary"): string {
  const s = (raw || "").trim().toLowerCase();
  if (!s) return fallback;
  if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(s)) return s;
  return fallback;
}
