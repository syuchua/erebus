# EREBUS

> **Zero-VPS Autonomous Personal Agent on the Edge.**  
> Powered by [`zpi-core.wasm`](https://github.com/syuchua/zpi) (Zig 0.17, `0 host imports`, ~143 KiB gzip) + Cloudflare Workers & SQLite Durable Objects.

Erebus lives permanently inside a single per-user **Cloudflare Durable Object**:
- **Hibernating WASM Soul**: Boots `zpi-core.wasm` in `< 1 ms`, restores full conversation history + pure-Zig BM25 `ctx_N` indexes via `importState()`, runs multi-step tool turns, persists via `exportState()`, and hibernates at near-\$0 idle cost.
- **SQLite Long-Term Memory**: Cross-session memories (`memory_save` / `memory_search` / `memory_delete`) stored directly inside DO SQLite.
- **Self-Scheduling Alarms**: Erebus can schedule one-shot reminders or recurring patrols (`schedule_create` / `schedule_list` / `schedule_delete`) backed by Durable Object `alarm()` and automatically push results to Telegram.
- **Bidirectional MCP**:
  - **Outbound (`ZpiMcpClient`)**: Dynamically mount remote Streamable HTTP MCP servers — including your own laptop via `zpi mcp serve --http --allow-playground --trust-proxy` over Cloudflare Tunnel or Tailscale Funnel.
  - **Inbound (`ZpiMcpServer`)**: Exposes `/mcp` (Bearer-protected) so Claude, ChatGPT, or local `zpi` can query Erebus's memory, schedules, or delegate tasks.
- **Multi-Channel Entry**: Dark cyber **Web PWA** (desktop & mobile) + **Telegram Bot Webhook** sharing the exact same agent brain.

## Quickstart (Local)

```bash
npm install
npm run dev
```

Open the printed local URL, set an optional `EREBUS_TOKEN` in `.dev.vars` (or leave unset for local dev mode), configure your model provider/endpoint/API key in the **Config** tab, and start chatting.

## Production Secrets (Cloudflare)

Create a `.secrets` file (never commit it) and deploy via `cf`:

```bash
cat <<'EOF' > .secrets
EREBUS_TOKEN=your-long-random-access-token
TELEGRAM_BOT_TOKEN=optional-telegram-bot-token
TELEGRAM_WEBHOOK_SECRET=optional-webhook-secret
TELEGRAM_ALLOWED_CHAT_ID=optional-numeric-chat-id
EOF

npm run deploy -- --secrets-file .secrets
```

Or bind your Telegram Webhook once deployed:
```bash
curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://<your-worker>.workers.dev/telegram/webhook","secret_token":"<TELEGRAM_WEBHOOK_SECRET>"}'
```

## License

MIT
