const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// State & Persistence
// ---------------------------------------------------------------------------

const STORAGE_AGENT_KEY = "erebus_agent_id";
const STORAGE_SHARDS_KEY = "erebus_known_shards";
const STORAGE_TOKEN_KEY = "erebus_token";

function loadKnownShards() {
  try {
    const arr = JSON.parse(localStorage.getItem(STORAGE_SHARDS_KEY) || "[]");
    const set = new Set(["primary", "work", "research", ...(Array.isArray(arr) ? arr : [])]);
    return [...set];
  } catch {
    return ["primary", "work", "research"];
  }
}

function saveKnownShard(slug) {
  const list = loadKnownShards();
  if (!list.includes(slug)) {
    list.push(slug);
    localStorage.setItem(STORAGE_SHARDS_KEY, JSON.stringify(list.slice(0, 16)));
  }
}

let activeAgentId = localStorage.getItem(STORAGE_AGENT_KEY) || "primary";
let activeRoute = location.pathname.startsWith("/admin") ? "/admin" : "/";
let activeAdminTab = "soul";
let authToken = localStorage.getItem(STORAGE_TOKEN_KEY) || "";
let activeAbort = null;
let statusCache = null;
let slashCommands = [];
let soulCache = { presets: [], revisions: [], current_preset: "blackwall", current_prompt: "" };
let customCommandsCache = [];

// WebSocket state
let ws = null;
let wsReconnectTimer = null;
let wsPingTimer = null;

// Slash autocomplete state
let slashMatches = [];
let slashIndex = 0;

// Command palette state
let paletteItems = [];
let paletteIndex = 0;

// ---------------------------------------------------------------------------
// Helpers & Safe DOM Markdown
// ---------------------------------------------------------------------------

let toastTimer = null;
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2800);
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

function fmtTime(ts) {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString([], {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(ts);
  }
}

function apiHeaders(extra = {}) {
  const h = { "X-Erebus-Agent": activeAgentId, ...extra };
  if (authToken) h.Authorization = `Bearer ${authToken}`;
  return h;
}

async function apiJson(path, opts = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...opts,
    headers: apiHeaders({
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers || {}),
    }),
  });
  if (res.status === 401) {
    openAuthModal();
    throw new Error("Unauthorized — enter operator access key");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function appendInline(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = tok.slice(2, -2);
      parent.appendChild(strong);
    } else {
      const lm = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(tok);
      if (lm) {
        const a = document.createElement("a");
        a.textContent = lm[1];
        a.href = lm[2];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    }
    last = re.lastIndex;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function renderMarkdown(container, src) {
  container.textContent = "";
  const text = String(src || "");
  if (!text) return;
  const parts = text.split(/```/);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const raw = parts[i];
      const nl = raw.indexOf("\n");
      const codeBody = nl === -1 ? raw : raw.slice(nl + 1);
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeBody.replace(/\n$/, "");
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }
    const blocks = parts[i].split(/\n{2,}/);
    for (const blk of blocks) {
      const trimmed = blk.trim();
      if (!trimmed) continue;
      const lines = trimmed.split("\n");
      if (lines.every((l) => /^[-*]\s+/.test(l.trim()))) {
        const ul = document.createElement("ul");
        for (const l of lines) {
          const li = document.createElement("li");
          appendInline(li, l.trim().replace(/^[-*]\s+/, ""));
          ul.appendChild(li);
        }
        container.appendChild(ul);
      } else if (/^#{1,3}\s+/.test(trimmed) && lines.length === 1) {
        const h = document.createElement("h3");
        appendInline(h, trimmed.replace(/^#{1,3}\s+/, ""));
        container.appendChild(h);
      } else {
        const p = document.createElement("p");
        lines.forEach((line, idx) => {
          if (idx > 0) p.appendChild(document.createElement("br"));
          appendInline(p, line);
        });
        container.appendChild(p);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Live Status Bar & Hibernatable WebSocket
// ---------------------------------------------------------------------------

function setRunIndicator(state, detail = "") {
  const wrap = $("stateWrap");
  const dot = $("stateDot");
  const txt = $("stateText");
  const clean = state || "IDLE";
  txt.textContent = detail ? `${clean} · ${detail.slice(0, 22)}` : clean;
  const active = clean !== "IDLE";
  wrap.classList.toggle("active", active);
  dot.className = active ? "dot busy" : "dot ok";
}

function setWsIndicator(connected) {
  const dot = $("wsDot");
  dot.className = connected ? "dot sm ok" : "dot sm";
}

function connectWebSocket() {
  clearTimeout(wsReconnectTimer);
  clearInterval(wsPingTimer);
  if (ws) {
    try {
      ws.onclose = null;
      ws.close();
    } catch {}
    ws = null;
  }

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/api/ws?agent=${encodeURIComponent(activeAgentId)}`;

  try {
    const sock = new WebSocket(url);
    ws = sock;

    sock.onopen = () => {
      setWsIndicator(true);
      wsPingTimer = setInterval(() => {
        if (sock.readyState === WebSocket.OPEN) {
          try {
            sock.send("ping");
          } catch {}
        }
      }, 45_000);
    };

    sock.onmessage = (ev) => {
      if (ev.data === "pong") return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === "hello" || msg.type === "state") {
        setRunIndicator(msg.state || "IDLE", msg.detail || "");
      } else if (msg.type === "alarm_fired") {
        appendAlarmMessage(msg.name || "Scheduled Alarm", msg.text || "", msg.error || "");
        toast(`Alarm fired: ${msg.name}`);
        void refreshStatus();
        if (activeRoute === "/admin" && activeAdminTab === "alarms") void refreshAlarms();
      } else if (msg.type === "email_received") {
        appendAlarmMessage(`Inbox · ${msg.subject || "(no subject)"}`, `From: ${msg.sender || "unknown"}\n\n${msg.summary || "(stored in Edge Inbox)"}`);
        toast(`Email received: ${msg.subject || "Inbox"}`);
        void refreshStatus();
        if (activeRoute === "/admin" && activeAdminTab === "storage") void refreshEmails();
      } else if (msg.type === "webhook_fired") {
        appendAlarmMessage(`Hook · ${msg.name || "Webhook"} (${msg.event || "event"})`, msg.text || "");
        toast(`Webhook fired: ${msg.name || "Hook"}`);
        void refreshStatus();
        if (activeRoute === "/admin" && activeAdminTab === "mcp") void refreshWebhooks();
      } else if (msg.type === "session_updated") {
        void refreshStatus();
      }
    };

    sock.onclose = () => {
      setWsIndicator(false);
      clearInterval(wsPingTimer);
      if (ws === sock) {
        wsReconnectTimer = setTimeout(connectWebSocket, 3500);
      }
    };

    sock.onerror = () => {
      setWsIndicator(false);
    };
  } catch {
    setWsIndicator(false);
  }
}

// ---------------------------------------------------------------------------
// Routing (`/` and `/admin`) & Multi-DO Shard Switching
// ---------------------------------------------------------------------------

function navigate(route, adminTab) {
  const target = route.startsWith("/admin") ? "/admin" : route.startsWith("/remote") ? "/remote" : "/";
  activeRoute = target;
  if (adminTab) activeAdminTab = adminTab;

  const nextUrl = target === "/admin" ? `/admin#${activeAdminTab}` : target;
  if (location.pathname + location.hash !== nextUrl) {
    history.pushState({ route: target, tab: activeAdminTab }, "", nextUrl);
  }
  applyRouteView();
}

function applyRouteView() {
  const isAdmin = activeRoute === "/admin";
  const isRemote = activeRoute === "/remote";
  $("viewChat").hidden = isAdmin || isRemote;
  $("viewAdmin").hidden = !isAdmin;
  if ($("viewRemote")) $("viewRemote").hidden = !isRemote;
  $("navChat").classList.toggle("active", !isAdmin && !isRemote);
  if ($("navRemote")) $("navRemote").classList.toggle("active", isRemote);
  $("navAdmin").classList.toggle("active", isAdmin);

  if (isAdmin) {
    selectAdminTab(activeAdminTab);
  } else if (isRemote) {
    void refreshRtcRooms();
  } else {
    $("promptInput").focus();
  }
}

function selectAdminTab(tab) {
  const valid = ["soul", "models", "alarms", "storage", "mcp"];
  activeAdminTab = valid.includes(tab) ? tab : "soul";
  document.querySelectorAll(".admin-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.adminTab === activeAdminTab);
  });
  valid.forEach((t) => {
    $(`pane-${t}`).hidden = t !== activeAdminTab;
  });

  if (activeAdminTab === "soul") {
    void refreshSoul();
    void refreshCommands();
  } else if (activeAdminTab === "models") {
    void refreshStatus();
  } else if (activeAdminTab === "alarms") {
    void refreshAlarms();
    void loadHookTemplates();
  } else if (activeAdminTab === "storage") {
    void refreshMemories();
    void refreshActivity();
    void refreshEmails();
  } else if (activeAdminTab === "mcp") {
    void refreshMcp();
    void refreshOAuth();
    void refreshWebhooks();
  }
}

async function switchAgentShard(slug) {
  const clean = String(slug || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
  if (!clean) return;
  activeAgentId = clean;
  localStorage.setItem(STORAGE_AGENT_KEY, clean);
  saveKnownShard(clean);
  $("statAgentId").textContent = clean;
  $("adminShardLabel").textContent = `DO:${clean}`;
  toast(`Switched to DO:${clean}`);
  connectWebSocket();
  await Promise.all([refreshStatus(), refreshMessages(), refreshCommands()]);
  if (activeRoute === "/admin") selectAdminTab(activeAdminTab);
}

// ---------------------------------------------------------------------------
// Data Refreshers
// ---------------------------------------------------------------------------

async function refreshStatus() {
  try {
    const st = await apiJson("/api/status");
    statusCache = st;

    $("statAgentId").textContent = st.agent_id || activeAgentId;
    $("adminShardLabel").textContent = `DO:${st.agent_id || activeAgentId}`;
    $("statWasm").textContent = `wasm ${st.wasm.version}`;
    $("statModel").textContent = st.config.model || "—";
    if (st.edge) {
      $("statEdge").textContent = `POP:${st.edge.colo} · ${st.edge.latency_ms}ms`;
    }
    setRunIndicator(st.state || (st.busy ? "THINKING" : "IDLE"));

    const soulLabel = (st.config.soul_preset || "blackwall").toUpperCase();
    $("composerSoul").textContent = soulLabel;
    $("soulActiveTag").textContent = soulLabel;
    const emailCount = st.counts.emails || 0;
    $("composerCounts").textContent = `${st.counts.memories} mem · ${emailCount} mail · ${st.counts.active_schedules} alarms · ${st.counts.enabled_mcp_servers} mcp`;

    // Show Mic button when Workers AI Whisper binding + browser MediaRecorder are available
    const micBtn = $("micBtn");
    if (micBtn) {
      micBtn.hidden = !(st.capabilities?.workers_ai && typeof MediaRecorder !== "undefined");
    }

    // CF Edge Stack capability pills
    const capStrip = $("cfCapsStrip");
    if (capStrip && st.capabilities) {
      capStrip.textContent = "";
      const items = [
        ["DO SQLite", true],
        ["WS Hibernation", true],
        ["Workers AI (Whisper+BGE-M3)", Boolean(st.capabilities.workers_ai)],
        ["Browser Run", Boolean(st.capabilities.browser_run)],
        ["R2 VFS", Boolean(st.capabilities.r2)],
        ["Email Worker", Boolean(st.capabilities.email_worker)],
        ["QuickJS Hooks", Boolean(st.capabilities.quickjs_hooks)],
        ["WebRTC TURN", Boolean(st.capabilities.webrtc_turn)],
        ["AI Gateway", Boolean(st.capabilities.ai_gateway)],
      ];
      for (const [label, on] of items) {
        const pill = document.createElement("span");
        pill.className = `cap-pill${on ? " on" : ""}`;
        pill.textContent = `${on ? "●" : "○"} ${label}`;
        capStrip.appendChild(pill);
      }
    }

    // Vitals in /admin -> Models
    $("vKernel").textContent = `zpi-core ${st.wasm.version}`;
    if (st.stats) {
      $("vTurns").textContent = `${st.stats.turns} / ${st.stats.messages}`;
      $("vBm25").textContent = formatBytes(st.stats.context_mode?.bytes_saved_total || 0);
      $("vCache").textContent = `${Math.round((st.stats.usage?.cache_hit_ratio || 0) * 100)}%`;
    } else {
      $("vTurns").textContent = "0 / 0";
      $("vBm25").textContent = "0 B";
      $("vCache").textContent = "0%";
    }

    // Populate model form if user isn't currently editing it
    if (document.activeElement?.closest("#cfgForm") == null) {
      $("cfgProvider").value = st.config.provider || "openai";
      $("cfgEndpoint").value = st.config.endpoint || "";
      $("cfgModel").value = st.config.model || "";
      $("cfgKeyHint").textContent = st.config.has_api_key ? `(saved: ${st.config.api_key_hint})` : "(not set)";
      $("cfgThinking").value = st.config.thinking_level || "off";
      $("cfgContext").value = st.config.context_mode || "auto";
      if ($("cfgMaxTokens")) $("cfgMaxTokens").value = String(st.config.max_tokens || 16384);
      $("cfgMaxSteps").value = String(st.config.max_steps || 64);
      $("cfgTgChat").value = st.config.telegram_chat_id || "";
      $("cfgShellEnabled").value = String(Boolean(st.config.edge_shell_enabled));
      $("cfgBrowserEnabled").value = String(Boolean(st.config.browser_enabled));
      $("cfgBrowserEvalEnabled").value = String(Boolean(st.config.browser_eval_enabled));
      $("cfgBrowserProvider").value = st.config.browser_provider || "cf-browser-run";
      $("cfgCdpHint").textContent = st.config.has_browser_cdp_ws_url ? "(saved, never returned)" : "(not set)";
      if ($("cfgAiGatewayUrl")) $("cfgAiGatewayUrl").value = st.config.ai_gateway_url || "";
      if ($("cfgAiGwTokenHint")) $("cfgAiGwTokenHint").textContent = st.config.has_ai_gateway_token ? "(saved)" : "(optional)";
      if ($("cfgSemanticMem")) $("cfgSemanticMem").value = String(st.config.semantic_memory_enabled !== false);
      if ($("cfgEmailAutoTriage")) $("cfgEmailAutoTriage").value = String(st.config.email_auto_triage !== false);
    }

    if ($("cfgBarkHint")) $("cfgBarkHint").textContent = st.config.has_bark_url ? `(saved: ${st.config.bark_url_hint})` : "(not set)";
    if ($("cfgFeishuHint")) $("cfgFeishuHint").textContent = st.config.has_feishu_webhook ? "(saved)" : "(not set)";
    if ($("cfgNotifyWebhookHint")) $("cfgNotifyWebhookHint").textContent = st.config.has_notify_webhook ? "(saved)" : "(not set)";
    if ($("cfgTurnHint")) $("cfgTurnHint").textContent = st.config.has_cf_turn ? "(Cloudflare TURN active · 1,000 GB/mo)" : "(STUN P2P only)";
    if ($("cfgTurnKeyId") && document.activeElement?.closest("#turnForm") == null) {
      $("cfgTurnKeyId").value = st.config.cf_turn_key_id || "";
    }

    $("alarmNextMeta").textContent = st.next_alarm_at ? `Next: ${fmtTime(st.next_alarm_at)}` : "Next: none";

    const mcpUrl = `${location.origin}/mcp${activeAgentId !== "primary" ? `?agent=${encodeURIComponent(activeAgentId)}` : ""}`;
    if ($("inboundMcpUrl")) $("inboundMcpUrl").textContent = `${location.origin}/mcp`;
    $("inboundMcpSnippet").textContent = JSON.stringify(
      {
        mcpServers: {
          [`erebus-${activeAgentId}`]: {
            url: mcpUrl,
            headers: st.auth_required ? { Authorization: "Bearer <EREBUS_TOKEN>" } : {},
          },
        },
      },
      null,
      2,
    );
  } catch (err) {
    setRunIndicator("IDLE");
    $("statWasm").textContent = "offline";
    console.error(err);
  }
}

async function refreshCommands() {
  try {
    const data = await apiJson("/api/commands");
    slashCommands = data.commands || [];
    customCommandsCache = data.custom || [];
    renderCustomCommands();
  } catch {}
}

function renderCustomCommands() {
  const box = $("customCmdList");
  box.textContent = "";
  if (customCommandsCache.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "No custom /commands yet.";
    box.appendChild(empty);
    return;
  }
  for (const c of customCommandsCache) {
    const card = document.createElement("div");
    card.className = "item-card";
    const head = document.createElement("div");
    head.className = "item-head";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `/${c.name}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn-subtle danger";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      await apiJson(`/api/commands/${encodeURIComponent(c.name)}`, { method: "DELETE" });
      toast(`Deleted /${c.name}`);
      void refreshCommands();
    });
    head.append(title, del);
    const body = document.createElement("div");
    body.className = "item-body";
    body.textContent = `${c.description}\n${c.template}`;
    card.append(head, body);
    box.appendChild(card);
  }
}

async function refreshSoul() {
  try {
    const data = await apiJson("/api/soul");
    soulCache = data;
    renderSoulPane();
  } catch (err) {
    toast(err.message);
  }
}

function renderSoulPane() {
  const grid = $("soulPresetGrid");
  grid.textContent = "";
  for (const p of soulCache.presets || []) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `preset-card${soulCache.current_preset === p.id ? " active" : ""}`;
    const title = document.createElement("span");
    title.className = "preset-title";
    title.textContent = p.label;
    const desc = document.createElement("span");
    desc.className = "preset-desc";
    desc.textContent = p.tagline;
    btn.append(title, desc);
    btn.addEventListener("click", async () => {
      await apiJson("/api/config", {
        method: "POST",
        body: JSON.stringify({ soul_preset: p.id, system_prompt: p.prompt }),
      });
      toast(`Soul engaged: ${p.label}`);
      await Promise.all([refreshSoul(), refreshStatus()]);
    });
    grid.appendChild(btn);
  }

  if (document.activeElement !== $("soulPromptInput")) {
    $("soulPromptInput").value = soulCache.current_prompt || "";
  }
  $("soulActiveTag").textContent = (soulCache.current_preset || "blackwall").toUpperCase();

  const revList = $("soulRevList");
  revList.textContent = "";
  const revs = soulCache.revisions || [];
  if (revs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "Snapshots appear here after your first soul edit.";
    revList.appendChild(empty);
    return;
  }
  for (const r of revs) {
    const card = document.createElement("div");
    card.className = "item-card";
    const head = document.createElement("div");
    head.className = "item-head";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `#${r.id} · ${r.preset.toUpperCase()} (${r.note || "snapshot"})`;
    const rb = document.createElement("button");
    rb.type = "button";
    rb.className = "btn-subtle primary";
    rb.textContent = "Rollback";
    rb.addEventListener("click", async () => {
      await apiJson("/api/soul/rollback", { method: "POST", body: JSON.stringify({ id: r.id }) });
      toast(`Rolled back to revision #${r.id}`);
      await Promise.all([refreshSoul(), refreshStatus()]);
    });
    head.append(title, rb);
    const meta = document.createElement("div");
    meta.className = "item-meta";
    meta.textContent = fmtTime(r.created_at);
    const body = document.createElement("div");
    body.className = "item-body";
    body.textContent = r.prompt.slice(0, 160) + (r.prompt.length > 160 ? "…" : "");
    card.append(head, meta, body);
    revList.appendChild(card);
  }
}

async function refreshMemories(q = "") {
  const data = await apiJson(`/api/memories${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  const box = $("memList");
  box.textContent = "";
  if (!data.memories || data.memories.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "No SQLite memories stored.";
    box.appendChild(empty);
    return;
  }
  for (const m of data.memories) {
    const card = document.createElement("div");
    card.className = "item-card";
    const head = document.createElement("div");
    head.className = "item-head";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `#${m.id} ${m.title}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn-subtle danger";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      await apiJson(`/api/memories/${m.id}`, { method: "DELETE" });
      toast(`Deleted memory #${m.id}`);
      await Promise.all([refreshMemories($("memSearch").value.trim()), refreshStatus()]);
    });
    head.append(title, del);
    const body = document.createElement("div");
    body.className = "item-body";
    body.textContent = m.content;
    const meta = document.createElement("div");
    meta.className = "item-meta";
    const modeSuffix = m.match_mode ? ` · ${m.match_mode}${m.score ? ` (${m.score})` : ""}` : "";
    meta.textContent = `${m.tags ? `[${m.tags}] · ` : ""}updated ${fmtTime(m.updated_at)}${modeSuffix}`;
    card.append(head, body, meta);
    box.appendChild(card);
  }
}

async function refreshEmails(q = "") {
  const box = $("emailList");
  if (!box) return;
  const data = await apiJson(`/api/emails${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  box.textContent = "";
  if (!data.emails || data.emails.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "No emails received yet. Add a Cloudflare Email Routing rule pointing to this Worker.";
    box.appendChild(empty);
    return;
  }
  for (const e of data.emails) {
    const card = document.createElement("div");
    card.className = "item-card";
    const head = document.createElement("div");
    head.className = "item-head";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `#${e.id} ${e.subject}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn-subtle danger";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      await apiJson(`/api/emails/${e.id}`, { method: "DELETE" });
      toast(`Deleted email #${e.id}`);
      await Promise.all([refreshEmails($("emailSearch")?.value.trim() || ""), refreshStatus()]);
    });
    head.append(title, del);
    const body = document.createElement("div");
    body.className = "item-body";
    body.textContent = e.ai_summary ? `[AI Triage]\n${e.ai_summary}` : (e.text_body || "(empty)").slice(0, 360);
    const meta = document.createElement("div");
    meta.className = "item-meta";
    meta.textContent = `from ${e.sender} → ${e.recipient} · ${e.status} · ${fmtTime(e.received_at)}`;
    card.append(head, body, meta);
    box.appendChild(card);
  }
}

async function refreshWebhooks() {
  const box = $("webhookList");
  if (!box) return;
  const data = await apiJson("/api/webhooks");
  box.textContent = "";
  if (!data.webhooks || data.webhooks.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "No inbound webhooks configured yet. Create one for GitHub stars/issues/PRs or custom triggers.";
    box.appendChild(empty);
    return;
  }
  for (const w of data.webhooks) {
    const card = document.createElement("div");
    card.className = "item-card";
    const head = document.createElement("div");
    head.className = "item-head";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `${w.name} (${w.id})`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn-subtle danger";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      await apiJson(`/api/webhooks/${encodeURIComponent(w.id)}`, { method: "DELETE" });
      toast(`Deleted hook ${w.name}`);
      await Promise.all([refreshWebhooks(), refreshStatus()]);
    });
    head.append(title, del);
    const hookUrl = `${location.origin}/hooks/${encodeURIComponent(w.id)}${activeAgentId !== "primary" ? `?agent=${encodeURIComponent(activeAgentId)}` : ""}`;
    const body = document.createElement("div");
    body.className = "item-body";
    body.textContent = `POST ${hookUrl}\nTemplate: ${w.prompt_template}`;
    const meta = document.createElement("div");
    meta.className = "item-meta";
    meta.textContent = `triggers: ${w.trigger_count}${w.last_triggered_at ? ` · last ${fmtTime(w.last_triggered_at)}` : ""}`;
    card.append(head, body, meta);
    box.appendChild(card);
  }
}

let hookTemplatesLoaded = false;
async function loadHookTemplates() {
  const bar = $("hookTplBar");
  if (!bar || hookTemplatesLoaded) return;
  try {
    const data = await apiJson("/api/schedules/hook-templates");
    bar.textContent = "";
    for (const tpl of data.templates || []) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-subtle";
      btn.textContent = `⚡ ${tpl.label}`;
      btn.title = tpl.description;
      btn.addEventListener("click", () => {
        if ($("alarmHookCode")) $("alarmHookCode").value = tpl.code;
        if ($("alarmName") && !$("alarmName").value.trim()) $("alarmName").value = tpl.label;
        if ($("alarmPrompt") && !$("alarmPrompt").value.trim()) $("alarmPrompt").value = tpl.description;
        toast(`Loaded template: ${tpl.label}`);
      });
      bar.appendChild(btn);
    }
    hookTemplatesLoaded = true;
  } catch {}
}

async function refreshAlarms() {
  const data = await apiJson("/api/schedules");
  const box = $("alarmList");
  box.textContent = "";
  if (!data.schedules || data.schedules.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "No alarms armed. Create one above or use /alarm 120 <prompt>.";
    box.appendChild(empty);
    return;
  }
  for (const s of data.schedules) {
    const card = document.createElement("div");
    card.className = "item-card";
    const head = document.createElement("div");
    head.className = "item-head";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `#${s.id} [${s.enabled ? "ARMED" : "DONE"}] ${s.name}${s.hook_code ? " · ⚡ JS Hook" : ""}`;

    const actions = document.createElement("div");
    actions.className = "item-actions";
    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "btn-subtle primary";
    runBtn.textContent = "Run Now";
    runBtn.addEventListener("click", async () => {
      runBtn.disabled = true;
      runBtn.textContent = "Running…";
      try {
        const res = await apiJson(`/api/schedules/${s.id}/run`, { method: "POST" });
        toast(res.ok ? `Triggered "${s.name}"${res.hook_action ? ` (${res.hook_action})` : ""}` : `Failed: ${res.error}`);
        await Promise.all([refreshAlarms(), refreshActivity(), refreshStatus()]);
      } catch (err) {
        toast(err.message);
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = "Run Now";
      }
    });
    const hookBtn = document.createElement("button");
    hookBtn.type = "button";
    hookBtn.className = "btn-subtle";
    hookBtn.textContent = s.hook_code ? "Edit Hook" : "+ Hook";
    hookBtn.addEventListener("click", async () => {
      const nextCode = window.prompt(
        `QuickJS Pre-LLM Hook for #${s.id} "${s.name}" (leave empty to clear):`,
        s.hook_code || "",
      );
      if (nextCode === null) return;
      await apiJson(`/api/schedules/${s.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hook_code: nextCode }),
      });
      toast(nextCode.trim() ? `Saved QuickJS hook for #${s.id}` : `Cleared hook on #${s.id}`);
      await refreshAlarms();
    });
    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn-subtle danger";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      await apiJson(`/api/schedules/${s.id}`, { method: "DELETE" });
      toast(`Deleted alarm #${s.id}`);
      await Promise.all([refreshAlarms(), refreshStatus()]);
    });
    actions.append(runBtn, hookBtn, del);
    head.append(title, actions);

    const body = document.createElement("div");
    body.className = "item-body";
    body.textContent =
      s.prompt +
      (s.last_hook_status ? `\n\nLast hook: ${s.last_hook_status}` : "") +
      (s.last_result ? `\nLast output: ${s.last_result.slice(0, 280)}` : "");
    const meta = document.createElement("div");
    meta.className = "item-meta";
    meta.textContent = `next: ${fmtTime(s.run_at)}${s.interval_sec ? ` · every ${s.interval_sec}s` : " · one-shot"}`;
    card.append(head, body, meta);
    box.appendChild(card);
  }
}

// ---------------------------------------------------------------------------
// Authenticated WebRTC Remote Screen Share & P2P Clipboard (`/remote`)
// ---------------------------------------------------------------------------

let rtcWs = null;
let rtcWsPingTimer = null;
let rtcWsReconnectTimer = null;
let rtcManualDisconnect = false;
let rtcRole = null;
let rtcRoom = "desktop";
let rtcSelfPeerId = "";
let rtcLocalStream = null;
let rtcIceConfig = { mode: "stun-only", iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }] };
const rtcPeers = new Map(); // peerId -> { pc, dc, lastBytes, lastTs }
const rtcHostOffersInFlight = new Map(); // peerId -> ts
let rtcStatsTimer = null;
let rtcControlEnabled = false;
let rtcHostCaps = { control: false, trusted: true, platform: "browser", profiles: [] };
let rtcLastMoveAt = 0;
let rtcLaserHideTimer = null;

function sendRtcData(payload) {
  const encoded = JSON.stringify(payload);
  let sent = 0;
  for (const entry of rtcPeers.values()) {
    if (entry.dc && entry.dc.readyState === "open") {
      try {
        entry.dc.send(encoded);
        sent += 1;
      } catch {}
    }
  }
  return sent;
}

function mapVideoClientPoint(videoEl, clientX, clientY) {
  const rect = videoEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0, inside: false, contentX: 0, contentY: 0, contentW: 0, contentH: 0 };
  const vw = videoEl.videoWidth || 0;
  const vh = videoEl.videoHeight || 0;
  let contentX = rect.left;
  let contentY = rect.top;
  let contentW = rect.width;
  let contentH = rect.height;
  if (vw > 0 && vh > 0) {
    const boxRatio = rect.width / rect.height;
    const vidRatio = vw / vh;
    if (vidRatio > boxRatio) {
      contentW = rect.width;
      contentH = rect.width / vidRatio;
      contentY = rect.top + (rect.height - contentH) / 2;
    } else {
      contentH = rect.height;
      contentW = rect.height * vidRatio;
      contentX = rect.left + (rect.width - contentW) / 2;
    }
  }
  const rawX = (clientX - contentX) / contentW;
  const rawY = (clientY - contentY) / contentH;
  const inside = rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1;
  const x = Math.min(1, Math.max(0, Number(rawX.toFixed(5))));
  const y = Math.min(1, Math.max(0, Number(rawY.toFixed(5))));
  return { x, y, inside, contentX, contentY, contentW, contentH };
}

function showRemoteCursorFeedback(normX, normY, ripple = false) {
  const layer = $("rtcCursorLayer");
  const dot = $("rtcCursorDot");
  const vid = $("rtcVideo");
  if (!layer || !dot || !vid) return;
  const stageRect = layer.getBoundingClientRect();
  const mapped = mapVideoClientPoint(vid, stageRect.left, stageRect.top);
  const px = (mapped.contentX - stageRect.left) + normX * mapped.contentW;
  const py = (mapped.contentY - stageRect.top) + normY * mapped.contentH;
  layer.hidden = false;
  dot.style.left = `${px}px`;
  dot.style.top = `${py}px`;
  dot.classList.add("visible");
  clearTimeout(rtcLaserHideTimer);
  rtcLaserHideTimer = setTimeout(() => dot.classList.remove("visible"), 2200);
  if (ripple) {
    const r = document.createElement("span");
    r.className = "remote-click-ripple";
    r.style.left = `${px}px`;
    r.style.top = `${py}px`;
    layer.appendChild(r);
    setTimeout(() => r.remove(), 480);
  }
}

function setRtcControlEnabled(on) {
  rtcControlEnabled = Boolean(on) && rtcRole === "viewer";
  const btn = $("rtcControlBtn");
  const stage = $("rtcStage");
  const vid = $("rtcVideo");
  const bar = $("rtcControlBar");
  if (btn) {
    btn.classList.toggle("active-ctrl", rtcControlEnabled);
    btn.textContent = rtcControlEnabled ? "🖱 Control: ON" : "🖱 Control: OFF";
  }
  if (stage) {
    stage.classList.toggle("control-active", rtcControlEnabled);
    if (rtcControlEnabled) stage.focus();
  }
  if (vid) {
    vid.controls = !rtcControlEnabled;
  }
  if (bar) {
    bar.hidden = !rtcControlEnabled;
  }
}

function updateRtcHostCapsUi() {
  const badge = $("rtcHostCapBadge");
  if (!badge) return;
  if (rtcHostCaps.control && rtcHostCaps.trusted === false) {
    badge.textContent = `· ⚠️ ${rtcHostCaps.platform} Host needs Accessibility permission`;
  } else if (rtcHostCaps.control) {
    const dim = rtcHostCaps.screen ? ` · ${rtcHostCaps.screen.width}×${rtcHostCaps.screen.height}` : "";
    badge.textContent = `· OS CTRL READY (${rtcHostCaps.platform}${dim})`;
  } else {
    badge.textContent = `· PREVIEW POINTER ONLY (${rtcHostCaps.platform || "browser"} host)`;
  }
}

function appendRtcClipLog(fromLabel, text) {
  const box = $("rtcClipLog");
  if (!box) return;
  const card = document.createElement("div");
  card.className = "item-card";
  const head = document.createElement("div");
  head.className = "item-head";
  const title = document.createElement("span");
  title.className = "item-title";
  title.textContent = `${fromLabel} · ${fmtTime(Date.now())}`;
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn-subtle";
  copyBtn.textContent = "Copy";
  copyBtn.addEventListener("click", async () => {
    await navigator.clipboard?.writeText(text).catch(() => {});
    toast("Copied to clipboard");
  });
  head.append(title, copyBtn);
  const body = document.createElement("div");
  body.className = "item-body";
  body.textContent = text;
  card.append(head, body);
  box.prepend(card);
}

function updateRtcUiState(connected) {
  if ($("rtcHostBtn")) $("rtcHostBtn").disabled = connected;
  if ($("rtcViewBtn")) $("rtcViewBtn").disabled = connected;
  if ($("rtcLeaveBtn")) $("rtcLeaveBtn").hidden = !connected;
  if ($("rtcControlBtn")) $("rtcControlBtn").hidden = !(connected && rtcRole === "viewer");
  if ($("rtcFullscreenBtn")) $("rtcFullscreenBtn").hidden = !connected;
  if ($("rtcRoomInput")) $("rtcRoomInput").disabled = connected;
  if ($("rtcStatPeers")) $("rtcStatPeers").textContent = String(rtcPeers.size);
  if (!connected) {
    setRtcControlEnabled(false);
    rtcHostCaps = { control: false, platform: "browser", profiles: [] };
    updateRtcHostCapsUi();
    if ($("rtcCursorLayer")) $("rtcCursorLayer").hidden = true;
    if ($("rtcStatPath")) $("rtcStatPath").textContent = "—";
    if ($("rtcStatRtt")) $("rtcStatRtt").textContent = "—";
    if ($("rtcStatRate")) $("rtcStatRate").textContent = "—";
    if ($("rtcDcStatus")) $("rtcDcStatus").textContent = "DataChannel: idle";
    if ($("rtcPlaceholder")) $("rtcPlaceholder").hidden = false;
    if ($("rtcVideo")) {
      $("rtcVideo").srcObject = null;
      $("rtcVideo").controls = true;
    }
  }
}

async function refreshRtcRooms() {
  const strip = $("rtcRoomsStrip");
  if (!strip) return;
  if ($("rtcDaemonSnippet")) {
    const room = ($("rtcRoomInput")?.value || "desktop").trim() || "desktop";
    $("rtcDaemonSnippet").textContent =
      `# 1. Install dependencies & run unattended Host (auto-reads .secrets if present)\n` +
      `npm --prefix host install\n` +
      `EREBUS_URL=${location.origin} EREBUS_TOKEN=<YOUR_TOKEN> EREBUS_ROOM=${room} npm --prefix host start\n\n` +
      `# 2. Install as macOS background LaunchAgent (starts automatically on login)\n` +
      `./host/install-launchd.sh --url ${location.origin} --room ${room}`;
  }
  try {
    const [roomsData, iceData] = await Promise.all([apiJson("/api/rtc/rooms"), apiJson("/api/rtc/ice")]);
    rtcIceConfig = iceData;
    if ($("rtcIceModeBadge")) {
      $("rtcIceModeBadge").textContent =
        iceData.mode === "cloudflare-turn" ? "ICE: CF TURN (1TB FREE)" : "ICE: STUN P2P";
    }
    strip.textContent = "";
    const rooms = roomsData.rooms || [];
    if (rooms.length === 0) {
      const pill = document.createElement("span");
      pill.className = "cap-pill";
      pill.textContent = "No active rooms — start an unattended Host daemon or click Share Screen / Watch Room";
      strip.appendChild(pill);
      return;
    }
    for (const r of rooms) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "cap-pill on";
      pill.style.cursor = "pointer";
      const labelStr = r.host_labels?.length ? ` · ${r.host_labels.join(",")}` : "";
      const ctrlStr = r.control_ready ? " · 🖱 CTRL" : "";
      pill.textContent = `● ${r.room}${labelStr} (${r.hosts} host · ${r.viewers} viewer${ctrlStr})`;
      pill.addEventListener("click", () => {
        if ($("rtcRoomInput") && !rtcWs) $("rtcRoomInput").value = r.room;
      });
      strip.appendChild(pill);
    }
  } catch (err) {
    console.error(err);
  }
}

function sendRtcSignal(msg) {
  if (rtcWs && rtcWs.readyState === WebSocket.OPEN) {
    rtcWs.send(JSON.stringify(msg));
  }
}

function wireRtcDataChannel(peerId, dc) {
  const entry = rtcPeers.get(peerId);
  if (entry) entry.dc = dc;
  dc.onopen = () => {
    if ($("rtcDcStatus")) $("rtcDcStatus").textContent = `DataChannel: open (${rtcPeers.size} peer)`;
    if (rtcRole === "host") {
      try {
        dc.send(
          JSON.stringify({
            type: "host_caps",
            control: false,
            platform: "browser",
            profile: $("rtcQualitySelect")?.value || "balanced-1080p",
            profiles: Object.keys(RTC_PROFILES),
          }),
        );
      } catch {}
    }
  };
  dc.onclose = () => {
    if ($("rtcDcStatus")) $("rtcDcStatus").textContent = "DataChannel: closed";
  };
  dc.onmessage = (ev) => {
    try {
      const data = JSON.parse(String(ev.data || "{}"));
      if (data.type === "clipboard" && typeof data.text === "string") {
        appendRtcClipLog(data.from || peerId, data.text);
        toast("Received P2P clipboard text");
      } else if (data.type === "host_caps") {
        rtcHostCaps = {
          control: Boolean(data.control),
          trusted: data.trusted !== false,
          platform: data.platform || "browser",
          screen: data.screen || null,
          profile: data.profile || "",
          profiles: Array.isArray(data.profiles) ? data.profiles : [],
        };
        if (data.profile && $("rtcQualitySelect") && RTC_PROFILES[data.profile]) {
          $("rtcQualitySelect").value = data.profile;
        }
        updateRtcHostCapsUi();
        if (rtcHostCaps.control && rtcRole === "viewer") {
          setRtcControlEnabled(true);
          if (rtcHostCaps.trusted === false) {
            toast(`Host (${rtcHostCaps.platform}) needs Accessibility permission for mouse/keyboard`);
          } else {
            toast(`Connected to ${rtcHostCaps.platform} Host — remote control ON`);
          }
        }
      } else if (data.type === "set_profile" && rtcRole === "host" && typeof data.profile === "string" && RTC_PROFILES[data.profile]) {
        if ($("rtcQualitySelect")) $("rtcQualitySelect").value = data.profile;
        void applyRtcProfileLive();
      } else if (data.type === "input" && rtcRole === "host") {
        if (typeof data.x === "number" && typeof data.y === "number") {
          showRemoteCursorFeedback(data.x, data.y, data.kind === "mousedown" || data.kind === "click" || data.kind === "dblclick");
        }
      }
    } catch {}
  };
}

const RTC_PROFILES = {
  "turn-720p": { maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 1_200_000, scaleDown: 1 },
  "balanced-1080p": { maxWidth: 1920, maxHeight: 1080, maxFps: 30, maxBitrate: 2_500_000, scaleDown: 1 },
  "lan-hd": { maxWidth: 2560, maxHeight: 1440, maxFps: 60, maxBitrate: 6_000_000, scaleDown: 1 },
  "lan-native": { maxWidth: 3840, maxHeight: 2160, maxFps: 60, maxBitrate: 12_000_000, scaleDown: 1 },
};

function getSelectedRtcProfile() {
  const key = $("rtcQualitySelect")?.value || "balanced-1080p";
  return RTC_PROFILES[key] || RTC_PROFILES["balanced-1080p"];
}

async function applyRtcVideoQuality(pc, profile) {
  const videoSender = pc.getSenders().find((s) => s.track && s.track.kind === "video");
  if (!videoSender) return;
  try {
    const params = videoSender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    const track = videoSender.track;
    const settings = track?.getSettings?.() || {};
    const actualW = Number(settings.width || 0);
    // If OS ignored getDisplayMedia width cap on a 4K/Retina display, scale down in encoder too.
    const computedScale =
      actualW > profile.maxWidth ? Math.max(1, Number((actualW / profile.maxWidth).toFixed(2))) : profile.scaleDown;
    params.encodings[0].maxBitrate = profile.maxBitrate;
    params.encodings[0].maxFramerate = profile.maxFps;
    params.encodings[0].scaleResolutionDownBy = computedScale;
    params.degradationPreference = "maintain-framerate";
    await videoSender.setParameters(params);
  } catch {}
}

async function applyRtcProfileLive() {
  const profileKey = $("rtcQualitySelect")?.value || "balanced-1080p";
  if (rtcRole === "viewer") {
    const sent = sendRtcData({ type: "set_profile", profile: profileKey });
    if (sent > 0) {
      toast(`Requested Host profile: ${$("rtcQualitySelect")?.selectedOptions?.[0]?.textContent || profileKey}`);
    }
    return;
  }
  if (rtcRole !== "host" || !rtcLocalStream) return;
  const profile = getSelectedRtcProfile();
  const vTrack = rtcLocalStream.getVideoTracks()[0];
  if (vTrack) {
    try {
      vTrack.contentHint = profile.maxBitrate <= 1_500_000 ? "motion" : "detail";
      await vTrack.applyConstraints({
        width: { ideal: profile.maxWidth, max: profile.maxWidth },
        height: { ideal: profile.maxHeight, max: profile.maxHeight },
        frameRate: { ideal: profile.maxFps, max: profile.maxFps },
      });
    } catch {}
  }
  await Promise.all(Array.from(rtcPeers.values(), (entry) => applyRtcVideoQuality(entry.pc, profile)));
  toast(`Applied profile: ${$("rtcQualitySelect")?.selectedOptions?.[0]?.textContent || "updated"}`);
}

function createRtcPeerConnection(peerId, isInitiator) {
  if (rtcPeers.has(peerId)) return rtcPeers.get(peerId).pc;
  const pc = new RTCPeerConnection({ iceServers: rtcIceConfig.iceServers || [] });
  const entry = { pc, dc: null, lastBytes: 0, lastTs: 0 };
  rtcPeers.set(peerId, entry);
  if ($("rtcStatPeers")) $("rtcStatPeers").textContent = String(rtcPeers.size);

  if (rtcRole === "host" && rtcLocalStream) {
    for (const track of rtcLocalStream.getTracks()) {
      pc.addTrack(track, rtcLocalStream);
    }
    void applyRtcVideoQuality(pc, getSelectedRtcProfile());
  }

  if (isInitiator) {
    const dc = pc.createDataChannel("erebus-sync", { ordered: true });
    wireRtcDataChannel(peerId, dc);
  } else {
    pc.ondatachannel = (ev) => wireRtcDataChannel(peerId, ev.channel);
  }

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      sendRtcSignal({ type: "ice", to: peerId, candidate: ev.candidate });
    }
  };

  pc.ontrack = (ev) => {
    const vid = $("rtcVideo");
    if (!vid || !ev.track) return;
    // Native WebRTC hosts (e.g. werift) may send a track without an explicit MediaStream in ev.streams.
    const stream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
    vid.srcObject = stream;
    // Keep muted on video-only streams so mobile Safari / Chrome never block autoplay.
    vid.muted = stream.getAudioTracks().length === 0;
    void vid.play().catch(() => {
      vid.muted = true;
      void vid.play().catch(() => {});
    });
    if ($("rtcPlaceholder")) $("rtcPlaceholder").hidden = true;
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      try { pc.close(); } catch {}
      rtcPeers.delete(peerId);
      if ($("rtcStatPeers")) $("rtcStatPeers").textContent = String(rtcPeers.size);
    }
  };

  return pc;
}

function startRtcStatsLoop() {
  clearInterval(rtcStatsTimer);
  rtcStatsTimer = setInterval(async () => {
    const first = rtcPeers.values().next().value;
    if (!first) return;
    try {
      const report = await first.pc.getStats();
      let pair = null;
      const localCands = new Map();
      const remoteCands = new Map();
      let videoStat = null;
      report.forEach((stat) => {
        if (stat.type === "local-candidate") localCands.set(stat.id, stat);
        if (stat.type === "remote-candidate") remoteCands.set(stat.id, stat);
        if (stat.type === "candidate-pair" && (stat.nominated || stat.state === "succeeded")) pair = stat;
        if ((stat.type === "inbound-rtp" || stat.type === "outbound-rtp") && stat.kind === "video") videoStat = stat;
      });
      if (pair) {
        const lc = localCands.get(pair.localCandidateId);
        const rc = remoteCands.get(pair.remoteCandidateId);
        const isRelay = lc?.candidateType === "relay" || rc?.candidateType === "relay";
        if ($("rtcStatPath")) {
          $("rtcStatPath").textContent = isRelay ? "CF TURN RELAY" : `P2P DIRECT (${lc?.candidateType || "host"})`;
        }
        if ($("rtcStatRtt") && typeof pair.currentRoundTripTime === "number") {
          $("rtcStatRtt").textContent = `${Math.round(pair.currentRoundTripTime * 1000)} ms`;
        }
      }
      if (videoStat) {
        const bytes = videoStat.bytesReceived ?? videoStat.bytesSent ?? 0;
        const now = Date.now();
        let mbps = "—";
        if (first.lastTs > 0 && now > first.lastTs) {
          mbps = `${(((bytes - first.lastBytes) * 8) / ((now - first.lastTs) * 1000)).toFixed(2)} Mbps`;
        }
        first.lastBytes = bytes;
        first.lastTs = now;
        const fps = videoStat.framesPerSecond ? `${Math.round(videoStat.framesPerSecond)} fps` : "";
        const res =
          videoStat.frameWidth && videoStat.frameHeight
            ? `${videoStat.frameWidth}×${videoStat.frameHeight}`
            : "";
        if ($("rtcStatRate")) $("rtcStatRate").textContent = [mbps, fps, res].filter(Boolean).join(" · ");
      }
    } catch {}
  }, 2000);
}

function openRtcSignalingSocket() {
  clearInterval(rtcWsPingTimer);
  clearTimeout(rtcWsReconnectTimer);
  if (rtcWs) {
    try {
      rtcWs.onclose = null;
      rtcWs.close();
    } catch {}
    rtcWs = null;
  }
  if (!rtcRole || rtcManualDisconnect) return;

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${location.host}/api/rtc/ws?agent=${encodeURIComponent(activeAgentId)}&room=${encodeURIComponent(rtcRoom)}&role=${rtcRole}`;
  const sock = new WebSocket(wsUrl);
  rtcWs = sock;

  sock.onopen = () => {
    clearInterval(rtcWsPingTimer);
    // Keep Cloudflare Durable Object signaling WebSocket alive past 90s idle timeout.
    rtcWsPingTimer = setInterval(() => {
      if (sock.readyState === WebSocket.OPEN) {
        try {
          sock.send("ping");
        } catch {}
      }
    }, 25_000);
  };

  const sendBrowserHostOffer = async (targetPeerId) => {
    const now = Date.now();
    const prev = rtcHostOffersInFlight.get(targetPeerId) || 0;
    if (now - prev < 3000 && rtcPeers.has(targetPeerId)) return;
    rtcHostOffersInFlight.set(targetPeerId, now);
    const pc = createRtcPeerConnection(targetPeerId, true);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendRtcSignal({ type: "offer", to: targetPeerId, sdp: offer });
  };

  sock.onmessage = async (ev) => {
    if (ev.data === "pong") return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === "rtc_welcome") {
      rtcSelfPeerId = msg.peer_id;
      if (rtcPeers.size === 0) toast(`Joined room "${rtcRoom}" as ${rtcRole}`);
      if (rtcRole === "viewer") {
        // Prefer native OS-control host if multiple hosts share a room.
        const hosts = (msg.peers || []).filter((p) => p.role === "host");
        hosts.sort((a, b) => Number(Boolean(b.control)) - Number(Boolean(a.control)));
        const preferred = hosts[0];
        if (preferred && !rtcPeers.has(preferred.peer_id)) {
          sendRtcSignal({ type: "request_offer", to: preferred.peer_id });
        }
      } else if (rtcRole === "host") {
        const viewers = (msg.peers || []).filter((p) => p.role === "viewer");
        for (const v of viewers) {
          await sendBrowserHostOffer(v.peer_id);
        }
      }
      void refreshRtcRooms();
    } else if (msg.type === "peer_joined") {
      if (rtcRole === "host" && msg.role === "viewer") {
        await sendBrowserHostOffer(msg.peer_id);
      } else if (rtcRole === "viewer" && msg.role === "host" && rtcPeers.size === 0) {
        sendRtcSignal({ type: "request_offer", to: msg.peer_id });
      }
      void refreshRtcRooms();
    } else if (msg.type === "request_offer" && rtcRole === "host" && msg.from) {
      await sendBrowserHostOffer(msg.from);
    } else if (msg.type === "offer" && msg.from && msg.sdp) {
      // Replace any stale peer connection from the same host cleanly before answering.
      const existing = rtcPeers.get(msg.from);
      if (existing) {
        try { existing.pc.close(); } catch {}
        rtcPeers.delete(msg.from);
      }
      const pc = createRtcPeerConnection(msg.from, false);
      await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      sendRtcSignal({ type: "answer", to: msg.from, sdp: answer });
    } else if (msg.type === "answer" && msg.from && msg.sdp) {
      const entry = rtcPeers.get(msg.from);
      if (entry && entry.pc.signalingState === "have-local-offer") {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      }
    } else if (msg.type === "ice" && msg.from && msg.candidate) {
      const entry = rtcPeers.get(msg.from);
      if (entry) await entry.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
    } else if (msg.type === "peer_left" && msg.peer_id) {
      const entry = rtcPeers.get(msg.peer_id);
      if (entry) {
        try { entry.pc.close(); } catch {}
        rtcPeers.delete(msg.peer_id);
        if ($("rtcStatPeers")) $("rtcStatPeers").textContent = String(rtcPeers.size);
      }
      void refreshRtcRooms();
    }
  };

  sock.onclose = () => {
    clearInterval(rtcWsPingTimer);
    if (rtcWs === sock) rtcWs = null;
    // Do NOT tear down active P2P/TURN media or screen capture when signaling WS drops;
    // silently reconnect signaling in the background unless the user manually disconnected.
    if (!rtcManualDisconnect && rtcRole) {
      rtcWsReconnectTimer = setTimeout(() => {
        if (!rtcManualDisconnect && rtcRole) openRtcSignalingSocket();
      }, 2500);
    }
  };
}

async function joinRtcRoom(role) {
  disconnectRtc();
  rtcManualDisconnect = false;
  rtcRole = role;
  rtcRoom = ($("rtcRoomInput")?.value || "desktop").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "") || "desktop";
  if ($("rtcRoomInput")) $("rtcRoomInput").value = rtcRoom;

  try {
    rtcIceConfig = await apiJson("/api/rtc/ice");
    if ($("rtcIceModeBadge")) {
      $("rtcIceModeBadge").textContent =
        rtcIceConfig.mode === "cloudflare-turn" ? "ICE: CF TURN (1TB FREE)" : "ICE: STUN P2P";
    }
  } catch (err) {
    toast(`ICE config warning: ${err.message}`);
  }

  if (role === "host") {
    try {
      const profile = getSelectedRtcProfile();
      rtcLocalStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: profile.maxWidth, max: profile.maxWidth },
          height: { ideal: profile.maxHeight, max: profile.maxHeight },
          frameRate: { ideal: profile.maxFps, max: profile.maxFps },
        },
        audio: true,
      });
      const vTrack = rtcLocalStream.getVideoTracks()[0];
      if (vTrack) vTrack.contentHint = profile.maxBitrate <= 1_500_000 ? "motion" : "detail";
      const vid = $("rtcVideo");
      if (vid) {
        vid.srcObject = rtcLocalStream;
        vid.muted = true;
      }
      if ($("rtcPlaceholder")) $("rtcPlaceholder").hidden = true;
      vTrack?.addEventListener("ended", () => disconnectRtc());
    } catch (err) {
      toast(err.message || "Screen share cancelled");
      rtcRole = null;
      return;
    }
  }

  updateRtcUiState(true);
  startRtcStatsLoop();
  openRtcSignalingSocket();
}

function disconnectRtc() {
  rtcManualDisconnect = true;
  clearInterval(rtcStatsTimer);
  rtcStatsTimer = null;
  clearInterval(rtcWsPingTimer);
  rtcWsPingTimer = null;
  clearTimeout(rtcWsReconnectTimer);
  rtcWsReconnectTimer = null;
  rtcHostOffersInFlight.clear();
  if (rtcWs) {
    const s = rtcWs;
    rtcWs = null;
    try {
      s.onclose = null;
      s.close();
    } catch {}
  }
  for (const entry of rtcPeers.values()) {
    try { entry.pc.close(); } catch {}
  }
  rtcPeers.clear();
  if (rtcLocalStream) {
    rtcLocalStream.getTracks().forEach((t) => t.stop());
    rtcLocalStream = null;
  }
  rtcRole = null;
  updateRtcUiState(false);
}

async function refreshActivity() {
  const data = await apiJson("/api/activity");
  const box = $("activityList");
  box.textContent = "";
  if (!data.activity || data.activity.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "No edge activity recorded yet.";
    box.appendChild(empty);
    return;
  }
  for (const a of data.activity) {
    const card = document.createElement("div");
    card.className = "item-card";
    const meta = document.createElement("div");
    meta.className = "item-meta";
    meta.textContent = `[${a.kind.toUpperCase()}] ${fmtTime(a.ts)}`;
    const body = document.createElement("div");
    body.className = "item-body";
    body.textContent = a.summary;
    card.append(meta, body);
    box.appendChild(card);
  }
}

async function refreshMcp() {
  const data = await apiJson("/api/mcp-servers");
  const box = $("mcpList");
  box.textContent = "";
  if (!data.servers || data.servers.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.textContent = "No outbound MCP rigs mounted.";
    box.appendChild(empty);
    return;
  }
  for (const s of data.servers) {
    const card = document.createElement("div");
    card.className = "item-card";
    const head = document.createElement("div");
    head.className = "item-head";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = `${s.name} ${s.has_token ? "🔒" : ""}`;

    const actions = document.createElement("div");
    actions.className = "item-actions";
    const probeBtn = document.createElement("button");
    probeBtn.type = "button";
    probeBtn.className = "btn-subtle primary";
    probeBtn.textContent = "Probe";
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-subtle danger";
    delBtn.textContent = "Remove";
    actions.append(probeBtn, delBtn);
    head.append(title, actions);

    const urlLine = document.createElement("div");
    urlLine.className = "item-meta";
    urlLine.textContent = s.url;

    const statusLine = document.createElement("div");
    statusLine.className = "item-body";

    probeBtn.addEventListener("click", async () => {
      probeBtn.disabled = true;
      statusLine.textContent = "Probing MCP handshake…";
      try {
        const res = await apiJson("/api/mcp-servers/probe", {
          method: "POST",
          body: JSON.stringify({ name: s.name }),
        });
        statusLine.textContent = `OK (${res.serverInfo?.name || "mcp"}) · ${res.tools.length} tool(s): ${res.tools.map((t) => t.name).join(", ")}`;
      } catch (err) {
        statusLine.textContent = `Probe failed: ${err.message}`;
      } finally {
        probeBtn.disabled = false;
      }
    });

    delBtn.addEventListener("click", async () => {
      await apiJson(`/api/mcp-servers/${encodeURIComponent(s.name)}`, { method: "DELETE" });
      toast(`Removed MCP rig "${s.name}"`);
      await Promise.all([refreshMcp(), refreshStatus()]);
    });

    card.append(head, urlLine, statusLine);
    box.appendChild(card);
  }
}

async function refreshOAuth() {
  try {
    const data = await apiJson("/api/oauth/clients");
    const tokBox = $("oauthTokenList");
    tokBox.textContent = "";
    const tokens = data.tokens || [];
    if (tokens.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-line";
      empty.textContent = "No active OAuth tokens issued yet.";
      tokBox.appendChild(empty);
    } else {
      for (const t of tokens) {
        const card = document.createElement("div");
        card.className = "item-card";
        const head = document.createElement("div");
        head.className = "item-head";
        const title = document.createElement("span");
        title.className = "item-title";
        title.textContent = `${t.client_name} · DO:${t.agent_id}`;
        const revBtn = document.createElement("button");
        revBtn.type = "button";
        revBtn.className = "btn-subtle danger";
        revBtn.textContent = "Revoke";
        revBtn.addEventListener("click", async () => {
          await apiJson(`/api/oauth/tokens/${encodeURIComponent(t.token_id)}`, { method: "DELETE" });
          toast(`Revoked token for ${t.client_name}`);
          void refreshOAuth();
        });
        head.append(title, revBtn);
        const meta = document.createElement("div");
        meta.className = "item-meta";
        meta.textContent = `scope:${t.scope} · issued ${fmtTime(t.created_at)}${t.last_used_at ? ` · last used ${fmtTime(t.last_used_at)}` : ""}`;
        card.append(head, meta);
        tokBox.appendChild(card);
      }
    }

    const cliBox = $("oauthClientList");
    cliBox.textContent = "";
    const clients = data.clients || [];
    if (clients.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-line";
      empty.textContent = "No registered OAuth clients yet. Clients register automatically via DCR.";
      cliBox.appendChild(empty);
    } else {
      for (const c of clients) {
        const card = document.createElement("div");
        card.className = "item-card";
        const head = document.createElement("div");
        head.className = "item-head";
        const title = document.createElement("span");
        title.className = "item-title";
        title.textContent = `${c.client_name} (${c.client_id})`;
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn-subtle danger";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", async () => {
          await apiJson(`/api/oauth/clients/${encodeURIComponent(c.client_id)}`, { method: "DELETE" });
          toast(`Deleted OAuth client ${c.client_id}`);
          void refreshOAuth();
        });
        head.append(title, delBtn);
        const meta = document.createElement("div");
        meta.className = "item-meta";
        meta.textContent = `${c.token_endpoint_auth_method} · callbacks: ${(c.redirect_uris || []).join(", ")}`;
        card.append(head, meta);
        cliBox.appendChild(card);
      }
    }
  } catch (err) {
    console.error(err);
  }
}

// ---------------------------------------------------------------------------
// Chat Rendering (Minimal Stream + Single-Line Collapsible Tool Logs)
// ---------------------------------------------------------------------------

function scrollToBottom() {
  const sc = $("chatScroll");
  sc.scrollTop = sc.scrollHeight;
}

function renderEmptyHero() {
  const feed = $("chatFeed");
  feed.textContent = "";
  const hero = document.createElement("section");
  hero.className = "hero-empty";

  const kicker = document.createElement("div");
  kicker.className = "hero-kicker";
  kicker.textContent = `EREBUS // DO:${activeAgentId.toUpperCase()} // CONTAINMENT ACTIVE`;

  const h1 = document.createElement("h1");
  h1.textContent = "Zero-VPS Personal Edge Agent";

  const p = document.createElement("p");
  p.textContent = "Powered by zpi-core.wasm inside a hibernatable Cloudflare Durable Object. Type a message, run a /slash command, or press ⌘K to switch shards and jump to /admin.";

  const chips = document.createElement("div");
  chips.className = "hero-chips";
  for (const cmd of ["/status", "/soul", "/memory", "/help"]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "quick-chip";
    btn.textContent = cmd;
    btn.addEventListener("click", () => {
      void submitInput(cmd);
    });
    chips.appendChild(btn);
  }

  hero.append(kicker, h1, p, chips);
  feed.appendChild(hero);
}

function clearEmptyHero() {
  const hero = $("chatFeed").querySelector(".hero-empty");
  if (hero) hero.remove();
}

function appendUserMessage(text) {
  clearEmptyHero();
  const el = document.createElement("article");
  el.className = "msg user";
  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";
  bubble.textContent = text;
  el.appendChild(bubble);
  $("chatFeed").appendChild(el);
  scrollToBottom();
}

function appendSlashReply(cmdInput, title, text) {
  clearEmptyHero();
  const el = document.createElement("article");
  el.className = "msg slash";
  const head = document.createElement("div");
  head.className = "msg-header";
  const tag = document.createElement("span");
  tag.className = "msg-role-tag accent";
  tag.textContent = `> ${cmdInput}`;
  const sub = document.createElement("span");
  sub.textContent = title;
  head.append(tag, sub);

  const body = document.createElement("div");
  body.className = "msg-body md";
  renderMarkdown(body, text);

  el.append(head, body);
  $("chatFeed").appendChild(el);
  scrollToBottom();
}

function appendAlarmMessage(name, text, error = "") {
  clearEmptyHero();
  const el = document.createElement("article");
  el.className = "msg alarm-push";
  const head = document.createElement("div");
  head.className = "msg-header";
  const tag = document.createElement("span");
  tag.className = "msg-role-tag accent";
  tag.textContent = `[ALARM PULSE] ${name}`;
  const ts = document.createElement("span");
  ts.textContent = fmtTime(Date.now());
  head.append(tag, ts);

  const body = document.createElement("div");
  body.className = "msg-body md";
  renderMarkdown(body, error ? `Error: ${error}` : text || "(empty output)");
  el.append(head, body);
  $("chatFeed").appendChild(el);
  scrollToBottom();
}

function appendErrorMessage(text) {
  clearEmptyHero();
  const el = document.createElement("article");
  el.className = "msg error";
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text;
  el.appendChild(body);
  $("chatFeed").appendChild(el);
  scrollToBottom();
}

function createAssistantTurnNode() {
  clearEmptyHero();
  const el = document.createElement("article");
  el.className = "msg assistant";

  const head = document.createElement("div");
  head.className = "msg-header";
  const roleTag = document.createElement("span");
  roleTag.className = "msg-role-tag";
  roleTag.textContent = "EREBUS";
  const modelMeta = document.createElement("span");
  modelMeta.textContent = statusCache?.config?.model || "";
  head.append(roleTag, modelMeta);

  const toolStack = document.createElement("div");
  toolStack.className = "tool-stack";

  const thinkingBox = document.createElement("details");
  thinkingBox.className = "thinking-box";
  thinkingBox.hidden = true;
  const thinkSum = document.createElement("summary");
  thinkSum.textContent = "> [reasoning trace]";
  const thinkPre = document.createElement("pre");
  thinkingBox.append(thinkSum, thinkPre);

  const body = document.createElement("div");
  body.className = "msg-body md";

  el.append(head, toolStack, thinkingBox, body);
  $("chatFeed").appendChild(el);
  scrollToBottom();

  return { el, modelMeta, toolStack, thinkingBox, thinkPre, body };
}

function createToolLogLine(name, args, isMcp) {
  const details = document.createElement("details");
  details.className = "tool-line running";

  const summary = document.createElement("summary");
  const prefix = document.createElement("span");
  prefix.className = "tl-prefix";
  prefix.textContent = ">";

  const src = document.createElement("span");
  src.className = "tl-src";
  src.textContent = isMcp ? "[MCP]" : "[DO:tool]";

  const title = document.createElement("span");
  title.className = "tl-name";
  title.textContent = name;

  const meta = document.createElement("span");
  meta.className = "tl-meta";
  meta.textContent = "running…";

  summary.append(prefix, src, title, meta);

  const detail = document.createElement("div");
  detail.className = "tool-detail";
  const argsPre = document.createElement("pre");
  argsPre.textContent = `args: ${JSON.stringify(args || {}, null, 2)}`;
  const outPre = document.createElement("pre");
  outPre.textContent = "waiting for result…";
  detail.append(argsPre, outPre);

  details.append(summary, detail);
  return { details, meta, outPre };
}

async function refreshMessages() {
  try {
    const data = await apiJson("/api/messages?limit=200");
    const feed = $("chatFeed");
    feed.textContent = "";
    if (!data.messages || data.messages.length === 0) {
      renderEmptyHero();
      return;
    }

    let currentTurn = null;
    let turnTexts = [];
    let turnThinkings = [];
    let callArgsById = new Map();

    const ensureTurn = () => {
      if (!currentTurn) {
        currentTurn = createAssistantTurnNode();
        turnTexts = [];
        turnThinkings = [];
        callArgsById = new Map();
      }
      return currentTurn;
    };

    const flushTurn = () => {
      if (!currentTurn) return;
      const combinedThink = turnThinkings.filter(Boolean).join("\n\n");
      if (combinedThink) {
        currentTurn.thinkingBox.hidden = false;
        currentTurn.thinkPre.textContent = combinedThink;
      }
      const combinedText = turnTexts.filter(Boolean).join("\n\n");
      if (combinedText) {
        renderMarkdown(currentTurn.body, combinedText);
      }
      // Drop completely empty turns (no text, no thinking, no tool logs)
      if (!combinedText && !combinedThink && currentTurn.toolStack.children.length === 0) {
        currentTurn.el.remove();
      }
      currentTurn = null;
      turnTexts = [];
      turnThinkings = [];
      callArgsById = new Map();
    };

    for (const m of data.messages) {
      if (m.role === "user") {
        flushTurn();
        appendUserMessage(m.text || "");
      } else if (m.role === "assistant") {
        ensureTurn();
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            if (tc.id) callArgsById.set(tc.id, tc.args_json || "{}");
          }
        }
        if (m.thinking && m.thinking.trim()) turnThinkings.push(m.thinking.trim());
        if (m.text && m.text.trim()) turnTexts.push(m.text.trim());
      } else if (m.role === "tool_result" || m.role === "tool") {
        const node = ensureTurn();
        let parsedArgs = {};
        if (m.tool_call_id && callArgsById.has(m.tool_call_id)) {
          try {
            parsedArgs = JSON.parse(callArgsById.get(m.tool_call_id));
          } catch {}
        }
        const toolName = m.tool_name || "tool";
        const line = createToolLogLine(toolName, parsedArgs, toolName.startsWith("mcp__"));
        line.details.classList.remove("running");
        if (m.is_error) line.details.classList.add("err");
        line.meta.textContent = m.is_error ? "error" : "ok";
        line.outPre.textContent = m.text || "(empty)";
        node.toolStack.appendChild(line.details);
      }
    }
    flushTurn();

    if (feed.children.length === 0) {
      renderEmptyHero();
      return;
    }
    scrollToBottom();
  } catch (err) {
    console.error(err);
  }
}

// ---------------------------------------------------------------------------
// Input Submission (Slash Command Dispatcher + Streaming SSE Chat)
// ---------------------------------------------------------------------------

async function submitInput(rawText) {
  const prompt = String(rawText || "").trim();
  if (!prompt || activeAbort) return;

  hideSlashMenu();

  if (prompt.startsWith("/")) {
    try {
      setRunIndicator("WAKING_DO", prompt.split(/\s+/)[0]);
      const res = await apiJson("/api/command", {
        method: "POST",
        body: JSON.stringify({ input: prompt }),
      });
      setRunIndicator("IDLE");

      if (res.handled && res.kind === "reply") {
        appendSlashReply(prompt, res.title || "COMMAND", res.text || "");
        if (res.action?.type === "switch_agent" && res.action.value) {
          await switchAgentShard(res.action.value);
        } else if (res.action?.type === "navigate" && res.action.value) {
          navigate(res.action.value);
        } else if (res.action?.type === "refresh_messages") {
          await Promise.all([refreshMessages(), refreshStatus()]);
        } else if (res.action?.type === "refresh_status") {
          await refreshStatus();
        }
        return;
      }

      if (res.handled && res.kind === "expand_prompt") {
        appendUserMessage(`${prompt}\n→ ${res.prompt}`);
        await runStreamingChat(res.prompt);
        return;
      }
    } catch (err) {
      setRunIndicator("IDLE");
      appendErrorMessage(err.message);
      return;
    }
  }

  appendUserMessage(prompt);
  await runStreamingChat(prompt);
}

async function runStreamingChat(prompt) {
  const turn = createAssistantTurnNode();
  const toolLines = new Map();
  let accText = "";
  let accThinking = "";

  const ac = new AbortController();
  activeAbort = ac;
  $("sendBtn").disabled = true;
  $("stopBtn").hidden = false;
  setRunIndicator("WAKING_DO", "streaming");

  const MAX_AUTO_CONTINUES = 6;
  let nextPayload = { prompt };

  try {
    for (let hop = 0; hop <= MAX_AUTO_CONTINUES; hop++) {
      let continueInfo = null;

      const resp = await fetch("/api/chat", {
        method: "POST",
        credentials: "same-origin",
        headers: apiHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(nextPayload),
        signal: ac.signal,
      });

      if (resp.status === 401) {
        openAuthModal();
        throw new Error("Unauthorized — enter operator access key");
      }
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${resp.status}`);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, "");
          if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            const payloadStr = line.slice(5).trim();
            if (!payloadStr) continue;
            let payload;
            try {
              payload = JSON.parse(payloadStr);
            } catch {
              continue;
            }
            if (currentEvent === "meta") {
              turn.modelMeta.textContent = `${payload.provider || ""} / ${payload.model || ""}`;
              setRunIndicator("THINKING", payload.model || "");
            } else if (currentEvent === "thinking_delta") {
              accThinking += payload.text || "";
              turn.thinkingBox.hidden = false;
              turn.thinkPre.textContent = accThinking;
            } else if (currentEvent === "text_delta") {
              accText += payload.text || "";
              renderMarkdown(turn.body, accText);
              scrollToBottom();
            } else if (currentEvent === "tool_start") {
              setRunIndicator("TOOL_CALL", payload.name || "");
              const tl = createToolLogLine(payload.name || "tool", payload.arguments, Boolean(payload.is_mcp));
              toolLines.set(payload.id, tl);
              turn.toolStack.appendChild(tl.details);
              scrollToBottom();
            } else if (currentEvent === "tool_end") {
              const tl = toolLines.get(payload.id);
              if (tl) {
                tl.details.classList.remove("running");
                if (payload.is_error) tl.details.classList.add("err");
                const parts = [];
                if (payload.duration_ms) parts.push(`${payload.duration_ms}ms`);
                if (payload.indexed && payload.bytes_saved) parts.push(`BM25 -${formatBytes(payload.bytes_saved)}`);
                parts.push(payload.is_error ? "error" : "ok");
                tl.meta.textContent = parts.join(" · ");
                tl.outPre.textContent = payload.output || "(empty)";
              }
              setRunIndicator("THINKING", statusCache?.config?.model || "");
            } else if (currentEvent === "continue") {
              continueInfo = payload;
              const ck = createToolLogLine("edge_checkpoint", { subrequests: payload.subrequests, steps_done: payload.steps_done }, false);
              ck.details.classList.remove("running");
              ck.meta.textContent = `${payload.subrequests} subreq · fresh invocation`;
              ck.outPre.textContent = "Checkpointed WASM state before Cloudflare subrequest cap; seamlessly resuming in a fresh edge invocation.";
              turn.toolStack.appendChild(ck.details);
              setRunIndicator("WAKING_DO", "resuming");
              scrollToBottom();
            } else if (currentEvent === "done") {
              if (payload.text) {
                accText = accText && hop > 0 && !payload.text.startsWith(accText) ? `${accText}\n\n${payload.text}` : payload.text;
                renderMarkdown(turn.body, accText);
              }
            } else if (currentEvent === "error") {
              appendErrorMessage(payload.error || "Unknown stream error");
            }
          }
        }
      }

      if (!continueInfo) break;
      if (hop === MAX_AUTO_CONTINUES) {
        appendErrorMessage("Reached max automatic edge continuations for this turn. Send 'continue' to keep going.");
        break;
      }
      nextPayload = { continue: true, steps_done: continueInfo.steps_done || 0 };
    }
  } catch (err) {
    if (err.name === "AbortError") {
      toast("Generation aborted");
    } else {
      if (!accText && toolLines.size === 0) turn.el.remove();
      appendErrorMessage(err.message);
    }
  } finally {
    activeAbort = null;
    $("sendBtn").disabled = false;
    $("stopBtn").hidden = true;
    setRunIndicator("IDLE");
    await refreshStatus();
  }
}

// ---------------------------------------------------------------------------
// Slash Command Autocomplete Popover
// ---------------------------------------------------------------------------

function hideSlashMenu() {
  $("slashMenu").hidden = true;
  slashMatches = [];
  slashIndex = 0;
}

function updateSlashMenu() {
  const val = $("promptInput").value;
  if (!val.startsWith("/") || val.includes("\n") || val.includes(" ")) {
    hideSlashMenu();
    return;
  }
  const needle = val.slice(1).toLowerCase();
  const score = (c) => {
    if (!needle) return 0;
    if (c.name === needle) return 0;
    if (c.name.startsWith(needle)) return 1;
    if (c.name.includes(needle)) return 2;
    if (c.description.toLowerCase().includes(needle)) return 3;
    return 99;
  };
  slashMatches = slashCommands
    .map((c) => ({ c, s: score(c) }))
    .filter((x) => x.s < 99)
    .sort((a, b) => a.s - b.s)
    .map((x) => x.c);
  if (slashMatches.length === 0) {
    hideSlashMenu();
    return;
  }
  slashIndex = 0;
  renderSlashMenu();
}

function renderSlashMenu() {
  const menu = $("slashMenu");
  menu.textContent = "";
  slashMatches.slice(0, 10).forEach((cmd, idx) => {
    const row = document.createElement("div");
    row.className = `slash-item${idx === slashIndex ? " active" : ""}`;
    row.setAttribute("role", "option");
    const u = document.createElement("span");
    u.className = "slash-usage";
    u.textContent = cmd.usage;
    const d = document.createElement("span");
    d.className = "slash-desc";
    d.textContent = cmd.description;
    row.append(u, d);
    row.addEventListener("mousedown", (e) => {
      e.preventDefault();
      pickSlashMatch(cmd);
    });
    menu.appendChild(row);
  });
  menu.hidden = false;
}

function pickSlashMatch(cmd) {
  const input = $("promptInput");
  const needsArgs = cmd.usage.includes("<") || cmd.usage.includes("[");
  input.value = needsArgs ? `/${cmd.name} ` : `/${cmd.name}`;
  hideSlashMenu();
  input.focus();
  autoResizeTextarea();
}

function autoResizeTextarea() {
  const ta = $("promptInput");
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
}

// ---------------------------------------------------------------------------
// Global ⌘K Command Palette
// ---------------------------------------------------------------------------

function buildPaletteCatalog(query) {
  const q = query.trim().toLowerCase();
  const items = [];

  // Route & Admin jumps
  items.push(
    { title: "Go to Chat (/)", sub: "Minimal neural link stream", cat: "nav", run: () => navigate("/") },
    { title: "Admin: Soul / Prompt", sub: "Switch Blackwall persona & rollback revisions", cat: "admin", run: () => navigate("/admin", "soul") },
    { title: "Admin: Models & Keys", sub: "Configure LLM provider, endpoint & thinking effort", cat: "admin", run: () => navigate("/admin", "models") },
    { title: "Admin: Alarms / Cron", sub: "Schedule & manually trigger DO alarms", cat: "admin", run: () => navigate("/admin", "alarms") },
    { title: "Admin: Storage Inspector", sub: "Browse SQLite memories & activity telemetry", cat: "admin", run: () => navigate("/admin", "storage") },
    { title: "Admin: MCP Links", sub: "Mount local/cloud Streamable HTTP MCP rigs", cat: "admin", run: () => navigate("/admin", "mcp") },
  );

  // Known DO shards
  for (const shard of loadKnownShards()) {
    items.push({
      title: `Switch DO Shard → ${shard}`,
      sub: shard === activeAgentId ? "Currently active Durable Object" : "Isolated SQLite vault & session",
      cat: "shard",
      run: () => void switchAgentShard(shard),
    });
  }

  // Dynamic custom DO shard creation if user types a valid slug
  const cleanSlug = q.replace(/^agent\s+/, "").trim();
  if (cleanSlug && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(cleanSlug) && !loadKnownShards().includes(cleanSlug)) {
    items.unshift({
      title: `Spawn / Switch DO Shard → ${cleanSlug}`,
      sub: `Create or connect isolated Durable Object "${cleanSlug}"`,
      cat: "shard",
      run: () => void switchAgentShard(cleanSlug),
    });
  }

  // Soul quick switch
  for (const preset of ["blackwall", "minimal", "watchdog"]) {
    items.push({
      title: `/soul ${preset}`,
      sub: `Switch active persona preset to ${preset.toUpperCase()}`,
      cat: "soul",
      run: () => {
        navigate("/");
        void submitInput(`/soul ${preset}`);
      },
    });
  }

  // Slash commands
  for (const cmd of slashCommands) {
    items.push({
      title: cmd.usage,
      sub: cmd.description,
      cat: "slash",
      run: () => {
        navigate("/");
        const needsArgs = cmd.usage.includes("<");
        if (needsArgs) {
          $("promptInput").value = `/${cmd.name} `;
          $("promptInput").focus();
        } else {
          void submitInput(`/${cmd.name}`);
        }
      },
    });
  }

  items.push({
    title: "Preview Blackwall Access Gate",
    sub: "Inspect the unauthenticated containment screen (/?blackwall=1)",
    cat: "gate",
    run: () => {
      location.href = "/?blackwall=1";
    },
  });

  if (!q) return items.slice(0, 18);
  return items.filter((it) => it.title.toLowerCase().includes(q) || it.sub.toLowerCase().includes(q) || it.cat.includes(q)).slice(0, 18);
}

function openPalette() {
  $("paletteModal").hidden = false;
  $("paletteInput").value = "";
  paletteIndex = 0;
  renderPalette();
  $("paletteInput").focus();
}

function closePalette() {
  $("paletteModal").hidden = true;
}

function renderPalette() {
  paletteItems = buildPaletteCatalog($("paletteInput").value);
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  const list = $("paletteList");
  list.textContent = "";
  if (paletteItems.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-line";
    empty.style.padding = "12px";
    empty.textContent = "No matching commands.";
    list.appendChild(empty);
    return;
  }
  paletteItems.forEach((it, idx) => {
    const row = document.createElement("div");
    row.className = `pal-item${idx === paletteIndex ? " active" : ""}`;
    const left = document.createElement("div");
    left.className = "pal-left";
    const t = document.createElement("span");
    t.className = "pal-title";
    t.textContent = it.title;
    const s = document.createElement("span");
    s.className = "pal-sub";
    s.textContent = it.sub;
    left.append(t, s);
    const cat = document.createElement("span");
    cat.className = "pal-cat";
    cat.textContent = it.cat;
    row.append(left, cat);
    row.addEventListener("mousedown", (e) => {
      e.preventDefault();
      closePalette();
      it.run();
    });
    list.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// Auth Modal (Cookie + Optional Bearer)
// ---------------------------------------------------------------------------

function openAuthModal() {
  $("authTokenInput").value = authToken;
  $("authModal").hidden = false;
  $("authTokenInput").focus();
}

function closeAuthModal() {
  $("authModal").hidden = true;
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------

function wireEvents() {
  // Navigation
  $("brandLink").addEventListener("click", (e) => {
    e.preventDefault();
    navigate("/");
  });
  $("navChat").addEventListener("click", (e) => {
    e.preventDefault();
    navigate("/");
  });
  $("navAdmin").addEventListener("click", (e) => {
    e.preventDefault();
    navigate("/admin");
  });
  window.addEventListener("popstate", () => {
    activeRoute = location.pathname.startsWith("/admin") ? "/admin" : "/";
    if (location.hash) activeAdminTab = location.hash.slice(1);
    applyRouteView();
  });

  // Admin sub-tabs
  document.querySelectorAll(".admin-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeAdminTab = btn.dataset.adminTab;
      history.replaceState(null, "", `/admin#${activeAdminTab}`);
      selectAdminTab(activeAdminTab);
    });
  });

  // Palette triggers & global ⌘K
  $("paletteBtn").addEventListener("click", openPalette);
  $("agentChip").addEventListener("click", openPalette);
  $("paletteModal").addEventListener("click", (e) => {
    if (e.target === $("paletteModal")) closePalette();
  });
  $("paletteInput").addEventListener("input", () => {
    paletteIndex = 0;
    renderPalette();
  });
  $("paletteInput").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closePalette();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (paletteItems.length) {
        paletteIndex = (paletteIndex + 1) % paletteItems.length;
        renderPalette();
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (paletteItems.length) {
        paletteIndex = (paletteIndex - 1 + paletteItems.length) % paletteItems.length;
        renderPalette();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = paletteItems[paletteIndex];
      if (item) {
        closePalette();
        item.run();
      }
    }
  });

  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if ($("paletteModal").hidden) openPalette();
      else closePalette();
    } else if (e.key === "Escape" && !$("authModal").hidden) {
      closeAuthModal();
    }
  });

  // Composer & Slash Autocomplete
  const promptInput = $("promptInput");
  promptInput.addEventListener("input", () => {
    autoResizeTextarea();
    updateSlashMenu();
  });

  promptInput.addEventListener("keydown", (e) => {
    const menuOpen = !$("slashMenu").hidden && slashMatches.length > 0;
    if (menuOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        slashIndex = (slashIndex + 1) % Math.min(slashMatches.length, 10);
        renderSlashMenu();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        const len = Math.min(slashMatches.length, 10);
        slashIndex = (slashIndex - 1 + len) % len;
        renderSlashMenu();
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        pickSlashMatch(slashMatches[slashIndex]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        hideSlashMenu();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        const typed = promptInput.value.trim().toLowerCase();
        const exactCmd = slashCommands.find((c) => `/${c.name}` === typed);
        if (!exactCmd) {
          const picked = slashMatches[slashIndex];
          if (picked && (picked.usage.includes("<") || picked.usage.includes("["))) {
            e.preventDefault();
            pickSlashMatch(picked);
            return;
          }
        }
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("chatForm").requestSubmit();
    }
  });

  $("chatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const val = promptInput.value.trim();
    if (!val) return;
    promptInput.value = "";
    autoResizeTextarea();
    await submitInput(val);
  });

  $("stopBtn").addEventListener("click", () => {
    if (activeAbort) activeAbort.abort();
  });

  // Web PWA Voice Input (MediaRecorder -> Workers AI Whisper /api/transcribe)
  let activeRecorder = null;
  let activeStream = null;
  let recordedChunks = [];
  $("micBtn")?.addEventListener("click", async () => {
    const btn = $("micBtn");
    if (activeRecorder && activeRecorder.state === "recording") {
      activeRecorder.stop();
      return;
    }
    try {
      activeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordedChunks = [];
      activeRecorder = new MediaRecorder(activeStream);
      activeRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
      };
      activeRecorder.onstop = async () => {
        btn.classList.remove("recording");
        btn.textContent = "…";
        btn.disabled = true;
        try {
          activeStream?.getTracks().forEach((t) => t.stop());
          const blob = new Blob(recordedChunks, { type: activeRecorder?.mimeType || "audio/webm" });
          const resp = await fetch(`/api/transcribe?agent=${encodeURIComponent(activeAgentId)}`, {
            method: "POST",
            credentials: "same-origin",
            headers: apiHeaders({ "Content-Type": blob.type || "audio/webm" }),
            body: blob,
          });
          const data = await resp.json();
          if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
          if (data.text) {
            const sep = promptInput.value.trim() ? " " : "";
            promptInput.value = `${promptInput.value}${sep}${data.text}`;
            autoResizeTextarea();
            promptInput.focus();
            toast(`Transcribed (${data.language || "whisper"})`);
          } else {
            toast("No speech detected");
          }
        } catch (err) {
          toast(err.message || "Transcription failed");
        } finally {
          btn.disabled = false;
          btn.textContent = "Mic";
          activeRecorder = null;
          activeStream = null;
        }
      };
      activeRecorder.start();
      btn.classList.add("recording");
      btn.textContent = "Rec ■";
      toast("Recording… click again to transcribe via Workers AI Whisper");
    } catch (err) {
      toast(err.message || "Microphone access denied");
    }
  });

  // Admin: Soul & Custom Commands
  $("soulForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await apiJson("/api/config", {
        method: "POST",
        body: JSON.stringify({ system_prompt: $("soulPromptInput").value }),
      });
      $("soulSaveMsg").textContent = `Saved snapshot at ${fmtTime(Date.now())}`;
      toast("Soul snapshot saved");
      await Promise.all([refreshSoul(), refreshStatus()]);
    } catch (err) {
      toast(err.message);
    }
  });

  $("cmdForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await apiJson("/api/commands", {
        method: "POST",
        body: JSON.stringify({
          name: $("cmdName").value.trim(),
          description: $("cmdDesc").value.trim(),
          template: $("cmdTemplate").value.trim(),
        }),
      });
      $("cmdName").value = "";
      $("cmdDesc").value = "";
      $("cmdTemplate").value = "";
      toast("Custom slash command saved");
      await refreshCommands();
    } catch (err) {
      toast(err.message);
    }
  });

  // Admin: Models & Session
  $("cfgForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const patch = {
      provider: $("cfgProvider").value,
      endpoint: $("cfgEndpoint").value.trim(),
      model: $("cfgModel").value.trim(),
      thinking_level: $("cfgThinking").value,
      context_mode: $("cfgContext").value,
      max_tokens: Number($("cfgMaxTokens")?.value) || 16384,
      max_steps: Number($("cfgMaxSteps").value) || 64,
      telegram_chat_id: $("cfgTgChat").value.trim(),
      edge_shell_enabled: $("cfgShellEnabled").value === "true",
      browser_enabled: $("cfgBrowserEnabled").value === "true",
      browser_eval_enabled: $("cfgBrowserEvalEnabled").value === "true",
      browser_provider: $("cfgBrowserProvider").value,
      ai_gateway_url: $("cfgAiGatewayUrl")?.value.trim() || "",
      semantic_memory_enabled: $("cfgSemanticMem")?.value !== "false",
      email_auto_triage: $("cfgEmailAutoTriage")?.value !== "false",
    };
    const keyVal = $("cfgApiKey").value.trim();
    if (keyVal) patch.api_key = keyVal;
    const gwTok = $("cfgAiGatewayToken")?.value.trim();
    if (gwTok) patch.ai_gateway_token = gwTok;
    const cdpVal = $("cfgCdpUrl").value.trim();
    if (cdpVal) patch.browser_cdp_ws_url = cdpVal;
    else if ($("cfgCdpClear").checked) patch.browser_cdp_ws_url = "";
    try {
      await apiJson("/api/config", { method: "POST", body: JSON.stringify(patch) });
      $("cfgApiKey").value = "";
      if ($("cfgAiGatewayToken")) $("cfgAiGatewayToken").value = "";
      $("cfgCdpUrl").value = "";
      $("cfgCdpClear").checked = false;
      toast("Model config saved in DO SQLite");
      await refreshStatus();
    } catch (err) {
      toast(err.message);
    }
  });

  $("adminRewindBtn").addEventListener("click", async () => {
    const res = await apiJson("/api/rewind", { method: "POST", body: JSON.stringify({ turns: 1 }) });
    toast(`Rewound ${res.removed_turns} turn(s)`);
    await Promise.all([refreshMessages(), refreshStatus()]);
  });

  $("adminCompactBtn").addEventListener("click", async () => {
    try {
      const res = await apiJson("/api/compact", { method: "POST", body: JSON.stringify({}) });
      toast(res.compacted ? `Compacted ${res.before_messages} → ${res.after_messages}` : "Compaction not needed");
      await Promise.all([refreshMessages(), refreshStatus()]);
    } catch (err) {
      toast(err.message);
    }
  });

  $("adminResetBtn").addEventListener("click", async () => {
    await apiJson("/api/reset", { method: "POST" });
    toast("Thread cleared (memories preserved)");
    await Promise.all([refreshMessages(), refreshStatus()]);
  });

  // Admin: Alarms (+ QuickJS Pre-LLM Hook Dry Run)
  $("alarmDryRunBtn")?.addEventListener("click", async () => {
    const code = $("alarmHookCode")?.value.trim() || "";
    const out = $("alarmHookPreview");
    if (!code) {
      toast("Paste or pick a JS hook template first");
      return;
    }
    const btn = $("alarmDryRunBtn");
    btn.disabled = true;
    btn.textContent = "Running QuickJS…";
    try {
      const res = await apiJson("/api/schedules/test-hook", {
        method: "POST",
        body: JSON.stringify({
          code,
          name: $("alarmName")?.value.trim() || "Dry Run",
          prompt: $("alarmPrompt")?.value.trim() || "",
        }),
      });
      if (out) {
        out.hidden = false;
        out.textContent = JSON.stringify(res, null, 2);
      }
      toast(res.ok ? `Hook → ${res.decision?.action} (${res.durationMs}ms, 0 LLM tokens)` : `Hook error: ${res.error}`);
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "▶ Dry Run Hook (0 Token)";
    }
  });

  $("alarmForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await apiJson("/api/schedules", {
        method: "POST",
        body: JSON.stringify({
          name: $("alarmName").value.trim(),
          prompt: $("alarmPrompt").value.trim(),
          delay_seconds: Number($("alarmDelay").value) || 300,
          interval_sec: Number($("alarmInterval").value) || 0,
          hook_code: $("alarmHookCode")?.value.trim() || "",
        }),
      });
      $("alarmName").value = "";
      $("alarmPrompt").value = "";
      if ($("alarmHookCode")) $("alarmHookCode").value = "";
      if ($("alarmHookPreview")) $("alarmHookPreview").hidden = true;
      toast("Alarm armed in Durable Object");
      await Promise.all([refreshAlarms(), refreshStatus()]);
    } catch (err) {
      toast(err.message);
    }
  });

  // Admin: Storage Inspector
  $("memForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await apiJson("/api/memories", {
        method: "POST",
        body: JSON.stringify({
          title: $("memTitle").value.trim(),
          content: $("memContent").value.trim(),
          tags: $("memTags").value.trim(),
        }),
      });
      $("memTitle").value = "";
      $("memContent").value = "";
      $("memTags").value = "";
      toast("Memory saved to SQLite");
      await Promise.all([refreshMemories(), refreshStatus()]);
    } catch (err) {
      toast(err.message);
    }
  });

  $("memSearchBtn").addEventListener("click", () => void refreshMemories($("memSearch").value.trim()));
  $("memSearch").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void refreshMemories($("memSearch").value.trim());
    }
  });
  $("refreshActivityBtn").addEventListener("click", () => void refreshActivity());
  $("reindexMemBtn")?.addEventListener("click", async () => {
    const btn = $("reindexMemBtn");
    btn.disabled = true;
    try {
      const res = await apiJson("/api/memories/reindex", { method: "POST" });
      toast(res.workers_ai ? `Indexed ${res.indexed} / ${res.total} memories (BGE-M3)` : "Workers AI binding unavailable");
      await refreshStatus();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });
  $("emailSearchBtn")?.addEventListener("click", () => void refreshEmails($("emailSearch")?.value.trim() || ""));
  $("emailSearch")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void refreshEmails($("emailSearch")?.value.trim() || "");
    }
  });
  $("refreshEmailsBtn")?.addEventListener("click", () => void refreshEmails($("emailSearch")?.value.trim() || ""));

  // Admin: MCP Links
  $("mcpForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await apiJson("/api/mcp-servers", {
        method: "POST",
        body: JSON.stringify({
          name: $("mcpName").value.trim(),
          url: $("mcpUrl").value.trim(),
          token: $("mcpToken").value.trim(),
          enabled: true,
        }),
      });
      $("mcpName").value = "";
      $("mcpUrl").value = "";
      $("mcpToken").value = "";
      toast("MCP rig mounted");
      await Promise.all([refreshMcp(), refreshStatus()]);
    } catch (err) {
      toast(err.message);
    }
  });

  $("refreshOAuthBtn").addEventListener("click", () => void refreshOAuth());
  $("oauthClientForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await apiJson("/api/oauth/clients", {
        method: "POST",
        body: JSON.stringify({
          client_name: $("oauthClientName").value.trim(),
          redirect_uris: [$("oauthRedirectUri").value.trim()],
          token_endpoint_auth_method: "client_secret_post",
        }),
      });
      $("oauthClientName").value = "";
      $("oauthRedirectUri").value = "";
      $("oauthCreatedSecret").textContent = `Client ID: ${res.client_id} | Secret: ${res.client_secret || "(public)"}`;
      toast("Manual OAuth client created — copy secret now");
      void refreshOAuth();
    } catch (err) {
      toast(err.message);
    }
  });

  // Admin: Outbound Push Channels & Inbound Event Webhooks
  $("notifyForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const patch = {};
    if ($("cfgClearNotify")?.checked) {
      patch.bark_url = "";
      patch.feishu_webhook_url = "";
      patch.notify_webhook_url = "";
    } else {
      const bark = $("cfgBarkUrl")?.value.trim();
      const feishu = $("cfgFeishuUrl")?.value.trim();
      const generic = $("cfgNotifyWebhookUrl")?.value.trim();
      if (bark) patch.bark_url = bark;
      if (feishu) patch.feishu_webhook_url = feishu;
      if (generic) patch.notify_webhook_url = generic;
    }
    try {
      await apiJson("/api/config", { method: "POST", body: JSON.stringify(patch) });
      if ($("cfgBarkUrl")) $("cfgBarkUrl").value = "";
      if ($("cfgFeishuUrl")) $("cfgFeishuUrl").value = "";
      if ($("cfgNotifyWebhookUrl")) $("cfgNotifyWebhookUrl").value = "";
      if ($("cfgClearNotify")) $("cfgClearNotify").checked = false;
      toast("Push channels saved in DO SQLite");
      await refreshStatus();
    } catch (err) {
      toast(err.message);
    }
  });

  $("testNotifyBtn")?.addEventListener("click", async () => {
    try {
      const res = await apiJson("/api/notify/test", { method: "POST", body: JSON.stringify({}) });
      if (res.sent?.length) toast(`Test push sent: ${res.sent.join(", ")}`);
      else if (res.failed?.length) toast(`Push failed: ${res.failed.map((f) => `${f.channel} (${f.error})`).join(", ")}`);
      else toast("No push channels configured yet");
    } catch (err) {
      toast(err.message);
    }
  });

  $("webhookForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await apiJson("/api/webhooks", {
        method: "POST",
        body: JSON.stringify({
          name: $("whName").value.trim(),
          prompt_template: $("whTemplate").value.trim(),
        }),
      });
      $("whName").value = "";
      $("whTemplate").value = "";
      const hookUrl = `${location.origin}/hooks/${encodeURIComponent(res.webhook.id)}`;
      $("webhookCreatedHint").textContent = `URL: ${hookUrl} | Secret: ${res.secret}`;
      toast("Inbound hook created — copy secret now");
      await Promise.all([refreshWebhooks(), refreshStatus()]);
    } catch (err) {
      toast(err.message);
    }
  });

  // Admin: Cloudflare Realtime TURN Config
  $("turnForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const patch = {};
    if ($("cfgClearTurn")?.checked) {
      patch.cf_turn_key_id = "";
      patch.cf_turn_api_token = "";
    } else {
      patch.cf_turn_key_id = $("cfgTurnKeyId")?.value.trim() || "";
      const tok = $("cfgTurnApiToken")?.value.trim();
      if (tok) patch.cf_turn_api_token = tok;
    }
    try {
      await apiJson("/api/config", { method: "POST", body: JSON.stringify(patch) });
      if ($("cfgTurnApiToken")) $("cfgTurnApiToken").value = "";
      if ($("cfgClearTurn")) $("cfgClearTurn").checked = false;
      toast("Cloudflare TURN config saved in DO SQLite");
      await refreshStatus();
    } catch (err) {
      toast(err.message);
    }
  });

  // Remote WebRTC Screen Share & Remote Control (`/remote`)
  $("rtcQualitySelect")?.addEventListener("change", () => void applyRtcProfileLive());
  $("rtcHostBtn")?.addEventListener("click", () => void joinRtcRoom("host"));
  $("rtcViewBtn")?.addEventListener("click", () => void joinRtcRoom("viewer"));
  $("rtcControlBtn")?.addEventListener("click", () => {
    setRtcControlEnabled(!rtcControlEnabled);
    toast(rtcControlEnabled ? "Remote mouse & keyboard control ON" : "Remote control OFF");
  });
  $("rtcFullscreenBtn")?.addEventListener("click", () => {
    const stage = $("rtcStage");
    if (!stage) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void stage.requestFullscreen?.().catch(() => {});
    }
  });
  $("rtcLeaveBtn")?.addEventListener("click", () => {
    disconnectRtc();
    toast("Disconnected from room");
    void refreshRtcRooms();
  });
  $("rtcRefreshRoomsBtn")?.addEventListener("click", () => void refreshRtcRooms());

  // Viewer -> Host pointer, touch, wheel & keyboard capture on `#rtcStage`
  const rtcStage = $("rtcStage");
  const rtcVideo = $("rtcVideo");
  const mapBtn = (b) => (b === 2 ? "right" : b === 1 ? "middle" : "left");

  if (rtcStage && rtcVideo) {
    rtcStage.addEventListener("contextmenu", (e) => {
      if (rtcControlEnabled) e.preventDefault();
    });
    rtcStage.addEventListener("pointermove", (e) => {
      if (!rtcControlEnabled || e.pointerType === "touch") return;
      const now = performance.now();
      if (now - rtcLastMoveAt < 16) return;
      rtcLastMoveAt = now;
      const p = mapVideoClientPoint(rtcVideo, e.clientX, e.clientY);
      if (p.inside) sendRtcData({ type: "input", kind: "move", x: p.x, y: p.y });
    });
    rtcStage.addEventListener("pointerdown", (e) => {
      if (!rtcControlEnabled || e.pointerType === "touch") return;
      e.preventDefault();
      rtcStage.focus();
      const p = mapVideoClientPoint(rtcVideo, e.clientX, e.clientY);
      if (!p.inside) return;
      sendRtcData({ type: "input", kind: "mousedown", x: p.x, y: p.y, button: mapBtn(e.button) });
      showRemoteCursorFeedback(p.x, p.y, true);
    });
    rtcStage.addEventListener("pointerup", (e) => {
      if (!rtcControlEnabled || e.pointerType === "touch") return;
      e.preventDefault();
      const p = mapVideoClientPoint(rtcVideo, e.clientX, e.clientY);
      sendRtcData({ type: "input", kind: "mouseup", x: p.x, y: p.y, button: mapBtn(e.button) });
    });
    rtcStage.addEventListener(
      "wheel",
      (e) => {
        if (!rtcControlEnabled) return;
        e.preventDefault();
        const p = mapVideoClientPoint(rtcVideo, e.clientX, e.clientY);
        sendRtcData({
          type: "input",
          kind: "wheel",
          x: p.x,
          y: p.y,
          dx: Math.round(e.deltaX),
          dy: Math.round(e.deltaY),
        });
      },
      { passive: false },
    );

    // Touch gestures for mobile: tap = left click, long-press = right click, drag = move, 2-finger = scroll
    let touchTimer = null;
    let touchStartPos = null;
    let touchMoved = false;
    let touchRightFired = false;
    let twoFingerLastY = null;

    rtcStage.addEventListener(
      "touchstart",
      (e) => {
        if (!rtcControlEnabled) return;
        e.preventDefault();
        clearTimeout(touchTimer);
        if (e.touches.length === 2) {
          twoFingerLastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          return;
        }
        if (e.touches.length === 1) {
          const t = e.touches[0];
          const p = mapVideoClientPoint(rtcVideo, t.clientX, t.clientY);
          touchStartPos = { clientX: t.clientX, clientY: t.clientY, x: p.x, y: p.y, inside: p.inside };
          touchMoved = false;
          touchRightFired = false;
          if (p.inside) {
            sendRtcData({ type: "input", kind: "move", x: p.x, y: p.y });
            touchTimer = setTimeout(() => {
              if (!touchMoved && touchStartPos?.inside) {
                touchRightFired = true;
                sendRtcData({ type: "input", kind: "click", x: touchStartPos.x, y: touchStartPos.y, button: "right" });
                showRemoteCursorFeedback(touchStartPos.x, touchStartPos.y, true);
              }
            }, 450);
          }
        }
      },
      { passive: false },
    );

    rtcStage.addEventListener(
      "touchmove",
      (e) => {
        if (!rtcControlEnabled) return;
        e.preventDefault();
        if (e.touches.length === 2 && twoFingerLastY !== null) {
          const curY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          const dy = Math.round((twoFingerLastY - curY) * 3);
          twoFingerLastY = curY;
          if (Math.abs(dy) >= 2) {
            const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
            const p = mapVideoClientPoint(rtcVideo, cx, curY);
            sendRtcData({ type: "input", kind: "wheel", x: p.x, y: p.y, dx: 0, dy });
          }
          return;
        }
        if (e.touches.length === 1 && touchStartPos) {
          const t = e.touches[0];
          if (Math.hypot(t.clientX - touchStartPos.clientX, t.clientY - touchStartPos.clientY) > 10) {
            touchMoved = true;
            clearTimeout(touchTimer);
          }
          const now = performance.now();
          if (now - rtcLastMoveAt >= 20) {
            rtcLastMoveAt = now;
            const p = mapVideoClientPoint(rtcVideo, t.clientX, t.clientY);
            if (p.inside) sendRtcData({ type: "input", kind: "move", x: p.x, y: p.y });
          }
        }
      },
      { passive: false },
    );

    rtcStage.addEventListener(
      "touchend",
      (e) => {
        if (!rtcControlEnabled) return;
        e.preventDefault();
        clearTimeout(touchTimer);
        if (e.touches.length < 2) twoFingerLastY = null;
        if (touchStartPos && !touchMoved && !touchRightFired && touchStartPos.inside) {
          sendRtcData({ type: "input", kind: "click", x: touchStartPos.x, y: touchStartPos.y, button: "left" });
          showRemoteCursorFeedback(touchStartPos.x, touchStartPos.y, true);
        }
        touchStartPos = null;
      },
      { passive: false },
    );

    rtcStage.addEventListener("keydown", (e) => {
      if (!rtcControlEnabled) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") return; // keep Erebus ⌘K palette
      e.preventDefault();
      e.stopPropagation();
      sendRtcData({
        type: "input",
        kind: "keydown",
        key: e.key,
        code: e.code,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
        meta: e.metaKey,
      });
    });

    rtcStage.addEventListener("keyup", (e) => {
      if (!rtcControlEnabled) return;
      e.preventDefault();
      e.stopPropagation();
      sendRtcData({
        type: "input",
        kind: "keyup",
        key: e.key,
        code: e.code,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
        meta: e.metaKey,
      });
    });
  }

  // Mobile / quick remote hotkeys & IME text injector
  $("rtcHotkeyRow")?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-hotkey]");
    if (!btn) return;
    const keys = btn.dataset.hotkey.split("+").filter(Boolean);
    const sent = sendRtcData({ type: "input", kind: "hotkey", keys });
    if (sent === 0) toast("No open DataChannel peer yet");
  });
  $("rtcPullClipBtn")?.addEventListener("click", () => {
    const sent = sendRtcData({ type: "clipboard_pull" });
    if (sent > 0) toast("Requested Host clipboard");
    else toast("No open DataChannel peer yet");
  });
  const sendRemoteText = () => {
    const input = $("rtcTypeInput");
    const text = input?.value || "";
    if (!text) return;
    const sent = sendRtcData({ type: "input", kind: "text", text });
    if (sent > 0) {
      input.value = "";
      toast(`Typed ${text.length} char(s) onto Host`);
    } else {
      toast("No open DataChannel peer yet");
    }
  };
  $("rtcTypeSendBtn")?.addEventListener("click", sendRemoteText);
  $("rtcTypeInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      sendRemoteText();
    }
  });

  $("rtcClipSendBtn")?.addEventListener("click", () => {
    const text = $("rtcClipInput")?.value.trim() || "";
    if (!text) return;
    const sent = sendRtcData({ type: "clipboard", from: rtcRole || "peer", text });
    if (sent > 0) {
      appendRtcClipLog(`You (${rtcRole || "local"})`, text);
      $("rtcClipInput").value = "";
      toast(`Sent to ${sent} peer(s) over P2P DataChannel`);
    } else {
      toast("No open WebRTC DataChannel peer yet");
    }
  });

  // Auth Modal
  $("authActionBtn").addEventListener("click", openAuthModal);
  $("authCancelBtn").addEventListener("click", closeAuthModal);
  $("authModal").addEventListener("click", (e) => {
    if (e.target === $("authModal")) closeAuthModal();
  });
  $("authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const tok = $("authTokenInput").value.trim();
    try {
      const res = await fetch("/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: tok }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || "Invalid access key");
      }
      authToken = tok;
      if (tok) localStorage.setItem(STORAGE_TOKEN_KEY, tok);
      else localStorage.removeItem(STORAGE_TOKEN_KEY);
      closeAuthModal();
      toast("Operator session unlocked");
      connectWebSocket();
      await Promise.all([refreshStatus(), refreshMessages(), refreshCommands()]);
    } catch (err) {
      toast(err.message);
    }
  });
  $("authLogoutBtn").addEventListener("click", async () => {
    await fetch("/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
    authToken = "";
    localStorage.removeItem(STORAGE_TOKEN_KEY);
    closeAuthModal();
    toast("Signed out");
    location.reload();
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  if (location.pathname.startsWith("/admin")) {
    activeRoute = "/admin";
    if (location.hash) activeAdminTab = location.hash.slice(1);
  } else if (location.pathname.startsWith("/remote")) {
    activeRoute = "/remote";
  }
  wireEvents();
  applyRouteView();
  connectWebSocket();
  await Promise.all([refreshStatus(), refreshMessages(), refreshCommands()]);
  if (activeRoute === "/admin") selectAdminTab(activeAdminTab);
  else if (activeRoute === "/remote") void refreshRtcRooms();
}

void boot();
