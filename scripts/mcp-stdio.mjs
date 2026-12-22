#!/usr/bin/env node
// Zero-dependency stdio MCP bridge for Erebus (MCP 2025-11-25).
//
// - Responds to `initialize`, `ping`, `tools/list`, `resources/list`, and `prompts/list`
//   directly using Erebus's canonical inbound MCP tool definitions (src/mcp-tools.mjs).
// - When EREBUS_URL and EREBUS_TOKEN are set, forwards `tools/call` to
//   `${EREBUS_URL}/mcp` over Streamable HTTP with Bearer authentication.

import readline from "node:readline";
import {
  INBOUND_MCP_ANNOTATIONS,
  INBOUND_MCP_SERVER_INFO,
  INBOUND_MCP_TOOLS,
} from "../src/mcp-tools.mjs";

const PROTOCOL_VERSION = "2025-11-25";

function buildMcpTools() {
  return INBOUND_MCP_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters,
    ...(INBOUND_MCP_ANNOTATIONS[t.name]
      ? { annotations: INBOUND_MCP_ANNOTATIONS[t.name] }
      : {}),
  }));
}

function getRemoteConfig(env = process.env) {
  const rawUrl = (env.EREBUS_URL || "").trim().replace(/\/+$/, "");
  const token = (env.EREBUS_TOKEN || "").trim();
  const agent = (env.EREBUS_AGENT || "").trim();
  if (!rawUrl || !token) return null;
  const base = rawUrl.endsWith("/mcp") ? rawUrl : `${rawUrl}/mcp`;
  const url = agent ? `${base}?agent=${encodeURIComponent(agent)}` : base;
  return { url, token };
}

function parseSseJson(text) {
  const lines = text.split(/\r?\n/);
  let lastJson = null;
  let dataBuf = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataBuf.push(line.slice(5).trimStart());
    } else if (line.trim() === "" && dataBuf.length > 0) {
      const payload = dataBuf.join("\n").trim();
      dataBuf = [];
      if (payload && payload !== "[DONE]") {
        try {
          lastJson = JSON.parse(payload);
        } catch {
          // ignore non-JSON SSE events
        }
      }
    }
  }
  if (dataBuf.length > 0) {
    const payload = dataBuf.join("\n").trim();
    if (payload && payload !== "[DONE]") {
      try {
        lastJson = JSON.parse(payload);
      } catch {
        // ignore
      }
    }
  }
  return lastJson;
}

async function forwardToolCall(id, params, env = process.env) {
  const remote = getRemoteConfig(env);
  if (!remote) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: "Erebus remote endpoint is not configured. Set EREBUS_URL (e.g. https://erebus.yourdomain.com) and EREBUS_TOKEN to call live Erebus tools.",
          },
        ],
      },
    };
  }

  const res = await fetch(remote.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${remote.token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: `Erebus remote /mcp returned HTTP ${res.status}: ${text.slice(0, 500)}`,
          },
        ],
      },
    };
  }

  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const parsed = ct.includes("text/event-stream")
    ? parseSseJson(text)
    : JSON.parse(text);
  if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
    return { ...parsed, id };
  }
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text: "Invalid JSON-RPC response from Erebus remote /mcp." }],
    },
  };
}

export async function handleJsonRpcLine(line, env = process.env) {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    };
  }

  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  const id = msg.id;
  const method = msg.method;

  if (typeof method !== "string") {
    if (!hasId) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request: missing method" },
    };
  }

  if (method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: INBOUND_MCP_SERVER_INFO.name,
          version: INBOUND_MCP_SERVER_INFO.version,
        },
        instructions: INBOUND_MCP_SERVER_INFO.instructions,
      },
    };
  }

  if (method === "ping") {
    return hasId ? { jsonrpc: "2.0", id, result: {} } : null;
  }

  if (method === "tools/list") {
    return hasId ? { jsonrpc: "2.0", id, result: { tools: buildMcpTools() } } : null;
  }

  if (method === "resources/list") {
    return hasId ? { jsonrpc: "2.0", id, result: { resources: [] } } : null;
  }

  if (method === "prompts/list") {
    return hasId ? { jsonrpc: "2.0", id, result: { prompts: [] } } : null;
  }

  if (method === "tools/call") {
    if (!hasId) return null;
    if (!msg.params || typeof msg.params !== "object") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params" },
      };
    }
    try {
      return await forwardToolCall(id, msg.params, env);
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Erebus MCP request failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        },
      };
    }
  }

  if (!hasId) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

const isDirectRun =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isDirectRun) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const reply = await handleJsonRpcLine(line);
    if (reply) {
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  });
}
