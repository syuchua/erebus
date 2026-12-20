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

export function isPrivateOrBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || BLOCKED_HOSTS.has(h) || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h === "::" || h === "::1" || h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("ff")) return true;
  const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (mappedV4 && isPrivateOrBlockedHost(mappedV4[1])) return true;
  const mappedV4Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mappedV4Hex) {
    const high = Number.parseInt(mappedV4Hex[1], 16);
    const low = Number.parseInt(mappedV4Hex[2], 16);
    if (isPrivateOrBlockedHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)) return true;
  }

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
  { maxBytes = 256 * 1024, timeoutMs = 15_000, fetchImpl = fetch }: { maxBytes?: number; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ output: string; is_error: boolean; hint: string }> {
  maxBytes = Number.isFinite(maxBytes) ? Math.max(1, Math.floor(maxBytes)) : 256 * 1024;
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
    let resp: Response | undefined;
    for (let redirects = 0; redirects <= 5; redirects++) {
      resp = await fetchImpl(url.href, {
        method: "GET",
        headers: {
          "User-Agent": "Erebus/0.1 (+https://github.com/syuchua/erebus)",
          Accept: "text/markdown, text/plain, text/html, application/json;q=0.9",
        },
        redirect: "manual",
        signal: ac.signal,
      });
      if (![301, 302, 303, 307, 308].includes(resp.status)) break;
      const location = resp.headers.get("location");
      if (!location) break;
      if (redirects === 5) throw new Error("Too many redirects (maximum 5)");
      const next = new URL(location, url);
      if (next.protocol !== "https:" && next.protocol !== "http:") throw new Error(`Blocked redirect scheme: ${next.protocol}`);
      if (next.username || next.password || isPrivateOrBlockedHost(next.hostname)) throw new Error(`Refused redirect to private/internal host: ${next.hostname}`);
      await resp.body?.cancel();
      url = next;
    }
    if (!resp) throw new Error("No HTTP response");
    const ct = resp.headers.get("content-type") || "";
    let raw = "";
    let truncated = false;
    if (resp.body) {
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          total = maxBytes; truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value); total += value.byteLength;
        if (total >= maxBytes) {
          const next = await reader.read();
          if (!next.done) { truncated = true; await reader.cancel(); }
          break;
        }
      }
      const joined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
      raw = new TextDecoder().decode(joined);
    }
    const clipped = truncated ? raw + `\n... [truncated at ${maxBytes} bytes]` : raw;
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
