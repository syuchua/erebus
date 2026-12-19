/**
 * SSRF-guarded edge `web_fetch` helper for Erebus.
 * Rejects loopback, RFC1918, link-local, metadata IPs, and non-HTTP(S) schemes,
 * then strips HTML markup into clean text suitable for zpi-core.wasm BM25 indexing.
 */

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateOrBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || BLOCKED_HOSTS.has(h) || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  }
  return false;
}

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export async function safeEdgeWebFetch(
  rawUrl: string,
  { maxBytes = 256 * 1024, timeoutMs = 15_000 } = {},
): Promise<{ output: string; is_error: boolean; hint: string }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { output: `Invalid URL: ${rawUrl}`, is_error: true, hint: "web_fetch:invalid" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { output: `Blocked URL scheme: ${url.protocol}`, is_error: true, hint: "web_fetch:blocked" };
  }
  if (url.username || url.password || isPrivateOrBlockedHost(url.hostname)) {
    return { output: `Refused private/internal host: ${url.hostname}`, is_error: true, hint: "web_fetch:ssrf" };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url.href, {
      method: "GET",
      headers: {
        "User-Agent": "Erebus/0.1 (+https://github.com/syuchua/erebus)",
        Accept: "text/markdown, text/plain, text/html, application/json;q=0.9",
      },
      redirect: "follow",
      signal: ac.signal,
    });
    const ct = resp.headers.get("content-type") || "";
    const raw = await resp.text();
    const clipped = raw.length > maxBytes ? raw.slice(0, maxBytes) + `\n... [truncated at ${maxBytes} chars]` : raw;
    const body = /text\/html/i.test(ct) ? stripHtmlToText(clipped) : clipped;
    const header = `URL: ${resp.url || url.href}\nHTTP ${resp.status} (${ct || "unknown"})\n\n`;
    return {
      output: header + body,
      is_error: !resp.ok,
      hint: `web_fetch:${url.hostname}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { output: `web_fetch failed: ${msg}`, is_error: true, hint: `web_fetch:err` };
  } finally {
    clearTimeout(timer);
  }
}
