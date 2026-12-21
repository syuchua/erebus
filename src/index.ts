import { ErebusAgent } from "./agent-do.ts";
import { renderBlackwallGate } from "./blackwall.ts";
import {
  parseBasicAuth,
  renderOAuthAuthorizePage,
  renderOAuthErrorPage,
} from "./oauth.ts";
import { sanitizeAgentSlug } from "./slash-defs.ts";
import { downloadTelegramFile, sendTelegramChatAction, sendTelegramMessage } from "./telegram.ts";
import { matchesEmailAllowlist, parseRawEmail, resolveEmailShard } from "./email-parser.ts";
import { MAX_WHISPER_AUDIO_BYTES, transcribeAudioWithWhisper } from "./workers-ai.ts";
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

function getPrimaryStub(env: Env): DurableObjectStub<ErebusAgent> {
  const id = sanitizeAgentSlug(env.EREBUS_AGENT_ID, "primary");
  return env.EREBUS_AGENT.getByName(id);
}

const OAUTH_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

function oauthCorsPreflight(): Response {
  return new Response(null, { status: 204, headers: OAUTH_CORS_HEADERS });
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
      caption?: string;
      voice?: { file_id?: string; duration?: number; file_size?: number };
      audio?: { file_id?: string; duration?: number; file_size?: number };
    };
  };
  try {
    update = (await request.json()) as typeof update;
  } catch {
    return jsonResponse({ ok: true });
  }

  const msg = update?.message;
  const chatId = msg?.chat?.id;
  const rawText = (msg?.text || msg?.caption || "").trim();
  const voiceFileId = msg?.voice?.file_id || msg?.audio?.file_id || "";
  if (!chatId || (!rawText && !voiceFileId)) return jsonResponse({ ok: true });

  const allowedChat = env.TELEGRAM_ALLOWED_CHAT_ID?.trim();
  if (allowedChat && String(chatId) !== allowedChat) {
    return jsonResponse({ ok: true, ignored: true });
  }

  const botToken = env.TELEGRAM_BOT_TOKEN;
  const replyTo = msg?.message_id;
  const agentId = sanitizeAgentSlug(env.EREBUS_AGENT_ID, "primary");
  const stub = getAgentStub(env, agentId);

  const dispatchText = async (text: string, source: "telegram" | "telegram_voice") => {
    await stub.setAgentIdentity(agentId);
    const st = await stub.getStatus();
    if (!st.config.telegram_chat_id) {
      await stub.updateConfig({ telegram_chat_id: String(chatId) });
    }

    // Normalize `/cmd@BotName args` -> `/cmd args` for Telegram group/bot menus.
    const normalized = text.replace(/^\/([a-zA-Z0-9_-]+)@[a-zA-Z0-9_]+(\s|$)/, "/$1$2");

    // Unified DO slash command engine shared with Web PWA (instant commands reply directly).
    if (normalized.startsWith("/")) {
      const cmdRes = await stub.executeSlashCommand(normalized);
      if (cmdRes.handled && cmdRes.kind === "reply") {
        await sendTelegramMessage(botToken, chatId, `[${cmdRes.title}]\n\n${cmdRes.text}`, {
          replyToMessageId: replyTo,
        });
        return;
      }
      if (cmdRes.handled && cmdRes.kind === "expand_prompt") {
        await stub.enqueueTelegramTurn({
          chat_id: String(chatId),
          prompt: cmdRes.prompt,
          reply_to_message_id: replyTo,
          source,
        });
        return;
      }
    }

    // Hand off multi-step LLM execution to Durable Object `runtime_jobs` + `alarm()`
    // so multi-minute thinking/tool runs never get killed by stateless Worker waitUntil limits.
    await stub.enqueueTelegramTurn({
      chat_id: String(chatId),
      prompt: normalized,
      reply_to_message_id: replyTo,
      source,
    });
  };

  if (rawText) {
    try {
      await dispatchText(rawText, "telegram");
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await sendTelegramMessage(botToken, chatId, `❌ Erebus error: ${errMsg}`, { replyToMessageId: replyTo });
    }
    return jsonResponse({ ok: true });
  }

  // Voice/audio transcription (~1-4s via Workers AI Whisper) runs asynchronously, then enqueues durable DO turn.
  ctx.waitUntil(
    (async () => {
      try {
        if (!env.AI) {
          await sendTelegramMessage(
            botToken,
            chatId,
            "Voice transcription requires the Cloudflare Workers AI (`AI`) binding.",
            { replyToMessageId: replyTo },
          );
          return;
        }
        await sendTelegramChatAction(botToken, chatId, "typing");
        const { bytes } = await downloadTelegramFile(botToken, voiceFileId, MAX_WHISPER_AUDIO_BYTES);
        const tr = await transcribeAudioWithWhisper(env.AI, bytes);
        if (!tr.text) {
          await sendTelegramMessage(botToken, chatId, "(Could not transcribe voice note — no speech detected)", {
            replyToMessageId: replyTo,
          });
          return;
        }
        await sendTelegramMessage(
          botToken,
          chatId,
          `🎙️ [${tr.language || "whisper"}] ${tr.text}`,
          { replyToMessageId: replyTo },
        );
        await dispatchText(tr.text, "telegram_voice");
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await sendTelegramMessage(botToken, chatId, `❌ Erebus error: ${errMsg}`, { replyToMessageId: replyTo });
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

    // Inbound Event Webhooks (`/hooks/:id`) — supports GitHub HMAC-SHA256 & Bearer/Header secret
    if (pathname.startsWith("/hooks/") && request.method === "POST") {
      const hookId = decodeURIComponent(pathname.slice("/hooks/".length)).trim();
      if (!hookId) return jsonResponse({ error: "Hook ID required" }, 400);
      const rawBody = await request.text();
      if (rawBody.length > 256 * 1024) {
        return jsonResponse({ error: "Webhook payload too large (256 KiB max)" }, 413);
      }
      const githubSig = request.headers.get("x-hub-signature-256") || "";
      const auth = request.headers.get("authorization") || "";
      const bearerSecret = auth.startsWith("Bearer ")
        ? auth.slice(7).trim()
        : (request.headers.get("x-erebus-hook-secret") || "").trim();
      const eventName =
        request.headers.get("x-github-event") ||
        request.headers.get("x-erebus-event") ||
        url.searchParams.get("event") ||
        "webhook";

      const agentId = resolveAgentId(request, env);
      const stub = getAgentStub(env, agentId);
      await stub.setAgentIdentity(agentId);
      const verified = await stub.verifyInboundWebhook(hookId, rawBody, githubSig, bearerSecret);
      if (!verified.ok) {
        return jsonResponse({ error: verified.error || "Unauthorized webhook" }, 401);
      }
      ctx.waitUntil(stub.processInboundWebhook(hookId, eventName, rawBody).catch(() => {}));
      return jsonResponse({ ok: true, accepted: true, hook: verified.name, event: eventName }, 202);
    }

    // -----------------------------------------------------------------------
    // MCP OAuth 2.1 + PKCE + Dynamic Client Registration (RFC 9728/8414/7591)
    // Enables Gemini Web, Claude Web, ChatGPT Connectors, Cursor, etc.
    // -----------------------------------------------------------------------

    if (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      if (request.method === "OPTIONS") return oauthCorsPreflight();
      if (request.method === "GET") {
        return jsonResponse(
          {
            resource: `${url.origin}/mcp`,
            authorization_servers: [url.origin],
            bearer_methods_supported: ["header"],
            scopes_supported: ["mcp"],
          },
          200,
          OAUTH_CORS_HEADERS,
        );
      }
    }

    if (
      pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/openid-configuration"
    ) {
      if (request.method === "OPTIONS") return oauthCorsPreflight();
      if (request.method === "GET") {
        return jsonResponse(
          {
            issuer: url.origin,
            authorization_endpoint: `${url.origin}/oauth/authorize`,
            token_endpoint: `${url.origin}/oauth/token`,
            registration_endpoint: `${url.origin}/oauth/register`,
            response_types_supported: ["code"],
            response_modes_supported: ["query"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
            code_challenge_methods_supported: ["S256"],
            scopes_supported: ["mcp"],
          },
          200,
          OAUTH_CORS_HEADERS,
        );
      }
    }

    if (pathname === "/oauth/register") {
      if (request.method === "OPTIONS") return oauthCorsPreflight();
      if (request.method === "POST") {
        try {
          const body = (await request.json()) as {
            client_name?: string;
            redirect_uris?: string[];
            token_endpoint_auth_method?: string;
          };
          const primary = getPrimaryStub(env);
          const created = await primary.registerOAuthClient({
            client_name: body.client_name,
            redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
            token_endpoint_auth_method: body.token_endpoint_auth_method,
          });
          return jsonResponse(created, 201, OAUTH_CORS_HEADERS);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: "invalid_client_metadata", error_description: msg }, 400, OAUTH_CORS_HEADERS);
        }
      }
    }

    if (pathname === "/oauth/authorize" && request.method === "GET") {
      const responseType = url.searchParams.get("response_type") || "";
      const clientId = (url.searchParams.get("client_id") || "").trim();
      const redirectUri = (url.searchParams.get("redirect_uri") || "").trim();
      const scope = (url.searchParams.get("scope") || "mcp").trim();
      const state = url.searchParams.get("state") || "";
      const codeChallenge = (url.searchParams.get("code_challenge") || "").trim();
      const codeChallengeMethod = (url.searchParams.get("code_challenge_method") || "S256").trim();
      const resource = (url.searchParams.get("resource") || "").trim();
      const agentId = resolveAgentId(request, env);

      if (responseType !== "code") {
        return renderOAuthErrorPage("UNSUPPORTED RESPONSE TYPE", "Only response_type=code is supported.");
      }
      if (!clientId || !redirectUri) {
        return renderOAuthErrorPage("INVALID OAUTH REQUEST", "client_id and redirect_uri are required.");
      }
      const primary = getPrimaryStub(env);
      const client = await primary.getOAuthClient(clientId);
      if (!client) {
        return renderOAuthErrorPage("UNKNOWN CLIENT", `OAuth client "${clientId}" is not registered.`);
      }
      if (!client.redirect_uris.includes(redirectUri)) {
        return renderOAuthErrorPage("REDIRECT URI MISMATCH", "The requested redirect_uri is not registered for this client.");
      }
      if (codeChallenge && codeChallengeMethod !== "S256") {
        return renderOAuthErrorPage("UNSUPPORTED PKCE METHOD", "Only PKCE code_challenge_method=S256 is supported.");
      }

      return renderOAuthAuthorizePage({
        colo: edge.colo,
        clientId: client.client_id,
        clientName: client.client_name,
        redirectUri,
        scope,
        state,
        codeChallenge,
        codeChallengeMethod,
        resource,
        agentId,
        alreadyAuthenticated: isAuthorized(request, env),
        authRequired: Boolean(env.EREBUS_TOKEN?.trim()),
      });
    }

    if (pathname === "/oauth/authorize" && request.method === "POST") {
      const form = await request.formData();
      const clientId = String(form.get("client_id") || "").trim();
      const redirectUri = String(form.get("redirect_uri") || "").trim();
      const scope = String(form.get("scope") || "mcp").trim();
      const state = String(form.get("state") || "");
      const codeChallenge = String(form.get("code_challenge") || "").trim();
      const codeChallengeMethod = String(form.get("code_challenge_method") || "S256").trim();
      const resource = String(form.get("resource") || "").trim();
      const agentId = sanitizeAgentSlug(String(form.get("agent_id") || ""), sanitizeAgentSlug(env.EREBUS_AGENT_ID, "primary"));
      const decision = String(form.get("decision") || "deny");
      const operatorToken = String(form.get("operator_token") || "").trim();

      const primary = getPrimaryStub(env);
      const client = await primary.getOAuthClient(clientId);
      if (!client || !client.redirect_uris.includes(redirectUri)) {
        return renderOAuthErrorPage("INVALID AUTHORIZATION SUBMISSION", "Client or redirect_uri is invalid.");
      }

      const callbackUrl = new URL(redirectUri);
      if (decision !== "approve") {
        callbackUrl.searchParams.set("error", "access_denied");
        if (state) callbackUrl.searchParams.set("state", state);
        return Response.redirect(callbackUrl.toString(), 302);
      }

      const expected = env.EREBUS_TOKEN?.trim();
      let setCookieHeader = "";
      if (expected) {
        const originHeader = request.headers.get("origin") || "";
        const sameOrigin = !originHeader || originHeader === url.origin;
        const cookieOk = sameOrigin && isAuthorized(request, env);
        const keyOk = Boolean(operatorToken) && constantTimeEql(operatorToken, expected);
        if (!cookieOk && !keyOk) {
          return renderOAuthAuthorizePage({
            colo: edge.colo,
            clientId: client.client_id,
            clientName: client.client_name,
            redirectUri,
            scope,
            state,
            codeChallenge,
            codeChallengeMethod,
            resource,
            agentId,
            alreadyAuthenticated: false,
            authRequired: true,
            errorMsg: "[BLACKWALL] SIGNATURE REJECTED — invalid EREBUS_TOKEN",
          });
        }
        if (keyOk) {
          setCookieHeader = makeSessionCookie(request, operatorToken, 60 * 60 * 24 * 30);
        }
      }

      const { code } = await primary.createOAuthCode({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: codeChallengeMethod,
        scope,
        resource,
        agent_id: agentId,
      });

      callbackUrl.searchParams.set("code", code);
      if (state) callbackUrl.searchParams.set("state", state);
      const headers = new Headers({
        Location: callbackUrl.toString(),
        "Cache-Control": "no-store",
      });
      if (setCookieHeader) headers.set("Set-Cookie", setCookieHeader);
      return new Response(null, { status: 302, headers });
    }

    if (pathname === "/oauth/token") {
      if (request.method === "OPTIONS") return oauthCorsPreflight();
      if (request.method === "POST") {
        const ct = (request.headers.get("content-type") || "").toLowerCase();
        let params: Record<string, string> = {};
        try {
          if (ct.includes("application/json")) {
            const j = (await request.json()) as Record<string, unknown>;
            for (const [k, v] of Object.entries(j || {})) params[k] = String(v ?? "");
          } else {
            const txt = await request.text();
            const usp = new URLSearchParams(txt);
            usp.forEach((v, k) => {
              params[k] = v;
            });
          }
        } catch {
          return jsonResponse({ error: "invalid_request", error_description: "Malformed token request body" }, 400, OAUTH_CORS_HEADERS);
        }

        const basic = parseBasicAuth(request.headers.get("authorization"));
        const clientId = (params.client_id || basic?.clientId || "").trim();
        const clientSecret = (params.client_secret || basic?.clientSecret || "").trim();
        const grantType = (params.grant_type || "").trim();
        const primary = getPrimaryStub(env);

        if (grantType === "authorization_code") {
          const result = await primary.exchangeOAuthCode({
            code: (params.code || "").trim(),
            client_id: clientId,
            client_secret: clientSecret || undefined,
            redirect_uri: (params.redirect_uri || "").trim(),
            code_verifier: (params.code_verifier || "").trim() || undefined,
          });
          if (!result.ok) {
            return jsonResponse(
              { error: result.error || "invalid_grant", error_description: result.error_description || "" },
              result.error === "invalid_client" ? 401 : 400,
              OAUTH_CORS_HEADERS,
            );
          }
          return jsonResponse(
            {
              access_token: result.access_token,
              token_type: result.token_type,
              expires_in: result.expires_in,
              refresh_token: result.refresh_token,
              scope: result.scope,
            },
            200,
            OAUTH_CORS_HEADERS,
          );
        }

        if (grantType === "refresh_token") {
          const result = await primary.refreshOAuthToken({
            refresh_token: (params.refresh_token || "").trim(),
            client_id: clientId || undefined,
            client_secret: clientSecret || undefined,
          });
          if (!result.ok) {
            return jsonResponse(
              { error: result.error || "invalid_grant", error_description: result.error_description || "" },
              result.error === "invalid_client" ? 401 : 400,
              OAUTH_CORS_HEADERS,
            );
          }
          return jsonResponse(
            {
              access_token: result.access_token,
              token_type: result.token_type,
              expires_in: result.expires_in,
              refresh_token: result.refresh_token,
              scope: result.scope,
            },
            200,
            OAUTH_CORS_HEADERS,
          );
        }

        return jsonResponse(
          { error: "unsupported_grant_type", error_description: "Supported grant_types: authorization_code, refresh_token" },
          400,
          OAUTH_CORS_HEADERS,
        );
      }
    }

    // Inbound Streamable HTTP MCP endpoint (`/mcp`)
    // Accepts: (1) direct Bearer EREBUS_TOKEN, (2) Blackwall cookie, OR (3) OAuth 2.1 access_token (`erbo_...`)
    if (pathname === "/mcp") {
      let agentId = resolveAgentId(request, env);
      if (request.method !== "OPTIONS") {
        let allowed = isAuthorized(request, env);
        if (!allowed) {
          const authHeader = request.headers.get("authorization") || "";
          if (authHeader.startsWith("Bearer erbo_")) {
            const tok = authHeader.slice(7).trim();
            const verified = await getPrimaryStub(env).verifyOAuthAccessToken(tok);
            if (verified.valid) {
              allowed = true;
              if (!url.searchParams.get("agent") && !request.headers.get("x-erebus-agent")) {
                agentId = verified.agent_id;
              }
            }
          }
        }
        if (!allowed) {
          return jsonResponse(
            { error: "Unauthorized: OAuth 2.1 Bearer token or EREBUS_TOKEN required" },
            401,
            {
              ...OAUTH_CORS_HEADERS,
              "WWW-Authenticate": `Bearer realm="erebus", resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`,
            },
          );
        }
      }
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

      // Authenticated WebRTC Signaling WebSocket (`/api/rtc/ws?room=...&role=host|viewer`)
      if (pathname === "/api/rtc/ws" && request.method === "GET") {
        const forwardUrl = new URL(request.url);
        forwardUrl.pathname = "/internal/rtc-ws";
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
        if (pathname === "/api/memories/reindex" && request.method === "POST") {
          return jsonResponse(await stub.reindexMemoryEmbeddings());
        }
        if (pathname.startsWith("/api/memories/") && request.method === "DELETE") {
          const id = Number(pathname.slice("/api/memories/".length));
          return jsonResponse({ ok: await stub.deleteMemory(id) });
        }

        // Workers AI Whisper Speech-to-Text (`POST /api/transcribe`)
        if (pathname === "/api/transcribe" && request.method === "POST") {
          if (!env.AI) {
            return jsonResponse({ error: "Workers AI binding (AI) is not configured" }, 503);
          }
          const ct = (request.headers.get("content-type") || "").toLowerCase();
          let bytes: Uint8Array;
          if (ct.includes("multipart/form-data")) {
            const form = await request.formData();
            const file = form.get("audio") || form.get("file");
            if (!file || typeof file === "string") {
              return jsonResponse({ error: "audio file field is required" }, 400);
            }
            bytes = new Uint8Array(await file.arrayBuffer());
          } else {
            bytes = new Uint8Array(await request.arrayBuffer());
          }
          if (bytes.byteLength === 0) return jsonResponse({ error: "Empty audio body" }, 400);
          const lang = url.searchParams.get("lang") || undefined;
          const result = await transcribeAudioWithWhisper(env.AI, bytes, { language: lang });
          return jsonResponse(result);
        }

        // Edge Email Inbox (Cloudflare Email Routing Worker)
        if (pathname === "/api/emails" && request.method === "GET") {
          const q = url.searchParams.get("q") || "";
          const limit = Number(url.searchParams.get("limit")) || 30;
          return jsonResponse({ emails: await stub.listEmails(limit, q) });
        }
        if (pathname.startsWith("/api/emails/") && request.method === "GET") {
          const id = Number(pathname.slice("/api/emails/".length));
          const row = await stub.getEmail(id);
          if (!row) return jsonResponse({ error: "Email not found" }, 404);
          return jsonResponse(row);
        }
        if (pathname.startsWith("/api/emails/") && request.method === "DELETE") {
          const id = Number(pathname.slice("/api/emails/".length));
          return jsonResponse({ ok: await stub.deleteEmail(id) });
        }

        // Outbound Notification Channels Test
        if (pathname === "/api/notify/test" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { title?: string; body?: string };
          const res = await stub.dispatchNotification(
            body.title?.trim() || `Erebus Test (${agentId})`,
            body.body?.trim() || `Edge push verification from ${edge.colo} at ${new Date().toISOString()}`,
            "test",
          );
          return jsonResponse(res);
        }

        // Inbound Event Webhooks (`/hooks/:id`)
        if (pathname === "/api/webhooks" && request.method === "GET") {
          return jsonResponse({ webhooks: await stub.listWebhooks() });
        }
        if (pathname === "/api/webhooks" && request.method === "POST") {
          const body = (await request.json()) as { name?: string; prompt_template?: string };
          if (!body.name?.trim()) return jsonResponse({ error: "name is required" }, 400);
          return jsonResponse(await stub.createWebhook({ name: body.name, prompt_template: body.prompt_template }), 201);
        }
        if (pathname.startsWith("/api/webhooks/") && request.method === "DELETE") {
          const id = decodeURIComponent(pathname.slice("/api/webhooks/".length));
          return jsonResponse({ ok: await stub.deleteWebhook(id) });
        }

        // Schedules (DO Alarms + QuickJS Pre-LLM Hooks)
        if (pathname === "/api/schedules" && request.method === "GET") {
          return jsonResponse({ schedules: await stub.listSchedules() });
        }
        if (pathname === "/api/schedules/hook-templates" && request.method === "GET") {
          return jsonResponse({ templates: await stub.getAlarmHookTemplates() });
        }
        if (pathname === "/api/schedules/test-hook" && request.method === "POST") {
          const body = (await request.json()) as {
            code?: string;
            schedule_id?: number;
            name?: string;
            prompt?: string;
            state?: Record<string, unknown>;
          };
          if (!body.code?.trim()) return jsonResponse({ error: "code is required" }, 400);
          return jsonResponse(
            await stub.testScheduleHook({
              code: body.code,
              schedule_id: body.schedule_id,
              name: body.name,
              prompt: body.prompt,
              state: body.state,
            }),
          );
        }
        if (pathname === "/api/schedules" && request.method === "POST") {
          const body = (await request.json()) as {
            name?: string;
            prompt?: string;
            delay_seconds?: number;
            run_at?: number;
            interval_sec?: number;
            hook_code?: string;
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
            hook_code: body.hook_code || "",
          });
          return jsonResponse(row);
        }
        if (pathname.startsWith("/api/schedules/") && pathname.endsWith("/run") && request.method === "POST") {
          const idStr = pathname.slice("/api/schedules/".length, -"/run".length);
          const id = Number(idStr);
          if (!Number.isInteger(id) || id < 1) return jsonResponse({ error: "Invalid schedule id" }, 400);
          return jsonResponse(await stub.runScheduleNow(id));
        }
        if (pathname.startsWith("/api/schedules/") && request.method === "PATCH") {
          const id = Number(pathname.slice("/api/schedules/".length));
          if (!Number.isInteger(id) || id < 1) return jsonResponse({ error: "Invalid schedule id" }, 400);
          const body = (await request.json()) as {
            name?: string;
            prompt?: string;
            interval_sec?: number;
            enabled?: boolean;
            hook_code?: string;
            reset_hook_state?: boolean;
          };
          return jsonResponse(await stub.updateSchedule(id, body));
        }
        if (pathname.startsWith("/api/schedules/") && request.method === "DELETE") {
          const id = Number(pathname.slice("/api/schedules/".length));
          return jsonResponse({ ok: await stub.deleteSchedule(id) });
        }

        // WebRTC TURN ICE Credentials & Active Signaling Rooms
        if (pathname === "/api/rtc/ice" && request.method === "GET") {
          const ttl = Number(url.searchParams.get("ttl")) || 3600;
          return jsonResponse(await stub.getRtcIceConfig(ttl));
        }
        if (pathname === "/api/rtc/rooms" && request.method === "GET") {
          return jsonResponse({ rooms: await stub.listRtcRooms() });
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

        // Inbound OAuth 2.1 Clients & Active Tokens (always managed on primary DO)
        if (pathname === "/api/oauth/clients" && request.method === "GET") {
          const primary = getPrimaryStub(env);
          const [clients, tokens] = await Promise.all([primary.listOAuthClients(), primary.listOAuthTokens()]);
          return jsonResponse({ clients, tokens });
        }
        if (pathname === "/api/oauth/clients" && request.method === "POST") {
          const body = (await request.json()) as {
            client_name?: string;
            redirect_uris?: string[];
            token_endpoint_auth_method?: string;
          };
          const primary = getPrimaryStub(env);
          return jsonResponse(
            await primary.registerOAuthClient({
              client_name: body.client_name,
              redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
              token_endpoint_auth_method: body.token_endpoint_auth_method || "client_secret_post",
            }),
          );
        }
        if (pathname.startsWith("/api/oauth/clients/") && request.method === "DELETE") {
          const id = decodeURIComponent(pathname.slice("/api/oauth/clients/".length));
          return jsonResponse({ ok: await getPrimaryStub(env).deleteOAuthClient(id) });
        }
        if (pathname.startsWith("/api/oauth/tokens/") && request.method === "DELETE") {
          const id = decodeURIComponent(pathname.slice("/api/oauth/tokens/".length));
          return jsonResponse({ ok: await getPrimaryStub(env).revokeOAuthToken(id) });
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

    // Blackwall Gate for HTML app routes (`/`, `/admin`, `/remote`)
    const isAppRoute =
      pathname === "/" ||
      pathname === "/admin" ||
      pathname.startsWith("/admin/") ||
      pathname === "/remote" ||
      pathname.startsWith("/remote/");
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

  /**
   * Cloudflare Email Routing Worker entrypoint (100% Free Tier).
   * Route any custom-domain address (e.g. erebus@yourdomain.com or erebus+work@yourdomain.com)
   * directly into Erebus's DO SQLite inbox for autonomous triage & push alerts.
   */
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!matchesEmailAllowlist(message.from, env.EMAIL_ALLOWED_SENDERS)) {
      message.setReject("Sender not authorized by Erebus Email Routing policy");
      return;
    }

    // Buffer message.raw once (it is a single-use ReadableStream).
    const rawBuf = await new Response(message.raw).arrayBuffer();
    const parsed = parseRawEmail(rawBuf, {
      from: message.from,
      to: message.to,
      subject: message.headers.get("subject") || undefined,
      messageId: message.headers.get("message-id") || undefined,
    });

    if (env.EMAIL_FORWARD_TO?.trim()) {
      try {
        await message.forward(env.EMAIL_FORWARD_TO.trim());
      } catch {}
    }

    const defaultShard = sanitizeAgentSlug(env.EREBUS_AGENT_ID, "primary");
    const agentId = resolveEmailShard(message.to, defaultShard);
    const stub = getAgentStub(env, agentId);

    ctx.waitUntil(
      (async () => {
        await stub.setAgentIdentity(agentId);
        await stub.ingestEmail(parsed);
      })().catch(() => {}),
    );
  },
};
