/**
 * Lightweight zero-dependency Telegram Bot API client for Erebus.
 */

function escapeTelegramHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeTelegramAttr(s: string): string {
  return escapeTelegramHtml(s).replaceAll('"', "&quot;");
}

function formatTelegramInlineMarkdown(line: string): string {
  // Protect inline `code` spans first using private-use placeholders so bold/italic won't touch them.
  const codeSpans: string[] = [];
  let text = line.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.push(`<code>${escapeTelegramHtml(code)}</code>`) - 1;
    return `\uE000C${idx}\uE001`;
  });

  // Protect safe markdown links [label](https://...)
  const links: string[] = [];
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    const idx = links.push(`<a href="${escapeTelegramAttr(url)}">${escapeTelegramHtml(label)}</a>`) - 1;
    return `\uE000L${idx}\uE001`;
  });

  text = escapeTelegramHtml(text);
  // Bold **...** and __...__
  text = text.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]*)*)\*\*/g, "<b>$1</b>");
  text = text.replace(/(^|[\s(>])__([^\n_]+)__(?=$|[\s.,;:!?<)])/g, "$1<b>$2</b>");
  // Strikethrough ~~...~~
  text = text.replace(/~~([^\n~]+)~~/g, "<s>$1</s>");
  // Italic *...* (avoid matching bullet `* ` or empty **)
  text = text.replace(/(^|[\s(>])\*([^\s*](?:[^\n*]*[^\s*])?)\*(?=$|[\s.,;:!?<)])/g, "$1<i>$2</i>");

  text = text.replace(/\uE000L(\d+)\uE001/g, (_m, i: string) => links[Number(i)] || "");
  text = text.replace(/\uE000C(\d+)\uE001/g, (_m, i: string) => codeSpans[Number(i)] || "");
  return text;
}

/**
 * Converts standard LLM Markdown to Telegram's safe HTML subset (`parse_mode: "HTML"`).
 */
export function markdownToTelegramHtml(input: string): string {
  const src = String(input || "").replace(/\r\n/g, "\n");
  if (!src) return "";

  const out: string[] = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  const pushProseSegment = (segment: string) => {
    const lines = segment.split("\n");
    let quoteBuf: string[] = [];
    const flushQuote = () => {
      if (quoteBuf.length === 0) return;
      out.push(`<blockquote>${quoteBuf.join("\n")}</blockquote>`);
      quoteBuf = [];
    };

    for (const rawLine of lines) {
      const qm = /^>\s?(.*)$/.exec(rawLine);
      if (qm) {
        quoteBuf.push(formatTelegramInlineMarkdown(qm[1]));
        continue;
      }
      flushQuote();

      if (/^\s*([-*_])\1{2,}\s*$/.test(rawLine)) {
        out.push("──────────");
        continue;
      }
      const hm = /^\s*#{1,6}\s+(.+)$/.exec(rawLine);
      if (hm) {
        out.push(`<b>${formatTelegramInlineMarkdown(hm[1].trim())}</b>`);
        continue;
      }
      const bm = /^(\s*)[-*]\s+(.+)$/.exec(rawLine);
      if (bm) {
        const indent = bm[1].length >= 2 ? "  " : "";
        out.push(`${indent}• ${formatTelegramInlineMarkdown(bm[2])}`);
        continue;
      }
      out.push(formatTelegramInlineMarkdown(rawLine));
    }
    flushQuote();
  };

  while ((match = fenceRe.exec(src)) !== null) {
    if (match.index > lastIdx) {
      pushProseSegment(src.slice(lastIdx, match.index));
    }
    const lang = (match[1] || "").trim().replace(/[^a-zA-Z0-9_+-]/g, "");
    const code = escapeTelegramHtml(match[2].replace(/\n$/, ""));
    out.push(lang ? `<pre><code class="language-${lang}">${code}</code></pre>` : `<pre><code>${code}</code></pre>`);
    lastIdx = fenceRe.lastIndex;
  }

  if (lastIdx < src.length) {
    pushProseSegment(src.slice(lastIdx));
  }

  return out.join("\n");
}

export function chunkTelegramText(text: string, maxLen = 3500): string[] {
  const chunks: string[] = [];
  let rest = String(text || "(empty response)");
  while (rest.length > 0) {
    if (rest.length <= maxLen) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf("\n", maxLen);
    if (cut < Math.floor(maxLen / 4)) cut = maxLen;
    // Avoid splitting in the middle of a fenced code block if an earlier fence boundary exists.
    const candidate = rest.slice(0, cut);
    const fenceCount = (candidate.match(/```/g) || []).length;
    if (fenceCount % 2 === 1) {
      const lastFence = candidate.lastIndexOf("```");
      if (lastFence > Math.floor(maxLen / 4)) cut = lastFence;
    }
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  return chunks;
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: string | number,
  text: string,
  {
    replyToMessageId,
    parseMode = "HTML",
    fetchImpl = fetch,
  }: { replyToMessageId?: number; parseMode?: "HTML" | "plain"; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  if (!botToken || !chatId) return false;
  const chunks = chunkTelegramText(text, 3400);

  let ok = true;
  for (let i = 0; i < chunks.length; i++) {
    const rawChunk = chunks[i];
    const htmlChunk = parseMode === "HTML" ? markdownToTelegramHtml(rawChunk) : "";
    const useHtml = parseMode === "HTML" && htmlChunk.length > 0 && htmlChunk.length <= 4050;

    let resp = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: useHtml ? htmlChunk : rawChunk.slice(0, 4000),
        ...(useHtml ? { parse_mode: "HTML" } : {}),
        disable_web_page_preview: true,
        ...(i === 0 && replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      }),
    }).catch(() => null);

    // Safe automatic fallback to plain text if Telegram rejects HTML entities (HTTP 400).
    if (useHtml && (!resp || resp.status === 400)) {
      resp = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: rawChunk.slice(0, 4000),
          disable_web_page_preview: true,
          ...(i === 0 && replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
        }),
      }).catch(() => null);
    }

    if (!resp || !resp.ok) ok = false;
  }
  return ok;
}

export async function sendTelegramMessageWithId(
  botToken: string,
  chatId: string | number,
  text: string,
  { replyToMessageId, fetchImpl = fetch }: { replyToMessageId?: number; fetchImpl?: typeof fetch } = {},
): Promise<number | null> {
  if (!botToken || !chatId) return null;
  const resp = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: String(text || "").slice(0, 3900),
      disable_web_page_preview: true,
      disable_notification: true,
      ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
    }),
  }).catch(() => null);
  if (!resp || !resp.ok) return null;
  try {
    const data = (await resp.json()) as { ok?: boolean; result?: { message_id?: number } };
    return typeof data?.result?.message_id === "number" ? data.result.message_id : null;
  } catch {
    return null;
  }
}

export async function editTelegramMessage(
  botToken: string,
  chatId: string | number,
  messageId: number,
  text: string,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  if (!botToken || !chatId || !messageId) return false;
  const resp = await fetchImpl(`https://api.telegram.org/bot${botToken}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text: String(text || "").slice(0, 3900),
      disable_web_page_preview: true,
    }),
  }).catch(() => null);
  return Boolean(resp && resp.ok);
}

export async function deleteTelegramMessage(
  botToken: string,
  chatId: string | number,
  messageId: number,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  if (!botToken || !chatId || !messageId) return false;
  const resp = await fetchImpl(`https://api.telegram.org/bot${botToken}/deleteMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
    }),
  }).catch(() => null);
  return Boolean(resp && resp.ok);
}

export async function sendTelegramChatAction(
  botToken: string,
  chatId: string | number,
  action: "typing" = "typing",
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  if (!botToken || !chatId) return;
  await fetchImpl(`https://api.telegram.org/bot${botToken}/sendChatAction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action }),
  }).catch(() => {});
}

export interface TelegramProgressView {
  phase: "QUEUED" | "WAKING_DO" | "THINKING" | "TOOL_CALL" | "CHECKPOINT" | "DONE" | "CANCELLED" | "ERROR";
  detail?: string;
  model?: string;
  step?: number;
  maxSteps?: number;
  elapsedMs?: number;
  checkpoints?: number;
  recentTools?: string[];
  queuedAhead?: number;
}

export function formatTelegramElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m${rem < 10 ? "0" : ""}${rem}s`;
}

export function formatTelegramProgressCard(view: TelegramProgressView): string {
  const icons: Record<TelegramProgressView["phase"], string> = {
    QUEUED: "🕒",
    WAKING_DO: "⏳",
    THINKING: "🧠",
    TOOL_CALL: "🔧",
    CHECKPOINT: "🔄",
    DONE: "✅",
    CANCELLED: "🛑",
    ERROR: "❌",
  };
  const icon = icons[view.phase] || "⏳";
  const headerParts = [`${icon} [Erebus · ${view.phase}]`];
  if (view.model) headerParts.push(view.model);
  if (typeof view.elapsedMs === "number" && view.elapsedMs >= 1000) {
    headerParts.push(formatTelegramElapsed(view.elapsedMs));
  }

  const lines = [headerParts.join(" · ")];
  if (view.detail) lines.push(view.detail);

  const meta: string[] = [];
  if (typeof view.step === "number" && view.step > 0) {
    meta.push(view.maxSteps ? `step ${view.step}/${view.maxSteps}` : `step ${view.step}`);
  }
  if (typeof view.checkpoints === "number" && view.checkpoints > 0) {
    meta.push(`checkpoint #${view.checkpoints}`);
  }
  if (typeof view.queuedAhead === "number" && view.queuedAhead > 0) {
    meta.push(`${view.queuedAhead} task(s) ahead`);
  }
  if (view.recentTools && view.recentTools.length > 0) {
    meta.push(`tools: ${view.recentTools.slice(-4).join(" → ")}`);
  }
  if (meta.length > 0) lines.push(meta.join(" · "));

  if (view.phase !== "DONE" && view.phase !== "CANCELLED" && view.phase !== "ERROR") {
    lines.push("正在后台持续处理，完成后会自动推送结果（发送 /stop 可中止）");
  }
  return lines.join("\n");
}

export async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  maxBytes = 10 * 1024 * 1024,
): Promise<{ bytes: Uint8Array; filePath: string }> {
  const metaResp = await fetch(`https://api.telegram.org/bot${botToken}/getFile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_id: fileId }),
  });
  if (!metaResp.ok) throw new Error(`Telegram getFile HTTP ${metaResp.status}`);
  const meta = (await metaResp.json()) as { ok?: boolean; result?: { file_path?: string; file_size?: number } };
  const filePath = meta?.result?.file_path;
  if (!meta?.ok || !filePath) throw new Error("Telegram getFile returned no file_path");
  if (meta.result?.file_size && meta.result.file_size > maxBytes) {
    throw new Error(`Telegram audio file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
  }

  const fileResp = await fetch(`https://api.telegram.org/file/bot${botToken}/${filePath}`);
  if (!fileResp.ok) throw new Error(`Telegram file download HTTP ${fileResp.status}`);
  const buf = await fileResp.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error(`Telegram audio file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
  }
  return { bytes: new Uint8Array(buf), filePath };
}
