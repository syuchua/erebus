import { ErebusAgent } from "./agent-do.ts";
import { renderBlackwallGate } from "./blackwall.ts";
import { sanitizeAgentSlug } from "./slash-defs.ts";
import { sendTelegramChatAction, sendTelegramMessage } from "./telegram.ts";
import type { AgentConfig, Env } from "./types.ts";

export { ErebusAgent };

const SESSION_COOKIE = "erebus_session";

function constantTimeEql(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(request: Request, name: string): string {
  const header = request.headers.get("cookie") || "";
  if (!header) return "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return "";
}

function isAuthorized(request: Request, env: Env): boolean {
  const expected = env.EREBUS_TOKEN?.trim();
  if (!expected) return true; // Local dev convenience when EREBUS_TOKEN secret is unset.

  // Optional Cloudflare Access Zero Trust passthrough when explicitly opted-in.
  if (env.CF_ACCESS_TRUST_HEADER === "true" && request.headers.get("cf-access-jwt-assertion")) {
    return true;
  }

  const auth = request.headers.get("authorization") || "";
  if (auth && constantTimeEql(auth, `Bearer ${expected}`)) return true;

  const cookieTok = readCookie(request, SESSION_COOKIE);
  if (cookieTok && constantTimeEql(cookieTok, expected)) return true;

  return false;
}

function resolveAgentId(request: Request, env: Env): string {
  const url = new URL(request.url);
  const raw = url.searchParams.get("agent") || request.headers.get("x-erebus-agent") || "";
  const fallback = sanitizeAgentSlug(env.EREBUS_AGENT_ID, "primary");
  return sanitizeAgentSlug(raw, fallback);
}

function getEdgeMeta(request: Request): { colo: string; country: string } {
  const cf = (request as Request & { cf?: { colo?: string; country?: string } }).cf;
  return {
    colo: cf?.colo || "LOCAL",
    country: cf?.country || "",
  };
}

function getAgentStub(env: Env, agentId: string): DurableObjectStub<ErebusAgent> {
  return env.EREBUS_AGENT.getByName(agentId);
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(extraHeaders || {}),
    },
  });
}

function makeSessionCookie(request: Request, value: string, maxAgeSec: number): string {
  const isHttps = new URL(request.url).protocol === "https:";
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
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
  const agentId = sanitizeAgentSlug(env.EREBUS_AGENT_ID, "primary");
  const stub = getAgentStub(env, agentId);

  ctx.waitUntil(
    (async () => {
      try {
        await stub.setAgentIdentity(agentId);
        const st = await stub.getStatus();
        if (!st.config.telegram_chat_id) {
          await stub.updateConfig({ telegram_chat_id: String(chatId) });
        }

        // Unified DO slash command engine shared with Web PWA
        if (text.startsWith("/")) {
          const cmdRes = await stub.executeSlashCommand(text);
          if (cmdRes.handled && cmdRes.kind === "reply") {
            await sendTelegramMessage(botToken, chatId, `[${cmdRes.title}]\n\n${cmdRes.text}`, {
              replyToMessageId: replyTo,
            });
            return;
          }
          if (cmdRes.handled && cmdRes.kind === "expand_prompt") {
            await sendTelegramChatAction(botToken, chatId, "typing");
            const res = await stub.runPrompt(cmdRes.prompt, "telegram");
            await sendTelegramMessage(botToken, chatId, res.text || "(empty reply)", { replyToMessageId: replyTo });
            return;
          }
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
    const edge = getEdgeMeta(request);

    // Health check (minimal non-sensitive telemetry)
    if (pathname === "/health" && request.method === "GET") {
      const t0 = Date.now();
      const agentId = resolveAgentId(request, env);
      const stub = getAgentStub(env, agentId);
      const st = await stub.getStatus();
      return jsonResponse({
        ok: true,
        agent: "erebus",
        agent_id: agentId,
        wasm: st.wasm,
        edge: { ...edge, latency_ms: Math.max(1, Date.now() - t0) },
        auth_required: Boolean(env.EREBUS_TOKEN?.trim()),
      });
    }

    // Auth cookie endpoints for browser / Blackwall Gate & WebSocket sessions
    if (pathname === "/auth/login" && request.method === "POST") {
      const expected = env.EREBUS_TOKEN?.trim();
      const body = (await request.json().catch(() => ({}))) as { token?: string };
      const provided = String(body.token || "").trim();
      if (!expected) {
        return jsonResponse({ ok: true, mode: "local" });
      }
      if (!provided || !constantTimeEql(provided, expected)) {
        return jsonResponse({ error: "[BLACKWALL] SIGNATURE REJECTED" }, 401);
      }
      return jsonResponse(
        { ok: true },
        200,
        { "Set-Cookie": makeSessionCookie(request, provided, 60 * 60 * 24 * 30) },
      );
    }

    if (pathname === "/auth/logout" && request.method === "POST") {
      return jsonResponse({ ok: true }, 200, { "Set-Cookie": makeSessionCookie(request, "", 0) });
    }

    if (pathname === "/telegram/webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env, ctx);
    }

    // Inbound Streamable HTTP MCP endpoint (`/mcp`)
    if (pathname === "/mcp") {
      if (request.method !== "OPTIONS" && !isAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized: Bearer EREBUS_TOKEN required" }, 401);
      }
      const agentId = resolveAgentId(request, env);
      const stub = getAgentStub(env, agentId);
      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = "/internal/mcp";
      const headers = new Headers(request.headers);
      headers.set("x-erebus-agent-id", agentId);
      return stub.fetch(new Request(forwardUrl.toString(), { method: request.method, headers, body: request.body }));
    }

    // Protected Web PWA API (`/api/*`)
    if (pathname.startsWith("/api/")) {
      if (!isAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized: invalid or missing access key" }, 401);
      }
      const agentId = resolveAgentId(request, env);
      const stub = getAgentStub(env, agentId);

      // Hibernatable WebSocket endpoint (`/api/ws`)
      if (pathname === "/api/ws" && request.method === "GET") {
        const forwardUrl = new URL(request.url);
        forwardUrl.pathname = "/internal/ws";
        const headers = new Headers(request.headers);
        headers.set("x-erebus-agent-id", agentId);
        return stub.fetch(new Request(forwardUrl.toString(), { method: "GET", headers }));
      }

      try {
        await stub.setAgentIdentity(agentId);

        if (pathname === "/api/status" && request.method === "GET") {
          const t0 = Date.now();
          const st = await stub.getStatus();
          return jsonResponse({
            ...st,
            edge: { ...edge, latency_ms: Math.max(1, Date.now() - t0) },
            auth_required: Boolean(env.EREBUS_TOKEN?.trim()),
          });
        }
        if (pathname === "/api/config" && request.method === "POST") {
          const patch = (await request.json()) as Partial<AgentConfig>;
          return jsonResponse(await stub.updateConfig(patch));
        }
        if (pathname === "/api/soul" && request.method === "GET") {
          const [presets, revisions, status] = await Promise.all([
            stub.listSoulPresets(),
            stub.listSoulRevisions(20),
            stub.getStatus(),
          ]);
          return jsonResponse({
            presets,
            revisions,
            current_preset: status.config.soul_preset,
            current_prompt: status.config.system_prompt,
          });
        }
        if (pathname === "/api/soul/rollback" && request.method === "POST") {
          const body = (await request.json()) as { id?: number };
          if (!body.id) return jsonResponse({ error: "id is required" }, 400);
          return jsonResponse(await stub.rollbackSoulRevision(Number(body.id)));
        }
        if (pathname === "/api/commands" && request.method === "GET") {
          const [commands, custom] = await Promise.all([stub.listSlashCommands(), stub.listCustomCommands()]);
          return jsonResponse({ commands, custom });
        }
        if (pathname === "/api/commands" && request.method === "POST") {
          const body = (await request.json()) as { name?: string; description?: string; template?: string };
          if (!body.name?.trim() || !body.template?.trim()) {
            return jsonResponse({ error: "name and template are required" }, 400);
          }
          return jsonResponse(
            await stub.upsertCustomCommand({ name: body.name, description: body.description, template: body.template }),
          );
        }
        if (pathname.startsWith("/api/commands/") && request.method === "DELETE") {
          const name = decodeURIComponent(pathname.slice("/api/commands/".length));
          return jsonResponse({ ok: await stub.deleteCustomCommand(name) });
        }
        if (pathname === "/api/command" && request.method === "POST") {
          const body = (await request.json()) as { input?: string };
          const input = String(body.input || "").trim();
          if (!input) return jsonResponse({ error: "input is required" }, 400);
          return jsonResponse(await stub.executeSlashCommand(input));
        }
        if (pathname === "/api/messages" && request.method === "GET") {
          const limit = Number(url.searchParams.get("limit")) || 80;
          return jsonResponse(await stub.getMessages(limit));
        }
        if (pathname === "/api/chat" && request.method === "POST") {
          const forwardUrl = new URL(request.url);
          forwardUrl.pathname = "/internal/chat";
          const headers = new Headers(request.headers);
          headers.set("x-erebus-agent-id", agentId);
          return stub.fetch(new Request(forwardUrl.toString(), { method: "POST", headers, body: request.body }));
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
        if (pathname.startsWith("/api/schedules/") && pathname.endsWith("/run") && request.method === "POST") {
          const idStr = pathname.slice("/api/schedules/".length, -"/run".length);
          const id = Number(idStr);
          if (!Number.isInteger(id) || id < 1) return jsonResponse({ error: "Invalid schedule id" }, 400);
          return jsonResponse(await stub.runScheduleNow(id));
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

    // Blackwall Gate for HTML app routes (`/` and `/admin`)
    const isAppRoute = pathname === "/" || pathname === "/admin" || pathname.startsWith("/admin/");
    if (isAppRoute) {
      const previewGate = url.searchParams.get("blackwall") === "1";
      if (previewGate || !isAuthorized(request, env)) {
        return renderBlackwallGate({ colo: edge.colo, preview: previewGate && isAuthorized(request, env) });
      }
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};
