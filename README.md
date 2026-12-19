# EREBUS

> **Zero-VPS Autonomous Personal Agent on the Edge.**  
> Powered by [`zpi-core.wasm`](https://github.com/syuchua/zpi) (Zig 0.17, `0 host imports`, ~143 KiB gzip) + Cloudflare Workers & SQLite Durable Objects.

Erebus lives inside isolated per-shard **Cloudflare Durable Objects** (`primary`, `work`, `research`, or any custom shard):
- **Hibernating WASM Soul**: Boots `zpi-core.wasm` in `< 1 ms`, restores full conversation history + pure-Zig BM25 `ctx_N` indexes via `importState()`, runs multi-step tool turns, persists via `exportState()`, and hibernates at near-\$0 idle cost.
- **Restrained Dark Cyber UI (~18 KiB gzip, zero frameworks)**:
  - **`/` Chat View**: Centered conversation stream, floating composer, ultra-slim tmux status bar (`DO` shard, live state `IDLE → WAKING_DO → THINKING → TOOL_CALL`, Cloudflare Edge PoP & latency, `WS` link), single-line collapsible terminal tool logs, `/` slash-command autocomplete, and global `⌘K` command palette.
  - **`/admin` Control Plane**: `Soul / Prompt` (3 built-in presets including `EREBUS // BLACKWALL`, revision history rollback, and custom SQLite `/command` templates), `Models & Keys`, `Alarms / Cron` (with manual `Run Now`), `Storage Inspector` (SQLite memories + edge activity), and `MCP Links`.
  - **Blackwall Gate**: Unauthenticated visitors see a pure monochrome terminal screen (`[BLACKWALL] ACCESS DENIED. NO ACTIVE DAEMON.`) with HttpOnly session cookie unlock (and optional Cloudflare Access support via `CF_ACCESS_TRUST_HEADER=true`).
- **Unified Slash Command Engine**: Shared across Web PWA and Telegram (`/status`, `/cost`, `/soul`, `/model`, `/thinking`, `/remember`, `/memory`, `/forget`, `/search`, `/alarm`, `/alarms`, `/run`, `/mcp`, `/rewind`, `/compact`, `/reset`, `/agent`, `/admin`, plus custom SQLite commands).
- **WebSocket Hibernation API**: Zero-idle-cost real-time push from the Durable Object to open browser tabs for live state transitions and autonomous `alarm()` notifications.
- **Bidirectional MCP**:
  - **Outbound (`ZpiMcpClient`)**: Dynamically mount remote Streamable HTTP MCP servers — including your own laptop via `zpi mcp serve --http --allow-playground --trust-proxy` over Cloudflare Tunnel or Tailscale Funnel.
  - **Inbound (`ZpiMcpServer`)**: Exposes `/mcp` (Bearer-protected) so Claude, ChatGPT, or local `zpi` can query Erebus's memory, schedules, or delegate tasks.

## Quickstart (Local)

```bash
npm install
npm run dev
```

Open the printed local URL, configure your model provider/endpoint/API key in **`/admin` → Models & Keys**, and start chatting (or try `/status`, `/soul`, `⌘K`, and `/?blackwall=1`).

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
