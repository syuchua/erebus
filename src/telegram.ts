/**
 * Lightweight zero-dependency Telegram Bot API client for Erebus.
 */

export async function sendTelegramMessage(
  botToken: string,
  chatId: string | number,
  text: string,
  { replyToMessageId }: { replyToMessageId?: number } = {},
): Promise<boolean> {
  if (!botToken || !chatId) return false;
  // Telegram caps messages at 4096 UTF-16 code units; chunk cleanly if longer.
  const chunks: string[] = [];
  let rest = String(text || "(empty response)");
  while (rest.length > 0) {
    if (rest.length <= 3900) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf("\n", 3900);
    if (cut < 1000) cut = 3900;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }

  let ok = true;
  for (let i = 0; i < chunks.length; i++) {
    const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunks[i],
        disable_web_page_preview: true,
        ...(i === 0 && replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      }),
    }).catch(() => null);
    if (!resp || !resp.ok) ok = false;
  }
  return ok;
}

export async function sendTelegramChatAction(
  botToken: string,
  chatId: string | number,
  action: "typing" = "typing",
): Promise<void> {
  if (!botToken || !chatId) return;
  await fetch(`https://api.telegram.org/bot${botToken}/sendChatAction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action }),
  }).catch(() => {});
}
