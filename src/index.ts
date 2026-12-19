import { ErebusAgent } from "./agent-do.ts";
import { sendTelegramChatAction, sendTelegramMessage } from "./telegram.ts";
import type { AgentConfig, Env } from "./types.ts";

export { ErebusAgent };

function constantTimeEql(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthorized(request: Request, env: Env): boolean {
  const expected = env.EREBUS_TOKEN?.trim();
  if (!expected) return true; // Local dev convenience when EREBUS_TOKEN secret is unset.
  const auth = request.headers.get("authorization") || "";
  return constantTimeEql(auth, `Bearer ${expected}`);
}

function getAgentStub(env: Env): DurableObjectStub<ErebusAgent> {
  const id = (env.EREBUS_AGENT_ID || "primary").trim() || "primary";
  return env.EREBUS_AGENT.getByName(id);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handleTelegramWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return jsonResponse({ error: "TELEGRAM_BOT_TOKEN is not configured" }, 503);
  }
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET?.trim();
  if (expectedSecret) {
    const got = request.headers.get("x-telegram-bot-api-secret-token") || "";
    if (!constantTimeEql(got, expectedSecret)) {
      return jsonResponse({ error: "Invalid webhook secret" }, 401);
    }
  }

  let update: {
    message?: {
      message_id?: number;
      chat?: { id?: number };
      text?: string;
    };
  };
  try {
    update = (await request.json()) as typeof update;
  } catch {
    return jsonResponse({ ok: true });
  }

  const msg = update?.message;
  const chatId = msg?.chat?.id;
  const text = (msg?.text || "").trim();
  if (!chatId || !text) return jsonResponse({ ok: true });

  const allowedChat = env.TELEGRAM_ALLOWED_CHAT_ID?.trim();
  if (allowedChat && String(chatId) !== allowedChat) {
    return jsonResponse({ ok: true, ignored: true });
  }

  const botToken = env.TELEGRAM_BOT_TOKEN;
  const replyTo = msg?.message_id;
  const stub = getAgentStub(env);

  ctx.waitUntil(
    (async () => {
      try {
        // Remember this chat ID for autonomous alarm notifications if not yet saved.
        const st = await stub.getStatus();
        if (!st.config.telegram_chat_id) {
          await stub.updateConfig({ telegram_chat_id: String(chatId) });
        }

        if (text === "/start" || text === "/help") {
          await sendTelegramMessage(
            botToken,
            chatId,
            "EREBUS online (zpi-core.wasm on Cloudflare Durable Objects).\n\nCommands:\n/status — kernel & telemetry\n/memory — list long-term memories\n/schedules — list autonomous alarms\n/rewind — undo last turn\n/compact — compact conversation context\n/reset — start a fresh thread (keeps memories)",
            { replyToMessageId: replyTo },
          );
          return;
        }
        if (text === "/status") {
          await sendTelegramMessage(
            botToken,
            chatId,
            `EREBUS · zpi-core.wasm ${st.wasm.version}\nModel: ${st.config.provider} / ${st.config.model}\nMemories: ${st.counts.memories} · Alarms: ${st.counts.active_schedules} · MCPs: ${st.counts.enabled_mcp_servers}`,
            { replyToMessageId: replyTo },
          );
          return;
        }
        if (text === "/memory") {
          const mems = await stub.listMemories(15);
          const out =
            mems.length === 0
              ? "No long-term memories saved yet."
              : mems.map((m) => `#${m.id} ${m.title}: ${m.content}`).join("\n\n");
          await sendTelegramMessage(botToken, chatId, out, { replyToMessageId: replyTo });
          return;
        }
        if (text === "/schedules") {
          const scheds = await stub.listSchedules();
          const out =
            scheds.length === 0
              ? "No active schedules."
              : scheds
                  .map(
                    (s) =>
                      `#${s.id} [${s.enabled ? "ACTIVE" : "DONE"}] ${s.name} · ${new Date(s.run_at).toISOString()}`,
                  )
                  .join("\n");
          await sendTelegramMessage(botToken, chatId, out, { replyToMessageId: replyTo });
          return;
        }
        if (text === "/reset") {
          await stub.resetSession();
          await sendTelegramMessage(botToken, chatId, "Session cleared. Long-term memories remain intact.", {
            replyToMessageId: replyTo,
          });
          return;
        }
        if (text === "/rewind") {
          const rw = await stub.rewind(1);
          await sendTelegramMessage(botToken, chatId, `Rewound ${rw.removed_turns} turn(s).`, {
            replyToMessageId: replyTo,
          });
          return;
        }
        if (text === "/compact") {
          await sendTelegramChatAction(botToken, chatId, "typing");
          const c = await stub.compactSession();
          await sendTelegramMessage(
            botToken,
            chatId,
            c.compacted
              ? `Compacted context (${c.before_messages} → ${c.after_messages} messages).`
              : "Context did not need compaction.",
            { replyToMessageId: replyTo },
          );
          return;
        }

        await sendTelegramChatAction(botToken, chatId, "typing");
        const res = await stub.runPrompt(text, "telegram");
        await sendTelegramMessage(botToken, chatId, res.text || "(empty reply)", { replyToMessageId: replyTo });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await sendTelegramMessage(botToken, chatId, `Erebus error: ${errMsg}`, { replyToMessageId: replyTo });
      }
    })(),
  );

  return jsonResponse({ ok: true });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/health" && request.method === "GET") {
      const stub = getAgentStub(env);
      const st = await stub.getStatus();
      return jsonResponse({
        ok: true,
        agent: "erebus",
        wasm: st.wasm,
        auth_required: Boolean(env.EREBUS_TOKEN?.trim()),
      });
    }

    if (pathname === "/telegram/webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env, ctx);
    }

    // Inbound Streamable HTTP MCP endpoint (`/mcp`) — CORS preflight handled by ZpiMcpServer.
    if (pathname === "/mcp") {
      if (request.method !== "OPTIONS" && !isAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized: Bearer EREBUS_TOKEN required" }, 401);
      }
      const stub = getAgentStub(env);
      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = "/internal/mcp";
      return stub.fetch(new Request(forwardUrl.toString(), request));
    }

    // Protected Web PWA API (`/api/*`)
    if (pathname.startsWith("/api/")) {
      if (!isAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized: invalid or missing Bearer token" }, 401);
      }
      const stub = getAgentStub(env);
      try {
        if (pathname === "/api/status" && request.method === "GET") {
          const st = await stub.getStatus();
          return jsonResponse({ ...st, auth_required: Boolean(env.EREBUS_TOKEN?.trim()) });
        }
        if (pathname === "/api/config" && request.method === "POST") {
          const patch = (await request.json()) as Partial<AgentConfig>;
          return jsonResponse(await stub.updateConfig(patch));
        }
        if (pathname === "/api/messages" && request.method === "GET") {
          const limit = Number(url.searchParams.get("limit")) || 80;
          return jsonResponse(await stub.getMessages(limit));
        }
        if (pathname === "/api/chat" && request.method === "POST") {
          const forwardUrl = new URL(request.url);
          forwardUrl.pathname = "/internal/chat";
          return stub.fetch(new Request(forwardUrl.toString(), request));
        }
        if (pathname === "/api/rewind" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { turns?: number };
          return jsonResponse(await stub.rewind(body.turns || 1));
        }
        if (pathname === "/api/reset" && request.method === "POST") {
          return jsonResponse(await stub.resetSession());
        }
        if (pathname === "/api/compact" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { instructions?: string };
          return jsonResponse(await stub.compactSession(body.instructions || ""));
        }

        // Memories
        if (pathname === "/api/memories" && request.method === "GET") {
          const q = url.searchParams.get("q") || "";
          return jsonResponse({ memories: q ? await stub.searchMemories(q) : await stub.listMemories() });
        }
        if (pathname === "/api/memories" && request.method === "POST") {
          const body = (await request.json()) as { title?: string; content?: string; tags?: string };
          if (!body.title?.trim() || !body.content?.trim()) {
            return jsonResponse({ error: "title and content are required" }, 400);
          }
          return jsonResponse(await stub.saveMemory(body.title.trim(), body.content.trim(), (body.tags || "").trim()));
        }
        if (pathname.startsWith("/api/memories/") && request.method === "DELETE") {
          const id = Number(pathname.slice("/api/memories/".length));
          return jsonResponse({ ok: await stub.deleteMemory(id) });
        }

        // Schedules (DO Alarms)
        if (pathname === "/api/schedules" && request.method === "GET") {
          return jsonResponse({ schedules: await stub.listSchedules() });
        }
        if (pathname === "/api/schedules" && request.method === "POST") {
          const body = (await request.json()) as {
            name?: string;
            prompt?: string;
            delay_seconds?: number;
            run_at?: number;
            interval_sec?: number;
          };
          if (!body.name?.trim() || !body.prompt?.trim()) {
            return jsonResponse({ error: "name and prompt are required" }, 400);
          }
          const runAt = body.run_at || Date.now() + Math.max(Number(body.delay_seconds) || 60, 10) * 1000;
          const row = await stub.createSchedule({
            name: body.name.trim(),
            prompt: body.prompt.trim(),
            run_at: runAt,
            interval_sec: Math.max(0, Math.floor(Number(body.interval_sec) || 0)),
          });
          return jsonResponse(row);
        }
        if (pathname.startsWith("/api/schedules/") && request.method === "DELETE") {
          const id = Number(pathname.slice("/api/schedules/".length));
          return jsonResponse({ ok: await stub.deleteSchedule(id) });
        }

        // Outbound MCP Servers
        if (pathname === "/api/mcp-servers" && request.method === "GET") {
          return jsonResponse({ servers: await stub.listMcpServers() });
        }
        if (pathname === "/api/mcp-servers" && request.method === "POST") {
          const body = (await request.json()) as { name?: string; url?: string; token?: string; enabled?: boolean };
          if (!body.name?.trim() || !body.url?.trim()) {
            return jsonResponse({ error: "name and url are required" }, 400);
          }
          return jsonResponse(await stub.upsertMcpServer({ name: body.name, url: body.url, token: body.token, enabled: body.enabled }));
        }
        if (pathname === "/api/mcp-servers/probe" && request.method === "POST") {
          const body = (await request.json()) as { name?: string };
          if (!body.name?.trim()) return jsonResponse({ error: "name is required" }, 400);
          return jsonResponse(await stub.probeMcpServer(body.name.trim()));
        }
        if (pathname.startsWith("/api/mcp-servers/") && request.method === "DELETE") {
          const name = decodeURIComponent(pathname.slice("/api/mcp-servers/".length));
          return jsonResponse({ ok: await stub.deleteMcpServer(name) });
        }

        // Activity log
        if (pathname === "/api/activity" && request.method === "GET") {
          return jsonResponse({ activity: await stub.listActivity(50) });
        }

        return jsonResponse({ error: "API route not found" }, 404);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, 400);
      }
    }

    return new Response("Not found", { status: 404 });
  },
};
