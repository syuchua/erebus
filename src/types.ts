import type { ErebusAgent } from "./agent-do.ts";

export interface Env {
  EREBUS_AGENT: DurableObjectNamespace<ErebusAgent>;
  /** Optional static Bearer token protecting PWA API & /mcp in production. */
  EREBUS_TOKEN?: string;
  /** Default agent DO instance name (single-owner deployment defaults to "primary"). */
  EREBUS_AGENT_ID?: string;
  /** Optional default LLM settings seeded on first boot (can be overridden in DO SQLite). */
  LLM_PROVIDER?: "openai" | "openai-responses" | "anthropic" | "gemini";
  LLM_ENDPOINT?: string;
  LLM_MODEL?: string;
  LLM_API_KEY?: string;
  /** Optional Telegram Bot integration. */
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_ALLOWED_CHAT_ID?: string;
}

export interface AgentConfig {
  provider: "openai" | "openai-responses" | "anthropic" | "gemini";
  endpoint: string;
  model: string;
  api_key: string;
  system_prompt: string;
  thinking_level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  context_mode: "off" | "auto" | "on";
  telegram_chat_id: string;
}

export interface PublicAgentConfig extends Omit<AgentConfig, "api_key"> {
  has_api_key: boolean;
  api_key_hint: string;
}

export type MemoryRow = {
  id: number;
  title: string;
  content: string;
  tags: string;
  created_at: number;
  updated_at: number;
};

export type ScheduleRow = {
  id: number;
  name: string;
  prompt: string;
  run_at: number;
  interval_sec: number;
  enabled: number;
  last_run_at: number | null;
  last_result: string;
};

export type McpServerRow = {
  name: string;
  url: string;
  token: string;
  enabled: number;
  created_at: number;
};

export type PublicMcpServer = {
  name: string;
  url: string;
  has_token: boolean;
  enabled: boolean;
  created_at: number;
};

export type ActivityRow = {
  id: number;
  ts: number;
  kind: string;
  summary: string;
  detail: string;
};

export type SessionStatsSummary = {
  turns: number;
  compactions: number;
  messages: number;
  estimated_context_tokens: number;
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    cache_hit_ratio: number;
  };
  context_mode: {
    mode: string;
    indexed_count: number;
    active_entries: number;
    bytes_saved_total: number;
    tokens_saved_estimate: number;
  };
};

export type AgentStatus = {
  agent: string;
  wasm: { version: string; target: string };
  busy: boolean;
  config: PublicAgentConfig;
  counts: {
    memories: number;
    active_schedules: number;
    enabled_mcp_servers: number;
  };
  next_alarm_at: number | null;
  stats: SessionStatsSummary | null;
};
