/**
 * Zero-dependency RFC 2822 / MIME email parser for Cloudflare Email Routing Workers.
 *
 * Handles:
 *  - RFC 2047 encoded headers (=?UTF-8?B?...?= and =?UTF-8?Q?...?=)
 *  - Nested multipart/alternative & multipart/mixed bodies
 *  - base64 & quoted-printable Content-Transfer-Encoding
 *  - HTML-to-plain-text fallback & attachment metadata extraction
 *  - Sub-address DO shard routing (erebus+work@example.com -> "work")
 */

import { sanitizeAgentSlug } from "./slash-defs.ts";

export interface EmailAttachmentMeta {
  filename: string;
  content_type: string;
  size_bytes: number;
}

export interface ParsedEmail {
  subject: string;
  from: string;
  to: string;
  date: string;
  message_id: string;
  text: string;
  html_excerpt: string;
  attachments: EmailAttachmentMeta[];
}

const MAX_BODY_CHARS = 16_000;
const MAX_HTML_EXCERPT_CHARS = 4_000;

function decodeBytes(bytes: Uint8Array, charset = "utf-8"): string {
  const norm = charset.trim().toLowerCase().replace(/^["']|["']$/g, "");
  try {
    return new TextDecoder(norm || "utf-8", { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

export function decodeQuotedPrintableToBytes(input: string, underscoreAsSpace = false): Uint8Array {
  const unfolded = input.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded[i];
    if (ch === "=" && i + 2 < unfolded.length && /^[0-9a-fA-F]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      out.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (underscoreAsSpace && ch === "_") {
      out.push(0x20);
    } else {
      out.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function decodeBase64ToBytes(input: string): Uint8Array {
  const cleaned = input.replace(/[^A-Za-z0-9+/=]/g, "");
  if (!cleaned) return new Uint8Array(0);
  try {
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return new Uint8Array(0);
  }
}

export function decodeMimeHeaderValue(raw: string): string {
  const unfolded = String(raw || "").replace(/\r?\n[ \t]+/g, " ").trim();
  if (!unfolded.includes("=?")) return unfolded;
  // Adjacent encoded words separated only by linear whitespace are concatenated per RFC 2047.
  const collapsed = unfolded.replace(/\?=[ \t]+=\?/g, "?==?");
  return collapsed.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_match, charset: string, enc: string, payload: string) => {
    try {
      const bytes = enc.toUpperCase() === "B"
        ? decodeBase64ToBytes(payload)
        : decodeQuotedPrintableToBytes(payload, true);
      return decodeBytes(bytes, charset);
    } catch {
      return payload;
    }
  });
}

function parseHeadersBlock(rawHeaders: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = rawHeaders.split(/\r?\n/);
  let currentKey = "";
  for (const line of lines) {
    if (/^[ \t]/.test(line) && currentKey) {
      map.set(currentKey, `${map.get(currentKey) || ""} ${line.trim()}`);
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    currentKey = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!map.has(currentKey)) map.set(currentKey, val);
  }
  return map;
}

function splitHeaderAndBody(raw: string): { headers: Map<string, string>; body: string } {
  const crlfIdx = raw.indexOf("\r\n\r\n");
  const lfIdx = raw.indexOf("\n\n");
  let sepIdx = -1;
  let sepLen = 0;
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    sepIdx = crlfIdx;
    sepLen = 4;
  } else if (lfIdx !== -1) {
    sepIdx = lfIdx;
    sepLen = 2;
  }
  if (sepIdx === -1) {
    return { headers: new Map(), body: raw };
  }
  return {
    headers: parseHeadersBlock(raw.slice(0, sepIdx)),
    body: raw.slice(sepIdx + sepLen),
  };
}

function extractHeaderParam(headerVal: string, param: string): string {
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^;\\s]+))`, "i");
  const m = headerVal.match(re);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
}

export function stripHtmlToText(html: string): string {
  return String(html || "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, "\n")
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

function decodePartBody(body: string, transferEncoding: string, charset: string): { text: string; byteLength: number } {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === "base64") {
    const bytes = decodeBase64ToBytes(body);
    return { text: decodeBytes(bytes, charset), byteLength: bytes.byteLength };
  }
  if (enc === "quoted-printable") {
    const bytes = decodeQuotedPrintableToBytes(body, false);
    return { text: decodeBytes(bytes, charset), byteLength: bytes.byteLength };
  }
  const bytes = new TextEncoder().encode(body);
  return { text: body, byteLength: bytes.byteLength };
}

interface WalkState {
  plainParts: string[];
  htmlParts: string[];
  attachments: EmailAttachmentMeta[];
}

function walkMimePart(headers: Map<string, string>, body: string, state: WalkState, depth = 0): void {
  if (depth > 6) return;
  const ctHeader = headers.get("content-type") || "text/plain; charset=utf-8";
  const mimeType = ctHeader.split(";")[0].trim().toLowerCase();
  const charset = extractHeaderParam(ctHeader, "charset") || "utf-8";
  const disposition = (headers.get("content-disposition") || "").toLowerCase();
  const transferEncoding = headers.get("content-transfer-encoding") || "";

  if (mimeType.startsWith("multipart/")) {
    const boundary = extractHeaderParam(ctHeader, "boundary");
    if (!boundary) return;
    const marker = `--${boundary}`;
    const segments = body.split(marker);
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.startsWith("--")) break; // closing boundary
      const trimmed = seg.replace(/^\r?\n/, "");
      if (!trimmed.trim()) continue;
      const part = splitHeaderAndBody(trimmed);
      walkMimePart(part.headers, part.body, state, depth + 1);
    }
    return;
  }

  const filename = decodeMimeHeaderValue(
    extractHeaderParam(headers.get("content-disposition") || "", "filename") ||
      extractHeaderParam(ctHeader, "name") ||
      "",
  );
  const isAttachment = disposition.includes("attachment") || (Boolean(filename) && !mimeType.startsWith("text/"));
  if (isAttachment) {
    const sizeBytes = transferEncoding.toLowerCase() === "base64"
      ? Math.floor((body.replace(/\s+/g, "").length * 3) / 4)
      : body.length;
    state.attachments.push({
      filename: filename || "attachment",
      content_type: mimeType || "application/octet-stream",
      size_bytes: sizeBytes,
    });
    return;
  }

  if (mimeType === "text/plain" || mimeType === "") {
    const decoded = decodePartBody(body, transferEncoding, charset).text.trim();
    if (decoded) state.plainParts.push(decoded);
  } else if (mimeType === "text/html") {
    const decoded = decodePartBody(body, transferEncoding, charset).text.trim();
    if (decoded) state.htmlParts.push(decoded);
  } else {
    state.attachments.push({
      filename: filename || mimeType.replace("/", "."),
      content_type: mimeType,
      size_bytes: body.length,
    });
  }
}

export function parseRawEmail(
  rawBytes: ArrayBuffer | Uint8Array | string,
  envelope: { from?: string; to?: string; subject?: string; messageId?: string } = {},
): ParsedEmail {
  const rawStr = typeof rawBytes === "string"
    ? rawBytes
    : new TextDecoder("latin1").decode(rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes));

  const { headers, body } = splitHeaderAndBody(rawStr);
  const state: WalkState = { plainParts: [], htmlParts: [], attachments: [] };
  walkMimePart(headers, body, state, 0);

  const subject = decodeMimeHeaderValue(envelope.subject || headers.get("subject") || "(no subject)");
  const from = (envelope.from || decodeMimeHeaderValue(headers.get("from") || "")).trim();
  const to = (envelope.to || decodeMimeHeaderValue(headers.get("to") || "")).trim();
  const date = (headers.get("date") || new Date().toISOString()).trim();
  const message_id = (envelope.messageId || headers.get("message-id") || "").trim();

  const joinedHtml = state.htmlParts.join("\n\n");
  const textRaw = state.plainParts.length > 0
    ? state.plainParts.join("\n\n")
    : joinedHtml
      ? stripHtmlToText(joinedHtml)
      : "";

  return {
    subject: subject.slice(0, 300),
    from: from.slice(0, 240),
    to: to.slice(0, 240),
    date,
    message_id: message_id.slice(0, 240),
    text: textRaw.slice(0, MAX_BODY_CHARS),
    html_excerpt: joinedHtml ? stripHtmlToText(joinedHtml).slice(0, MAX_HTML_EXCERPT_CHARS) : "",
    attachments: state.attachments.slice(0, 20),
  };
}

/**
 * Matches an envelope sender against an optional comma-separated allowlist.
 * Entries may be exact addresses ("alice@example.com") or domains ("@example.com").
 */
export function matchesEmailAllowlist(sender: string, allowlistCsv?: string): boolean {
  const raw = String(allowlistCsv || "").trim();
  if (!raw) return true;
  const normSender = sender.trim().toLowerCase();
  const rules = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (rules.length === 0) return true;
  for (const rule of rules) {
    if (rule.startsWith("@")) {
      if (normSender.endsWith(rule)) return true;
    } else if (normSender === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Routes sub-addressed recipients to dedicated DO shards:
 *   erebus+work@example.com -> "work"
 *   erebus@example.com      -> defaultShard
 */
export function resolveEmailShard(recipient: string, defaultShard = "primary"): string {
  const local = recipient.trim().split("@")[0] || "";
  const plusIdx = local.indexOf("+");
  if (plusIdx !== -1) {
    const tag = local.slice(plusIdx + 1).trim();
    if (tag) return sanitizeAgentSlug(tag, defaultShard);
  }
  return sanitizeAgentSlug(defaultShard, "primary");
}
