/**
 * Unified outbound notification dispatcher (Telegram, Bark, Feishu/Lark, Generic Webhook)
 * + Inbound Event Webhook verification & payload formatting (GitHub & Generic).
 */

import { sendTelegramMessage } from "./telegram.ts";
import { isPrivateOrBlockedHost } from "./web-fetch.ts";

export interface NotifyChannelsConfig {
  telegramBotToken?: string;
  telegramChatId?: string;
  barkUrl?: string;
  feishuWebhookUrl?: string;
  notifyWebhookUrl?: string;
}

export interface NotifyPayload {
  title: string;
  body: string;
  source: string;
  agentId: string;
}

export interface NotifyDispatchResult {
  sent: string[];
  failed: Array<{ channel: string; error: string }>;
}

export function validateOptionalWebhookUrl(raw: string, label: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid https:// URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error(`${label} host "${parsed.hostname}" is blocked (private/loopback)`);
  }
  return trimmed;
}

export async function sendBarkNotification(
  barkUrl: string,
  title: string,
  body: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const base = barkUrl.trim().replace(/\/+$/, "");
  validateOptionalWebhookUrl(base, "Bark URL");
  const resp = await fetchImpl(base, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      title: title.slice(0, 140),
      body: body.slice(0, 2000),
      group: "Erebus",
    }),
  });
  if (!resp.ok) {
    throw new Error(`Bark HTTP ${resp.status}`);
  }
}

export async function sendFeishuNotification(
  webhookUrl: string,
  title: string,
  body: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = validateOptionalWebhookUrl(webhookUrl, "Feishu webhook URL");
  const text = `${title}\n\n${body}`.slice(0, 3500);
  const resp = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      msg_type: "text",
      content: { text },
    }),
  });
  if (!resp.ok) {
    throw new Error(`Feishu HTTP ${resp.status}`);
  }
}

export async function sendGenericWebhookNotification(
  webhookUrl: string,
  payload: NotifyPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = validateOptionalWebhookUrl(webhookUrl, "Notify webhook URL");
  const resp = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      source: payload.source,
      agent_id: payload.agentId,
      title: payload.title.slice(0, 200),
      body: payload.body.slice(0, 3500),
      // Also populate `content` & `text` for drop-in Discord / Slack / ntfy compatibility.
      content: `**${payload.title}**\n${payload.body}`.slice(0, 1900),
      text: `${payload.title}\n\n${payload.body}`.slice(0, 3500),
      ts: Date.now(),
    }),
  });
  if (!resp.ok) {
    throw new Error(`Webhook HTTP ${resp.status}`);
  }
}

export async function dispatchNotifications(
  channels: NotifyChannelsConfig,
  payload: NotifyPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<NotifyDispatchResult> {
  const sent: string[] = [];
  const failed: Array<{ channel: string; error: string }> = [];
  const tasks: Array<Promise<void>> = [];

  if (channels.telegramBotToken && channels.telegramChatId) {
    tasks.push(
      (async () => {
        const ok = await sendTelegramMessage(
          channels.telegramBotToken!,
          channels.telegramChatId!,
          `${payload.title}\n\n${payload.body}`,
        );
        if (ok) sent.push("telegram");
        else failed.push({ channel: "telegram", error: "Telegram sendMessage failed" });
      })(),
    );
  }

  if (channels.barkUrl?.trim()) {
    tasks.push(
      sendBarkNotification(channels.barkUrl, payload.title, payload.body, fetchImpl)
        .then(() => { sent.push("bark"); })
        .catch((err) => { failed.push({ channel: "bark", error: err instanceof Error ? err.message : String(err) }); }),
    );
  }

  if (channels.feishuWebhookUrl?.trim()) {
    tasks.push(
      sendFeishuNotification(channels.feishuWebhookUrl, payload.title, payload.body, fetchImpl)
        .then(() => { sent.push("feishu"); })
        .catch((err) => { failed.push({ channel: "feishu", error: err instanceof Error ? err.message : String(err) }); }),
    );
  }

  if (channels.notifyWebhookUrl?.trim()) {
    tasks.push(
      sendGenericWebhookNotification(channels.notifyWebhookUrl, payload, fetchImpl)
        .then(() => { sent.push("webhook"); })
        .catch((err) => { failed.push({ channel: "webhook", error: err instanceof Error ? err.message : String(err) }); }),
    );
  }

  await Promise.all(tasks);
  return { sent, failed };
}

export async function verifyGitHubHmacSha256(
  rawBody: string,
  secret: string,
  signatureHeader: string,
): Promise<boolean> {
  const sig = String(signatureHeader || "").trim();
  if (!secret || !sig.startsWith("sha256=")) return false;
  const expectedHex = sig.slice(7).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedHex)) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const gotHex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  if (gotHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < gotHex.length; i++) diff |= gotHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

export function summarizeInboundWebhookPayload(eventName: string, rawBody: string): string {
  try {
    const data = JSON.parse(rawBody) as Record<string, unknown>;
    const repo = (data.repository as { full_name?: string } | undefined)?.full_name;
    const sender = (data.sender as { login?: string } | undefined)?.login;
    const action = typeof data.action === "string" ? data.action : "";

    if (repo && eventName) {
      if (eventName === "star") {
        const count = (data.repository as { stargazers_count?: number } | undefined)?.stargazers_count;
        return `GitHub star (${action || "created"}) on ${repo} by @${sender || "unknown"} (total stars: ${count ?? "?"})`;
      }
      if (eventName === "issues" && data.issue && typeof data.issue === "object") {
        const issue = data.issue as { number?: number; title?: string; html_url?: string; body?: string };
        return `GitHub issue ${action} on ${repo} #${issue.number}: ${issue.title || ""}\nAuthor: @${sender || "unknown"}\nURL: ${issue.html_url || ""}\n\n${String(issue.body || "").slice(0, 1500)}`;
      }
      if (eventName === "pull_request" && data.pull_request && typeof data.pull_request === "object") {
        const pr = data.pull_request as { number?: number; title?: string; html_url?: string; body?: string };
        return `GitHub PR ${action} on ${repo} #${pr.number}: ${pr.title || ""}\nAuthor: @${sender || "unknown"}\nURL: ${pr.html_url || ""}\n\n${String(pr.body || "").slice(0, 1500)}`;
      }
      if (eventName === "release" && data.release && typeof data.release === "object") {
        const rel = data.release as { tag_name?: string; name?: string; html_url?: string; body?: string };
        return `GitHub release ${action} on ${repo}: ${rel.tag_name || ""} ${rel.name || ""}\nURL: ${rel.html_url || ""}\n\n${String(rel.body || "").slice(0, 1500)}`;
      }
      if (eventName === "push") {
        const ref = String(data.ref || "");
        const commits = Array.isArray(data.commits) ? data.commits.length : 0;
        return `GitHub push to ${repo} (${ref}) by @${sender || "unknown"}: ${commits} commit(s)`;
      }
    }
    return JSON.stringify(data, null, 2).slice(0, 4000);
  } catch {
    return rawBody.slice(0, 4000);
  }
}

export function expandWebhookPrompt(template: string, eventName: string, payloadSummary: string): string {
  const base = template.trim() || "Summarize this incoming webhook event ({{event}}) and extract key action items:\n\n{{payload}}";
  if (base.includes("{{payload}}") || base.includes("{{event}}")) {
    return base
      .replaceAll("{{event}}", eventName || "webhook")
      .replaceAll("{{payload}}", payloadSummary);
  }
  return `${base}\n\n[Event: ${eventName || "webhook"}]\n${payloadSummary}`;
}
