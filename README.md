# EREBUS

> **Zero-VPS Autonomous Personal Agent on the Edge.**  
> Powered by [`zpi-core.wasm`](https://github.com/syuchua/zpi) (Zig 0.17, `0 host imports`, ~143 KiB gzip) + Cloudflare Workers & SQLite Durable Objects.

<p align="center">
  <img src="assets/chat-view.png" alt="Erebus minimal dark chat interface with tmux status bar and slash command autocomplete" width="100%" />
</p>

| Control Plane (`/admin` · Soul & Prompt) | Global Command Palette (`⌘K`) | Blackwall Access Gate |
| :---: | :---: | :---: |
| <img src="assets/admin-soul.png" alt="Admin Soul & Prompt control plane with presets and revision history" /> | <img src="assets/palette-cmdk.png" alt="Global Cmd+K command palette for DO shard switching and quick navigation" /> | <img src="assets/blackwall-gate.png" alt="Blackwall unauthenticated access gate on Cloudflare Edge" /> |

Erebus lives inside isolated per-shard **Cloudflare Durable Objects** (`primary`, `work`, `research`, or any custom shard):
- **Hibernating WASM Soul**: Boots `zpi-core.wasm` in `< 5 ms`, restores full conversation history + pure-Zig BM25 `ctx_N` indexes via `importState()`, runs multi-step tool turns, persists via `exportState()`, and hibernates at near-\$0 idle cost.
- **Squeezing Cloudflare's Free Tier**:
  - **Workers + Static Assets**: Zero-framework dark cyber PWA (~23.5 KiB gzip) + edge routing.
  - **SQLite Durable Objects + Alarms + WebSocket Hibernation**: Persistent per-shard state, autonomous self-waking cron, and zero-idle-cost real-time push.
  - **Workers AI (`AI` binding)**: Uses free Neurons strictly where Workers AI excels — `@cf/openai/whisper-large-v3-turbo` for Telegram voice notes & Web PWA microphone transcription (`/api/transcribe`), plus `@cf/baai/bge-m3` multilingual embeddings stored in DO SQLite for **hybrid BM25 + semantic cosine memory search**.
  - **Cloudflare Email Routing (`email()` Worker)**: Gives Erebus an autonomous custom-domain inbox (`erebus@yourdomain`, with `+shard` routing like `erebus+work@yourdomain`), zero-dependency RFC 2822/MIME parser, auto-triage summaries, and `/inbox` + `email_list`/`email_read` tools.
  - **Cloudflare Browser Run (`BROWSER`) + R2 (`EREBUS_R2`) + Zig `edge-shell.wasm` (7.9 KiB)**: Headless Chromium CDP automation with durable eviction-safe cleanup, plus a restricted Zig WASM edge shell mounted onto `/workspace` (DO SQLite) and `/r2` (R2).
  - **Cloudflare AI Gateway**: Optional free proxy URL & `cf-aig-authorization` header for LLM caching, analytics, and rate limits across OpenAI, Anthropic, and Gemini.
  - **QuickJS-WASM Pre-LLM Alarm Hooks (`quickjs.wasm`)**: Runs sandboxed user/agent-authored ES2023 JS (`ctx.fetch`, `ctx.fetchJson`, `ctx.sha256`, `ctx.state.get/set`) before waking the LLM — returns `{ action: "skip" }` or `{ action: "notify" }` at **0 LLM tokens** when nothing changed.
  - **Authenticated WebRTC Remote Desktop & Control (`/remote`)**: Durable Object WebSocket Hibernation signaling + Cloudflare Realtime TURN (**1,000 GB/mo free egress**) for low-latency P2P/TURN desktop streaming, OS-level mouse/keyboard/touch control via an optional 0%-idle-CPU unattended native `host/` daemon (macOS/Windows/Linux), live 720p–4K bitrate switching, and encrypted DataChannel clipboard sync behind Blackwall Gate.
- **Restrained Dark Cyber UI (~23.5 KiB gzip, zero frameworks)**:
  - **`/` Chat View**: Centered conversation stream, floating composer with Workers AI Whisper mic input, ultra-slim tmux status bar (`DO` shard, live state `IDLE → WAKING_DO → THINKING → TOOL_CALL`, Cloudflare Edge PoP & latency, `WS` link), single-line collapsible terminal tool logs, `/` slash-command autocomplete, and global `⌘K` command palette.
  - **`/admin` Control Plane**: `Soul / Prompt` (3 built-in presets including `EREBUS // BLACKWALL`, revision history rollback, and custom SQLite `/command` templates), `Models & Keys` (with live CF Edge Stack lights + AI Gateway + Browser/Shell controls + configurable Max Output Tokens), `Alarms / Cron` (QuickJS-WASM pre-LLM hook templates, `Dry Run Hook (0 Token)`, and manual `Run Now`), `Storage & Inbox` (hybrid semantic SQLite memories + BGE-M3 re-index + Edge Email Inbox + activity log), and `MCP & Bridges` (Outbound MCP, Inbound OAuth 2.1, Outbound Push Channels for Bark/Feishu/Generic Webhook, Inbound `/hooks/:id` GitHub/custom webhooks, and Cloudflare TURN config).
  - **Blackwall Gate**: Unauthenticated visitors see a pure monochrome terminal screen (`[BLACKWALL] ACCESS DENIED. NO ACTIVE DAEMON.`) with `HttpOnly` session cookie unlock (and optional Cloudflare Access support via `CF_ACCESS_TRUST_HEADER=true`).
- **Unified Slash Command Engine**: Shared across Web PWA and Telegram (`/status`, `/cost`, `/soul`, `/model`, `/thinking`, `/remember`, `/memory`, `/forget`, `/search`, `/inbox`, `/notify`, `/alarm`, `/alarms`, `/run`, `/mcp`, `/rewind`, `/compact`, `/reset`, `/agent`, `/admin`, plus custom SQLite commands).
- **Multi-Channel Push & Event Webhooks**:
  - **Outbound Push**: Fan out alarm, email-triage, and webhook alerts to **Telegram**, **Bark (iOS)**, **Feishu / Lark Bot**, and **Generic Webhooks** (Discord/Slack/ntfy) — plus a built-in `notify_send` agent tool.
  - **Inbound Event Webhooks (`POST /hooks/:id`)**: Supports GitHub `X-Hub-Signature-256` HMAC verification (stars, issues, PRs, releases, pushes) and Bearer/header secrets for custom triggers.
- **Bidirectional MCP**:
  - **Outbound (`ZpiMcpClient`)**: Dynamically mount remote Streamable HTTP MCP servers — including your own laptop via `zpi mcp serve --http --trust-proxy` over Tailscale Funnel or Cloudflare Tunnel.
  - **Inbound (`ZpiMcpServer`)**: Exposes `/mcp` (OAuth 2.1 PKCE + Dynamic Client Registration & Bearer) so Gemini Web, Claude Web, ChatGPT, or local `zpi` can query Erebus's memory, inbox, schedules, or delegate tasks.

---

## 1. Local Development

Requires **Node.js 22.18+** and **Zig 0.17.0**. Zig builds the restricted `edge_sh` WASM module during local dev, test, build, and deploy hooks.

```bash
git clone https://github.com/syuchua/erebus.git
cd erebus
npm install
npm run dev
```

`predev` / `prebuild` automatically downloads `zpi-core.wasm` from `syuchua/zpi` GitHub Releases and verifies its SHA-256 checksum (or copies from a sibling `../zpi` checkout if present), then builds `edge-shell.wasm` with Zig.

The restricted Shell is disabled by default. Browser tools default to Cloudflare Browser Run when the `BROWSER` binding is available, and can be disabled in **`/admin` → Models & Keys**. For a real Browser Run smoke test without deploying, start local dev with `EREBUS_REMOTE_BINDINGS=true npm run dev` while logged in with `cf auth login`. This connects the local Worker to your Cloudflare Browser Run account and uses its quota. For R2-backed paths, create a bucket and set `EREBUS_R2_BUCKET` in the build environment before running `npm run dev` or deploying. The same remote-dev flag connects that R2 binding to the named real bucket, so shell writes affect that bucket. Choose **Custom page-level CDP** to use a compatible public page-level CDP endpoint. Set `CDP_WS_URL` as a Worker secret for query-token credentials, or enter a credential-free `wss://` endpoint in `/admin`. Admin-entered endpoints are persisted in that agent's DO SQLite, though excluded from public status responses. Browser Run creates one session per agent turn and closes it at turn end. Cloudflare Browser Run navigation/snapshot and the DO-to-R2 write/read path passed a live Worker smoke test on 2026-12-20. Local Vite remote bindings timed out for these two paths, so the live test used the deployed Worker. The smoke object was deleted and Shell was returned to disabled state.

Open the printed local URL, configure your model provider/endpoint/API key in **`/admin` → Models & Keys**, and start chatting (try `/status`, `/soul`, `⌘K`, or `/?blackwall=1`).

---

## 2. Deploy to Cloudflare (CLI)

First sign in to Cloudflare (`npx cf auth login`), then create a local `.secrets` JSON file (gitignored, never commit it):

```bash
cat <<'EOF' > .secrets
{
  "EREBUS_TOKEN": "replace-with-a-long-random-access-key"
}
EOF
chmod 600 .secrets

# Deploy to *.workers.dev:
npm run deploy -- --secrets-file .secrets

# Or bind a custom domain on your Cloudflare zone (recommended):
EREBUS_DOMAIN=erebus.example.com npm run deploy -- --secrets-file .secrets
```

> **Tip**: Using a custom domain (`EREBUS_DOMAIN=erebus.example.com`) is strongly recommended for production stability, WebSockets, and custom cookies.

---

## 3. One-Click Deploy via GitHub Actions

This repository includes two workflows:
- **`.github/workflows/ci.yml`**: Sets up Zig 0.17.0 and automatically runs `sync:core` → `tsc --noEmit` → `npm test` → `cf build` on every push and PR.
- **`.github/workflows/deploy.yml`**: Manual **Deploy to Cloudflare** button (**Actions → Deploy to Cloudflare → Run workflow**) that runs the full check & build pipeline and deploys automatically via `cf deploy --prebuilt --force`.

### Required GitHub Secrets & Optional Variables

Go to **Repository → Settings → Secrets and variables → Actions**:

| Kind | Name | Required | Description |
| :--- | :--- | :---: | :--- |
| **Secret** | `CLOUDFLARE_API_TOKEN` | **Yes** | Cloudflare API token with **Workers Scripts: Edit**, **Workers Routes / Custom Domains: Edit** (if using a custom domain), and **Account Settings: Read**. |
| **Secret** | `CLOUDFLARE_ACCOUNT_ID` | Optional | Set if your API token has access to multiple Cloudflare accounts. |
| **Secret** | `EREBUS_TOKEN` | Recommended | Operator access key enabling the **Blackwall Gate**, `/api/*` auth, and `/mcp` Bearer auth. If omitted on subsequent deploys, existing Worker secrets are preserved. |
| **Variable** | `EREBUS_DOMAIN` | Optional | Default custom domain to bind (e.g. `erebus.example.com`). Can also be overridden per run in the workflow dispatch dialog. |
| **Variable** | `EREBUS_R2_BUCKET` | Optional | Existing R2 bucket name for `/r2` shell paths. The workflow adds the binding at build time. |
| **Secret** | `CDP_WS_URL` | Optional | Page-level custom CDP WebSocket endpoint when selecting the custom browser provider. |
| **Secret** | `TELEGRAM_BOT_TOKEN` | Optional | Telegram Bot token for `/telegram/webhook` chat & alarm pushes. |
| **Secret** | `TELEGRAM_WEBHOOK_SECRET` | Optional | Secret header verified on `X-Telegram-Bot-Api-Secret-Token`. |
| **Secret** | `TELEGRAM_ALLOWED_CHAT_ID` | Optional | Restrict Telegram Bot replies and alarm alerts to a single numeric chat ID. |
| **Secret** | `AI_GATEWAY_URL` | Optional | Default Cloudflare AI Gateway base URL (`https://gateway.ai.cloudflare.com/v1/{account}/{gateway}`). Can also be set in `/admin`. |
| **Secret** | `AI_GATEWAY_TOKEN` | Optional | Optional `cf-aig-authorization` token for Authenticated AI Gateway. |
| **Secret** | `EMAIL_ALLOWED_SENDERS` | Optional | Comma-separated allowlist for Email Routing Worker (e.g. `me@gmail.com,@yourdomain.com`). Empty allows all senders routed by your CF rule. |
| **Secret** | `EMAIL_FORWARD_TO` | Optional | Optional verified destination email address to also receive a forwarded copy of inbound emails. |
| **Secret** | `CF_TURN_KEY_ID` | Optional | Cloudflare Realtime TURN Key UID (`uid` from `npx cf realtime turn keys create --name "erebus-remote"`) for 1,000 GB/mo free WebRTC NAT relay on `/remote`. Can also be set in `/admin → MCP & Bridges`. |
| **Secret** | `CF_TURN_API_TOKEN` | Optional | Cloudflare Realtime TURN Key secret (`secret` from `npx cf realtime turn keys create`) paired with `CF_TURN_KEY_ID`. |
| **Secret** | `CF_ACCESS_TRUST_HEADER` | Optional | Set to `true` only if protecting `/` and `/admin` behind Cloudflare Access Zero Trust. |

Once `CLOUDFLARE_API_TOKEN` (and optionally `EREBUS_TOKEN` / `EREBUS_DOMAIN`) are configured:
1. Open the **Actions** tab on GitHub.
2. Select **Deploy to Cloudflare** in the left sidebar.
3. Click **Run workflow** (optionally typing a custom domain or `zpi-core` tag).

---

## 4. Connect Your Local Machine via MCP (Tailscale Funnel / Cloudflare Tunnel)

Because Erebus runs on Cloudflare's global edge, it cannot directly reach `http://127.0.0.1:3927/mcp` (Cloudflare blocks direct IP/loopback outbound fetches with `error code: 1003`). Expose your local `zpi mcp serve` over HTTPS with `--trust-proxy` and `--token`:

```bash
# 1. Start local Zpi MCP bridge (with OS Seatbelt/Landlock sandbox enabled)
zpi mcp serve --http --port 3927 --token "your-mcp-secret" --trust-proxy --allow-playground

# 2a. Expose via Tailscale Funnel (persistent HTTPS hostname):
tailscale funnel 3927
# -> https://<your-machine>.<tailnet>.ts.net

# 2b. Or expose via Cloudflare Quick Tunnel (instant temporary HTTPS hostname):
cloudflared tunnel --url http://127.0.0.1:3927
# -> https://<random>.trycloudflare.com
```

Then open **`/admin` → MCP Links**, add `https://<your-tunnel-host>/mcp` + the same Bearer token, and click **Probe**.

### Connect Gemini Web / Claude Web / ChatGPT to Erebus (Inbound MCP OAuth 2.1)

Erebus ships with a built-in single-user **OAuth 2.1 + PKCE + Dynamic Client Registration** layer (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`):

1. In **Gemini (`gemini.google.com` → Connected Apps → Add a custom app)**, **Claude Web**, or **ChatGPT Connectors**, enter your remote MCP URL directly: `https://<your-erebus-domain>/mcp`.
2. Choose **OAuth** (Dynamic Client Registration works automatically — no manual Client ID/Secret needed).
3. Approve the link on Erebus's **Blackwall Authorization screen** using your `EREBUS_TOKEN` (or 1-click if already unlocked via cookie).
4. Manage or revoke connected OAuth apps anytime in **`/admin` → MCP Links**, or inspect and test the `/mcp` tools online via [Glama MCP Directory](https://glama.ai/mcp/servers/syuchua/erebus) & [MCP Inspector](https://glama.ai/mcp/inspector).
5. **Local stdio MCP clients (Claude Desktop, Cursor, Windsurf)**: run the zero-dependency bridge `EREBUS_URL=https://<your-erebus-domain> EREBUS_TOKEN=<EREBUS_TOKEN> node scripts/mcp-stdio.mjs`.

[![syuchua/erebus MCP server](https://glama.ai/mcp/servers/syuchua/erebus/badges/score.svg)](https://glama.ai/mcp/servers/syuchua/erebus)

---

## 5. Optional Telegram Bot Webhook

After deployment, bind your Telegram bot to `/telegram/webhook`:

```bash
curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://<your-erebus-domain>/telegram/webhook","secret_token":"<TELEGRAM_WEBHOOK_SECRET>"}'
```

Telegram shares the exact same Durable Object session, SQLite memory vault, alarms, and unified `/slash` commands (including `/stop` to cancel long-running turns) as the Web UI — replies run durably inside DO `alarm()` slices with live progress cards, automatic Markdown→HTML rich formatting, and voice notes transcribed at the edge via **Cloudflare Workers AI (`@cf/openai/whisper-large-v3-turbo`)**.

---

## 6. Optional WebRTC Remote Desktop, Mouse/Keyboard Control & Unattended Host (`/remote`)

Open `https://<your-erebus-domain>/remote` (protected by Blackwall Gate) for low-latency P2P / TURN remote desktop & encrypted clipboard sync:

- **Zero-install browser mode**: click **Share Screen (Host)** on your computer and **Watch Room (Viewer)** from your phone or laptop (supports live 720p/1080p/1440p/4K bitrate switching and pointer laser preview).
- **24/7 Unattended Native Host + OS Mouse & Keyboard (`host/`)**: browsers cannot inject OS-level mouse/keyboard events or stay alive headless. Run the lightweight native Host daemon (`host/`, using FFmpeg hardware H.264 + `werift` pure-JS WebRTC + native macOS CoreGraphics / Windows Win32 / Linux `xdotool` input) with **0% idle CPU** when no Viewer is connected:

```bash
# Prerequisites on Host machine: Node.js 22+ and FFmpeg
#   macOS:   brew install ffmpeg   (uses Apple Silicon h264_videotoolbox hardware encoder + Swift CoreGraphics input)
#   Windows: winget install Gyan.FFmpeg   (uses gdigrab + libx264 + built-in Win32 SendInput)
#   Linux:   sudo apt install ffmpeg xdotool   (uses x11grab + libx264 + xdotool)

# Install host dependencies and start unattended Host (auto-reads .secrets if present)
npm --prefix host install
EREBUS_URL=https://<your-erebus-domain> EREBUS_TOKEN=<EREBUS_TOKEN> EREBUS_ROOM=desktop npm --prefix host start

# Or install as a macOS background LaunchAgent (auto-starts on login, 0% idle CPU)
./host/install-launchd.sh --url https://<your-erebus-domain> --room desktop
# Uninstall LaunchAgent anytime:
./host/install-launchd.sh --uninstall
```

#### macOS Unattended Permissions (`launchd`)

When running under macOS `launchd`, macOS TCC attributes screen-capture (`ffmpeg`) and mouse/keyboard injection (`erebus-input-macos`) permissions to the parent **`node`** binary:

1. Open the Accessibility / Device Control permission pane directly:
   ```bash
   open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
   ```
   *(Named **Accessibility / 辅助功能** on older macOS, or **Device Control & Data Access / 设备控制和数据访问** on macOS 27+.)*
2. Click **`+`**, press `⌘⇧G`, and add your `node` binary path (printed by `which node`, e.g. `/Users/<you>/.nvm/versions/node/.../bin/node`), then enable the toggle. *(If your macOS version has a separate **Screen Recording** pane, enable the same `node` binary there too.)*
3. Restart the background Host and verify `trusted=true`:
   ```bash
   launchctl kickstart -k "gui/$(id -u)/me.yuchu.erebus.remote-host"
   tail -n 6 ~/Library/Logs/erebus-remote-host/stdout.log
   ```

> **Multi-machine tip**: Run `host/` on multiple computers with different `--room` slugs (e.g. `--room macmini` and `--room winpc`). All active hosts appear as one-tap pills in `/remote`.

In `/remote` Viewer, connecting to an unattended Host automatically engages **🖱 Control: ON** for mouse, drag, scroll, keyboard, fullscreen, mobile touch gestures (tap = click, long-press = right-click, 2-finger = scroll), quick hotkeys (`⌘Space`, `⌘C`, `⌘V`, `Alt+Tab`), Unicode/CJK text injection, and live Viewer→Host stream quality switching (`720p 1.2Mbps` for mobile 5G over TURN ↔ `1440p/4K` on LAN).

Direct P2P works out of the box via STUN. To enable Cloudflare's **1,000 GB/month free TURN NAT relay** for strict firewalls/mobile networks, create a key in one command:

```bash
npx cf realtime turn keys create --name "erebus-remote"
```

Put the returned `uid` into `CF_TURN_KEY_ID` and `secret` into `CF_TURN_API_TOKEN` (either in **`/admin` → MCP & Bridges → WebRTC Remote Relay**, `.secrets`, or GitHub Actions Secrets).

---

## 7. Optional Autonomous Email Inbox (Cloudflare Email Routing)

Erebus exports a native Cloudflare `email()` handler with zero external MIME dependencies:

1. Enable **Email Routing** on your Cloudflare zone (**Dashboard → Email → Email Routing**).
2. Create a Routing Rule sending `erebus@yourdomain.com` (or catch-all / `erebus+work@yourdomain.com` to target the `work` DO shard) to the **`erebus`** Worker.
3. Incoming emails are parsed, stored in DO SQLite, automatically summarized/triaged by Erebus (extracting verification codes, deadlines, or long-term memories), and pushed to your configured **Telegram / Bark / Feishu / Webhook** channels.
4. Query received emails anytime via `/inbox`, `/admin → Storage & Inbox`, or natural chat ("check my latest email for the login code").

## Community

- [LINUX DO](https://linux.do) — shared & discussed with the LINUX DO community

## License

MIT
