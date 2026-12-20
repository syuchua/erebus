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
  let h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  // URL canonicalizes legacy numeric IPv4 forms such as 127.1 and octal input.
  try {
    const canonical = new URL(`http://${h.includes(":") ? `[${h}]` : h}`).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    h = canonical;
  } catch { return true; }
  if (!h || BLOCKED_HOSTS.has(h) || h.endsWith(".local") || h.endsWith(".localhost") || h.endsWith(".internal")) return true;
  const ipv4Blocked = (value: string): boolean => {
    const parts = value.split(".");
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
    const [a, b, c] = parts.map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 ||
      a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 || b === 88 && c === 99 || b === 0 && c === 2) ||
      a === 192 && b === 88 && c === 99 || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113 ||
      a === 100 && b >= 64 && b <= 127;
  };
  if (ipv4Blocked(h)) return true;
  if (!h.includes(":")) return false;

  // Parse IPv6 literals into eight groups so compressed, mapped, and embedded
  // dotted-decimal spellings receive the same policy as their expanded form.
  let address = h;
  if (address.includes(".")) {
    const lastColon = address.lastIndexOf(":");
    const tail = address.slice(lastColon + 1);
    if (!ipv4Blocked(tail) && !/^\d+\.\d+\.\d+\.\d+$/.test(tail)) return true;
    const octets = tail.split(".").map(Number);
    address = `${address.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return true;
  const parseSide = (side: string) => side ? side.split(":").map((part) => /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : NaN) : [];
  const left = parseSide(halves[0]); const right = halves.length === 2 ? parseSide(halves[1]) : [];
  const missing = 8 - left.length - right.length;
  if ([...left, ...right].some(Number.isNaN) || (halves.length === 1 ? missing !== 0 : missing < 1)) return true;
  const groups = [...left, ...Array(Math.max(0, missing)).fill(0), ...right];
  if (groups.length !== 8) return true;
  const allZeroPrefix = groups.slice(0, 5).every((part) => part === 0);
  if (groups.every((part) => part === 0) || groups.slice(0, 7).every((part) => part === 0) && groups[7] === 1 ||
      (groups[0] & 0xfe00) === 0xfc00 /* fc00::/7 unique-local */ || (groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0 /* link/site-local */ ||
      (groups[0] & 0xff00) === 0xff00 /* multicast */ || groups[0] === 0x2001 && groups[1] === 0x0db8 /* documentation */ ||
      groups[0] === 0x2001 && groups[1] === 0 /* Teredo */) return true;
  if ((allZeroPrefix && groups[5] === 0xffff) || allZeroPrefix) {
    const embedded = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
    if (ipv4Blocked(embedded)) return true;
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && (groups[2] === 0 || groups[2] === 1)) {
    const embedded = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
    if (ipv4Blocked(embedded)) return true;
  }
  if (groups[0] === 0x2002) {
    const embedded = `${groups[1] >> 8}.${groups[1] & 255}.${groups[2] >> 8}.${groups[2] & 255}`;
    if (ipv4Blocked(embedded)) return true;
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
