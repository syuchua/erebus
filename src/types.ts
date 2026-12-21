import type { ErebusAgent } from "./agent-do.ts";

export interface Env {
  EREBUS_AGENT: DurableObjectNamespace<ErebusAgent>;
  ASSETS?: Fetcher;
  /** Optional static Bearer token protecting PWA, /admin, /api/*, /api/ws, and /mcp in production. */
  EREBUS_TOKEN?: string;
  /** Optional: set to "true" when behind Cloudflare Access Zero Trust to trust Cf-Access-Jwt-Assertion. */
  CF_ACCESS_TRUST_HEADER?: string;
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
  /** Optional R2 backing store for edge_sh output. */
  EREBUS_R2?: R2Bucket;
  /** Optional Cloudflare Browser Run binding. */
  BROWSER?: BrowserRun;
  /** Optional Cloudflare Workers AI binding (Whisper STT & BGE-M3 semantic embeddings). */
  AI?: Ai;
  /** Page-level CDP WebSocket endpoint. Keep this as a Worker secret. */
  CDP_WS_URL?: string;
  /** Optional default Cloudflare AI Gateway base URL & auth token. */
  AI_GATEWAY_URL?: string;
  AI_GATEWAY_TOKEN?: string;
  /** Optional Email Routing allowlist (comma-separated emails or @domains) & forward address. */
  EMAIL_ALLOWED_SENDERS?: string;
  EMAIL_FORWARD_TO?: string;
  /** Optional Cloudflare Realtime TURN credentials (1,000 GB/mo free egress). */
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
}

export type SoulPresetId = "blackwall" | "minimal" | "watchdog" | "custom";

export type AgentRunState = "IDLE" | "WAKING_DO" | "THINKING" | "TOOL_CALL";

export interface AgentConfig {
  provider: "openai" | "openai-responses" | "anthropic" | "gemini";
  endpoint: string;
  model: string;
  api_key: string;
  soul_preset: SoulPresetId;
  system_prompt: string;
  thinking_level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  context_mode: "off" | "auto" | "on";
  max_tokens: number;
  max_steps: number;
  telegram_chat_id: string;
  edge_shell_enabled?: boolean;
  browser_enabled?: boolean;
  browser_eval_enabled?: boolean;
  browser_provider?: "cf-browser-run" | "custom-cdp";
  browser_cdp_ws_url?: string;
  ai_gateway_url?: string;
  ai_gateway_token?: string;
  bark_url?: string;
  feishu_webhook_url?: string;
  notify_webhook_url?: string;
  email_auto_triage?: boolean;
  semantic_memory_enabled?: boolean;
  cf_turn_key_id?: string;
  cf_turn_api_token?: string;
}

export interface PublicAgentConfig
  extends Omit<
    AgentConfig,
    | "api_key"
    | "browser_cdp_ws_url"
    | "ai_gateway_token"
    | "bark_url"
    | "feishu_webhook_url"
    | "notify_webhook_url"
    | "cf_turn_api_token"
  > {
  has_api_key: boolean;
  api_key_hint: string;
  has_browser_cdp_ws_url: boolean;
  has_ai_gateway_token: boolean;
  has_bark_url: boolean;
  bark_url_hint: string;
  has_feishu_webhook: boolean;
  has_notify_webhook: boolean;
  has_cf_turn: boolean;
}

export type SoulPresetInfo = {
  id: Exclude<SoulPresetId, "custom">;
  label: string;
  tagline: string;
  prompt: string;
};

export type SoulRevisionRow = {
  id: number;
  preset: string;
  prompt: string;
  note: string;
  created_at: number;
};

export type CustomCommandRow = {
  name: string;
  description: string;
  template: string;
  created_at: number;
};

export type SlashCommandInfo = {
  name: string;
  usage: string;
  description: string;
  category: "session" | "memory" | "alarms" | "rig" | "persona" | "custom";
};

export type SlashCommandAction = {
  type: "switch_agent" | "navigate" | "refresh_messages" | "refresh_status";
  value?: string;
};

export type SlashCommandResult =
  | {
      handled: true;
      kind: "reply";
      title: string;
      text: string;
      action?: SlashCommandAction;
    }
  | {
      handled: true;
      kind: "expand_prompt";
      command: string;
      prompt: string;
    }
  | {
      handled: false;
    };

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
  hook_code?: string;
  hook_state?: string;
  last_hook_status?: string;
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
  agent_id: string;
  wasm: { version: string; target: string };
  busy: boolean;
  state: AgentRunState;
  ws_clients: number;
  config: PublicAgentConfig;
  counts: {
    memories: number;
    indexed_memories?: number;
    emails?: number;
    webhooks?: number;
    active_schedules: number;
    enabled_mcp_servers: number;
    custom_commands: number;
    soul_revisions: number;
  };
  capabilities?: {
    workers_ai: boolean;
    browser_run: boolean;
    r2: boolean;
    email_worker: boolean;
    ai_gateway: boolean;
    quickjs_hooks: boolean;
    webrtc_turn: boolean;
    channels: string[];
  };
  next_alarm_at: number | null;
  stats: SessionStatsSummary | null;
};

export type EmailRow = {
  id: number;
  message_id: string;
  sender: string;
  recipient: string;
  subject: string;
  text_body: string;
  attachments_json: string;
  received_at: number;
  status: string;
  ai_summary: string;
};

export type PublicWebhook = {
  id: string;
  name: string;
  prompt_template: string;
  enabled: boolean;
  last_triggered_at: number | null;
  trigger_count: number;
  created_at: number;
};

export type OAuthClientPublic = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  has_secret: boolean;
  token_endpoint_auth_method: string;
  created_at: number;
};

export type OAuthTokenPublic = {
  token_id: string;
  client_id: string;
  client_name: string;
  scope: string;
  agent_id: string;
  access_expires_at: number;
  refresh_expires_at: number;
  created_at: number;
  last_used_at: number | null;
};
