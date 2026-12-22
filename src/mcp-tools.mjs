// Shared inbound MCP tool definitions and MCP 2025-11-25 annotations
// Used by both the Cloudflare Durable Object `/mcp` endpoint (src/agent-do.ts)
// and the local zero-dependency stdio MCP bridge (scripts/mcp-stdio.mjs).

export const INBOUND_MCP_SERVER_INFO = {
  name: "erebus",
  version: "0.3.0",
  instructions:
    "Erebus edge personal agent MCP interface (durable SQLite memories, Cloudflare Email Routing inbox, autonomous Durable Object schedules, and edge LLM delegation).",
};

/** @type {Array<{name: string, description: string, parameters: Record<string, unknown>}>} */
export const INBOUND_MCP_TOOLS = [
  {
    name: "erebus_memory_search",
    description:
      "Search Erebus's durable long-term SQLite memory vault using hybrid BM25 keyword and semantic cosine similarity matching. Use this to recall saved facts, user preferences, notes, or prior decisions before asking the user or delegating a turn.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search query string to match against memory titles, contents, and tags (omit or pass empty string to list recent memories)",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum number of matching memory entries to return (range 1-50)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "erebus_memory_save",
    description:
      "Store a durable long-term memory entry in Erebus's Durable Object SQLite vault and index it for future hybrid search. Use this to persist important facts, preferences, links, or project notes across sessions.",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short descriptive title summarizing the memory entry",
        },
        content: {
          type: "string",
          description: "Full text body of the memory to persist",
        },
        tags: {
          type: "string",
          description: "Optional comma-separated tags for categorization and filtering (e.g. 'work,infra')",
        },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "erebus_schedule_list",
    description:
      "List all autonomous Durable Object alarm schedules configured on this Erebus shard, including each schedule's ID, name, interval, next run timestamp, and status. Use this before creating or modifying schedules.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "erebus_schedule_create",
    description:
      "Create a new autonomous Cloudflare Durable Object alarm schedule on Erebus. When the alarm fires, Erebus wakes up automatically, runs the prompt (with optional pre-LLM QuickJS hooks), and delivers any alerts to configured push channels.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Short human-readable name identifying the scheduled job",
        },
        prompt: {
          type: "string",
          description: "Instruction prompt executed by Erebus whenever the alarm triggers",
        },
        delay_seconds: {
          type: "integer",
          minimum: 10,
          description: "Seconds to wait before the first trigger (minimum 10 seconds)",
        },
        interval_seconds: {
          type: "integer",
          minimum: 0,
          description:
            "Recurring interval in seconds between subsequent runs (0 or omitted for a one-shot alarm)",
        },
      },
      required: ["name", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "erebus_email_list",
    description:
      "List or search recent emails received by Erebus's Cloudflare Email Routing inbox (stored in Durable Object SQLite with sender, subject, triage summary, and snippet). Use this to inspect verification codes, notifications, or incoming messages.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Optional keyword filter matching sender, subject, summary, or body text (omit to list most recent emails)",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Maximum number of emails to return (range 1-30)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "erebus_ask",
    description:
      "Send a natural-language prompt to Erebus's edge zpi-core.wasm agent session, running a full multi-step tool turn with access to Erebus's memories, web fetch, mounted MCP servers, and push tools, and return the final assistant reply. Prefer direct tools (erebus_memory_search, erebus_email_list, erebus_schedule_list) for simple lookups to save latency and tokens.",
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Natural-language task or question to delegate to Erebus",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

/** @type {Record<string, {title: string, readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean}>} */
export const INBOUND_MCP_ANNOTATIONS = {
  erebus_memory_search: {
    title: "Search Erebus Memories",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  erebus_memory_save: {
    title: "Save Erebus Memory",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  erebus_schedule_list: {
    title: "List Erebus Schedules",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  erebus_schedule_create: {
    title: "Create Erebus Schedule",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  erebus_email_list: {
    title: "List Erebus Inbox Emails",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  erebus_ask: {
    title: "Ask Erebus Agent",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};
