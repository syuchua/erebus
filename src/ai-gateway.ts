/**
 * Cloudflare AI Gateway URL rewriter & header injector (100% free tier).
 *
 * Supports both:
 *  - Base gateway URL: https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}
 *  - Provider-scoped gateway URL: https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/{provider}
 */

import type { AgentConfig } from "./types.ts";

const GATEWAY_PROVIDER_SEGMENT: Record<AgentConfig["provider"], string> = {
  openai: "openai",
  "openai-responses": "openai",
  anthropic: "anthropic",
  gemini: "google-ai-studio",
};

const KNOWN_PROVIDER_SEGMENTS = new Set([
  "openai",
  "anthropic",
  "google-ai-studio",
  "compat",
  "workers-ai",
  "openrouter",
  "groq",
  "deepseek",
  "azure-openai",
  "bedrock",
  "google-vertex-ai",
  "perplexity-ai",
  "mistral",
  "cohere",
  "xai",
]);

export function normalizeGatewayBaseUrl(raw: string): string {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("AI Gateway URL must be a valid https:// URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("AI Gateway URL must use https://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("AI Gateway URL must not embed credentials");
  }
  return trimmed;
}

/**
 * Rewrite an upstream LLM endpoint URL to route through Cloudflare AI Gateway.
 * Preserves provider-specific paths (e.g. /v1/chat/completions, /v1/messages,
 * /v1beta/models/...:streamGenerateContent?alt=sse).
 */
export function rewriteUrlForAiGateway(
  upstreamUrl: string,
  provider: AgentConfig["provider"],
  gatewayBaseUrl: string,
): string {
  const cleanGateway = String(gatewayBaseUrl || "").trim().replace(/\/+$/, "");
  if (!cleanGateway) return upstreamUrl;

  let gw: URL;
  let up: URL;
  try {
    gw = new URL(cleanGateway);
    up = new URL(upstreamUrl);
  } catch {
    return upstreamUrl;
  }

  // If the user already pointed the main endpoint directly at AI Gateway, avoid double-wrapping.
  if (up.hostname === gw.hostname && up.pathname.startsWith(gw.pathname)) {
    return upstreamUrl;
  }

  const gwParts = gw.pathname.split("/").filter(Boolean);
  const lastSeg = gwParts[gwParts.length - 1] || "";
  const alreadyHasProvider = gwParts.length >= 4 && KNOWN_PROVIDER_SEGMENTS.has(lastSeg);

  const providerSeg = GATEWAY_PROVIDER_SEGMENT[provider];
  const basePath = alreadyHasProvider ? gw.pathname.replace(/\/+$/, "") : `${gw.pathname.replace(/\/+$/, "")}/${providerSeg}`;

  // Strip leading /v1 for OpenAI-compatible & Anthropic gateway paths where CF expects
  // /openai/chat/completions, /openai/responses, /anthropic/v1/messages, /google-ai-studio/v1beta/...
  let suffixPath = up.pathname || "/";
  if (provider === "openai" || provider === "openai-responses") {
    if (suffixPath.startsWith("/v1/")) {
      suffixPath = suffixPath.slice(3); // keep leading '/'
    }
  }

  return `${gw.origin}${basePath}${suffixPath}${up.search}`;
}

export function applyAiGatewayToRequest<
  T extends { url: string; method: string; headers: Record<string, string>; body: string },
>(
  req: T,
  provider: AgentConfig["provider"],
  gatewayUrl?: string,
  gatewayToken?: string,
): T {
  const cleanUrl = String(gatewayUrl || "").trim();
  const cleanToken = String(gatewayToken || "").trim();
  if (!cleanUrl && !cleanToken) return req;

  const nextUrl = cleanUrl ? rewriteUrlForAiGateway(req.url, provider, cleanUrl) : req.url;
  const nextHeaders: Record<string, string> = { ...(req.headers || {}) };
  if (cleanToken) {
    nextHeaders["cf-aig-authorization"] = /^bearer\s+/i.test(cleanToken) ? cleanToken : `Bearer ${cleanToken}`;
  }
  return {
    ...req,
    url: nextUrl,
    headers: nextHeaders,
  };
}
