const $ = (id) => document.getElementById(id);

let authToken = sessionStorage.getItem("erebus_token") || "";
let activeAbort = null;
let busy = false;

// ---------------------------------------------------------------------------
// Authenticated Fetch Helper
// ---------------------------------------------------------------------------
function apiHeaders(extra = {}) {
  return {
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    ...extra,
  };
}

async function apiJson(path, opts = {}) {
  const resp = await fetch(path, {
    ...opts,
    headers: apiHeaders({ "Content-Type": "application/json", ...(opts.headers || {}) }),
  });
  if (resp.status === 401) {
    $("authDialog").showModal();
    throw new Error("Unauthorized — set EREBUS_TOKEN via Auth button.");
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

// ---------------------------------------------------------------------------
// XSS-safe Pure-DOM Markdown Renderer (zero innerHTML)
// ---------------------------------------------------------------------------
function appendInline(parent, text) {
  const re = /(`[^`\n]+`)|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    if (m[1]) {
      const c = document.createElement("code");
      c.textContent = m[1].slice(1, -1);
      parent.append(c);
    } else if (m[2]) {
      const s = document.createElement("strong");
      s.textContent = m[3];
      parent.append(s);
    } else if (m[4]) {
      const e = document.createElement("em");
      e.textContent = m[5];
      parent.append(e);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function renderMarkdown(source) {
  const frag = document.createDocumentFragment();
  if (!source) return frag;
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = /^(`{3,})\s*([^\s`]*)\s*$/.exec(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(fence[1])) body.push(lines[i++]);
      if (i < lines.length) i++;
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = body.join("\n");
      pre.append(code);
      frag.append(pre);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInline(li, lines[i].replace(/^[-*]\s+/, ""));
        ul.append(li);
        i++;
      }
      frag.append(ul);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(`{3,}|[-*]\s+)/.test(lines[i])) {
      para.push(lines[i++]);
    }
    if (para.length === 0) para.push(lines[i++]);
    const p = document.createElement("p");
    appendInline(p, para.join("\n"));
    frag.append(p);
  }
  return frag;
}

// ---------------------------------------------------------------------------
// Chat Feed Rendering
// ---------------------------------------------------------------------------
function scrollFeed() {
  const f = $("chatFeed");
  f.scrollTop = f.scrollHeight;
}

function clearWelcome() {
  $("chatFeed").querySelector(".welcome")?.remove();
}

function showWelcome() {
  const f = $("chatFeed");
  f.replaceChildren();
  const w = document.createElement("div");
  w.className = "welcome";
  const h = document.createElement("h2");
  h.textContent = "EREBUS // BLACKWALL EDGE";
  const p = document.createElement("p");
  p.textContent =
    "Zero-VPS autonomous personal agent running zpi-core.wasm inside a Cloudflare SQLite Durable Object. Configure your model in Config, save memories, schedule alarms, or mount your laptop over MCP.";
  w.append(h, p);
  f.append(w);
}

function addMsg(role, text = "") {
  clearWelcome();
  const box = document.createElement("div");
  box.className = `msg msg-${role}`;
  if (role === "user" || role === "assistant") {
    const r = document.createElement("div");
    r.className = "msg-role";
    r.textContent = role === "user" ? "OPERATOR" : "EREBUS";
    box.append(r);
  }
  let thinkingPre = null;
  let thinkingDetails = null;
  const body = document.createElement("div");
  body.className = role === "assistant" ? "md" : "";
  if (text) {
    if (role === "assistant") body.append(renderMarkdown(text));
    else body.textContent = text;
  }
  box.append(body);
  $("chatFeed").append(box);
  scrollFeed();

  let raw = text;
  return {
    appendThinking(chunk) {
      if (!thinkingPre) {
        thinkingDetails = document.createElement("details");
        thinkingDetails.className = "thinking";
        thinkingDetails.open = true;
        const s = document.createElement("summary");
        s.textContent = "Thinking";
        thinkingPre = document.createElement("pre");
        thinkingDetails.append(s, thinkingPre);
        body.before(thinkingDetails);
      }
      thinkingPre.textContent += chunk;
      scrollFeed();
    },
    appendText(chunk) {
      raw += chunk;
      body.replaceChildren(renderMarkdown(raw));
      scrollFeed();
    },
    finish() {
      if (thinkingDetails) thinkingDetails.open = false;
    },
  };
}

function addToolCard(name, args, isMcp = false) {
  clearWelcome();
  const d = document.createElement("details");
  d.className = "tool-card";
  const s = document.createElement("summary");
  const dot = document.createElement("span");
  dot.className = "dot busy";
  const lbl = document.createElement("span");
  lbl.textContent = name;
  const tag = document.createElement("span");
  tag.className = "tool-tag";
  tag.textContent = isMcp ? "MCP" : "EDGE";
  const meta = document.createElement("span");
  meta.className = "tool-meta";
  meta.textContent = "running…";
  s.append(dot, lbl, tag, meta);
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify(args ?? {}, null, 2);
  d.append(s, pre);
  $("chatFeed").append(d);
  scrollFeed();
  return {
    finish({ output, is_error, indexed, bytes_saved }) {
      dot.className = `dot ${is_error ? "err" : "ok"}`;
      meta.textContent = `${is_error ? "error" : "ok"}${indexed ? ` · BM25 saved ${(bytes_saved / 1024).toFixed(1)} KiB` : ""}`;
      const out = document.createElement("pre");
      out.textContent = output || "(empty)";
      d.append(out);
      scrollFeed();
    },
  };
}

function setBusy(v, badge = "IDLE") {
  busy = v;
  $("runDot").className = `dot ${v ? "busy" : "live"}`;
  $("statusBadge").textContent = badge;
  $("sendBtn").disabled = v;
  $("stopBtn").hidden = !v;
}

// ---------------------------------------------------------------------------
// Data Refreshers
// ---------------------------------------------------------------------------
function fmtBytes(n) {
  if (!n) return "0 B";
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} B`;
}

async function refreshStatus() {
  const st = await apiJson("/api/status");
  $("healthDot").className = "dot ok";
  $("statWasm").textContent = `wasm ${st.wasm.version}`;
  $("statModel").textContent = `${st.config.provider} · ${st.config.model}`;
  const saved = st.stats?.context_mode?.bytes_saved_total || 0;
  $("statBm25").textContent = `BM25 ${fmtBytes(saved)}`;
  $("statCounts").textContent = `${st.counts.memories} mem · ${st.counts.active_schedules} alarms · ${st.counts.enabled_mcp_servers} mcp`;

  $("cfgProvider").value = st.config.provider;
  $("cfgEndpoint").value = st.config.endpoint;
  $("cfgModel").value = st.config.model;
  $("cfgThinking").value = st.config.thinking_level;
  $("cfgContext").value = st.config.context_mode;
  $("cfgSystem").value = st.config.system_prompt;
  $("cfgTelegramChat").value = st.config.telegram_chat_id || "";
  $("cfgKeyHint").textContent = st.config.has_api_key ? `(configured: ${st.config.api_key_hint})` : "(not set)";
  $("inboundMcpUrl").textContent = `${location.origin}/mcp`;
  return st;
}

async function refreshMessages() {
  const data = await apiJson("/api/messages?limit=80");
  const msgs = data.messages || [];
  if (msgs.length === 0) {
    showWelcome();
    return;
  }
  $("chatFeed").replaceChildren();
  for (const m of msgs) {
    if (m.role === "user") {
      addMsg("user", m.text);
    } else if (m.role === "assistant") {
      const card = addMsg("assistant");
      if (m.thinking) {
        card.appendThinking(m.thinking);
        card.finish();
      }
      if (m.text) card.appendText(m.text);
    }
  }
}

async function refreshMemories(q = "") {
  const data = await apiJson(`/api/memories${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  const list = $("memList");
  list.replaceChildren();
  const rows = data.memories || [];
  if (rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "No SQLite memories yet.";
    list.append(empty);
    return;
  }
  for (const m of rows) {
    const c = document.createElement("div");
    c.className = "card";
    const head = document.createElement("div");
    head.className = "card-head";
    const t = document.createElement("span");
    t.className = "card-title";
    t.textContent = `#${m.id} ${m.title}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mini-btn danger";
    del.textContent = "×";
    del.onclick = async () => {
      await apiJson(`/api/memories/${m.id}`, { method: "DELETE" });
      await Promise.all([refreshMemories($("memSearch").value.trim()), refreshStatus()]);
    };
    head.append(t, del);
    const body = document.createElement("div");
    body.className = "card-body";
    body.textContent = m.content;
    const meta = document.createElement("div");
    meta.className = "card-meta";
    meta.textContent = `${m.tags ? `[${m.tags}] · ` : ""}${new Date(m.updated_at).toLocaleString()}`;
    c.append(head, body, meta);
    list.append(c);
  }
}

async function refreshSchedules() {
  const [sData, aData] = await Promise.all([apiJson("/api/schedules"), apiJson("/api/activity")]);
  const list = $("alarmList");
  list.replaceChildren();
  const rows = sData.schedules || [];
  if (rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "No Durable Object alarms scheduled.";
    list.append(empty);
  } else {
    for (const s of rows) {
      const c = document.createElement("div");
      c.className = "card";
      const head = document.createElement("div");
      head.className = "card-head";
      const t = document.createElement("span");
      t.className = "card-title";
      t.textContent = `#${s.id} [${s.enabled ? "ACTIVE" : "DONE"}] ${s.name}`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "mini-btn danger";
      del.textContent = "×";
      del.onclick = async () => {
        await apiJson(`/api/schedules/${s.id}`, { method: "DELETE" });
        await Promise.all([refreshSchedules(), refreshStatus()]);
      };
      head.append(t, del);
      const body = document.createElement("div");
      body.className = "card-body";
      body.textContent = s.prompt;
      const meta = document.createElement("div");
      meta.className = "card-meta";
      meta.textContent = `next: ${new Date(s.run_at).toLocaleString()}${s.interval_sec ? ` · every ${s.interval_sec}s` : " · one-shot"}`;
      c.append(head, body, meta);
      if (s.last_result) {
        const res = document.createElement("div");
        res.className = "card-meta";
        res.textContent = `last: ${s.last_result.slice(0, 140)}`;
        c.append(res);
      }
      list.append(c);
    }
  }

  const actList = $("activityList");
  actList.replaceChildren();
  for (const a of (aData.activity || []).slice(0, 15)) {
    const c = document.createElement("div");
    c.className = "card";
    const meta = document.createElement("div");
    meta.className = "card-meta";
    meta.textContent = `${new Date(a.ts).toLocaleTimeString()} · [${a.kind}] ${a.summary}`;
    c.append(meta);
    actList.append(c);
  }
}

async function refreshMcpServers() {
  const data = await apiJson("/api/mcp-servers");
  const list = $("mcpList");
  list.replaceChildren();
  const rows = data.servers || [];
  if (rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "hint";
    empty.textContent = "No remote MCP servers mounted yet.";
    list.append(empty);
    return;
  }
  for (const s of rows) {
    const c = document.createElement("div");
    c.className = "card";
    const head = document.createElement("div");
    head.className = "card-head";
    const t = document.createElement("span");
    t.className = "card-title";
    t.textContent = `${s.name} ${s.has_token ? "🔒" : ""}`;
    const btns = document.createElement("div");
    btns.className = "panel-actions";
    const probe = document.createElement("button");
    probe.type = "button";
    probe.className = "mini-btn";
    probe.textContent = "Probe";
    const meta = document.createElement("div");
    meta.className = "card-meta";
    meta.textContent = s.url;
    probe.onclick = async () => {
      probe.disabled = true;
      meta.textContent = "Probing via zpi-core.wasm…";
      try {
        const r = await apiJson("/api/mcp-servers/probe", {
          method: "POST",
          body: JSON.stringify({ name: s.name }),
        });
        meta.textContent = `OK (${r.serverInfo?.name || s.name}) · ${r.tools.length} tool(s): ${r.tools.map((x) => x.name).join(", ")}`;
      } catch (err) {
        meta.textContent = `Failed: ${err.message}`;
      } finally {
        probe.disabled = false;
      }
    };
    const del = document.createElement("button");
    del.type = "button";
    del.className = "mini-btn danger";
    del.textContent = "×";
    del.onclick = async () => {
      await apiJson(`/api/mcp-servers/${encodeURIComponent(s.name)}`, { method: "DELETE" });
      await Promise.all([refreshMcpServers(), refreshStatus()]);
    };
    btns.append(probe, del);
    head.append(t, btns);
    c.append(head, meta);
    list.append(c);
  }
}

async function refreshAll() {
  await refreshStatus();
  await Promise.all([refreshMessages(), refreshMemories(), refreshSchedules(), refreshMcpServers()]);
}

// ---------------------------------------------------------------------------
// Streaming SSE Chat Submission
// ---------------------------------------------------------------------------
async function sendPrompt(prompt) {
  if (!prompt || busy) return;
  addMsg("user", prompt);
  setBusy(true, "THINKING");
  activeAbort = new AbortController();

  let reply = null;
  const toolCards = new Map();
  try {
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: apiHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ prompt }),
      signal: activeAbort.signal,
    });
    if (resp.status === 401) {
      $("authDialog").showModal();
      throw new Error("Unauthorized");
    }
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${resp.status}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let currentEvent = "message";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const payload = JSON.parse(line.slice(5).trim());
          if (currentEvent === "thinking_delta") {
            if (!reply) reply = addMsg("assistant");
            reply.appendThinking(payload.text || "");
          } else if (currentEvent === "text_delta") {
            setBusy(true, "STREAMING");
            if (!reply) reply = addMsg("assistant");
            reply.appendText(payload.text || "");
          } else if (currentEvent === "tool_start") {
            setBusy(true, `TOOL: ${payload.name}`);
            toolCards.set(payload.id, addToolCard(payload.name, payload.arguments, Boolean(payload.is_mcp)));
          } else if (currentEvent === "tool_end") {
            toolCards.get(payload.id)?.finish(payload);
          } else if (currentEvent === "error") {
            addMsg("error", payload.error || "Unknown error");
          } else if (currentEvent === "done") {
            reply?.finish();
          }
        }
      }
    }
    reply?.finish();
    setBusy(false, "IDLE");
    await Promise.all([refreshStatus(), refreshMemories(), refreshSchedules()]);
  } catch (err) {
    reply?.finish();
    addMsg("error", activeAbort?.signal.aborted ? "Aborted." : err.message || String(err));
    setBusy(false, "ERROR");
  } finally {
    activeAbort = null;
  }
}

// ---------------------------------------------------------------------------
// Wire Up Controls
// ---------------------------------------------------------------------------
document.querySelectorAll(".tab").forEach((btn) => {
  btn.onclick = () => {
    const name = btn.dataset.tab;
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    ["memory", "alarms", "mcp", "config"].forEach((k) => {
      $(`tab-${k}`).hidden = k !== name;
    });
  };
});

$("chatForm").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("promptInput").value.trim();
  if (!text || busy) return;
  $("promptInput").value = "";
  await sendPrompt(text);
};

$("promptInput").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("chatForm").requestSubmit();
  }
};

$("stopBtn").onclick = () => activeAbort?.abort();

$("rewindBtn").onclick = async () => {
  if (busy) return;
  const r = await apiJson("/api/rewind", { method: "POST", body: JSON.stringify({ turns: 1 }) });
  addMsg("system", `Rewound ${r.removed_turns} turn(s).`);
  await Promise.all([refreshMessages(), refreshStatus()]);
};

$("resetBtn").onclick = async () => {
  if (busy) return;
  await apiJson("/api/reset", { method: "POST" });
  showWelcome();
  await refreshStatus();
};

$("compactBtn").onclick = async () => {
  if (busy) return;
  setBusy(true, "COMPACTING");
  try {
    const r = await apiJson("/api/compact", { method: "POST", body: JSON.stringify({}) });
    addMsg("system", r.compacted ? `Compacted (${r.before_messages} → ${r.after_messages} msgs).` : "No compaction needed.");
    await refreshStatus();
  } catch (err) {
    addMsg("error", err.message);
  } finally {
    setBusy(false, "IDLE");
  }
};

$("memSearchBtn").onclick = () => refreshMemories($("memSearch").value.trim());
$("memSearch").onkeydown = (e) => {
  if (e.key === "Enter") { e.preventDefault(); refreshMemories($("memSearch").value.trim()); }
};

$("memForm").onsubmit = async (e) => {
  e.preventDefault();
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
  await Promise.all([refreshMemories(), refreshStatus()]);
};

$("alarmForm").onsubmit = async (e) => {
  e.preventDefault();
  await apiJson("/api/schedules", {
    method: "POST",
    body: JSON.stringify({
      name: $("alarmName").value.trim(),
      prompt: $("alarmPrompt").value.trim(),
      delay_seconds: Number($("alarmDelay").value) || 300,
      interval_sec: Number($("alarmInterval").value) || 0,
    }),
  });
  $("alarmName").value = "";
  $("alarmPrompt").value = "";
  await Promise.all([refreshSchedules(), refreshStatus()]);
};

$("mcpForm").onsubmit = async (e) => {
  e.preventDefault();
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
  await Promise.all([refreshMcpServers(), refreshStatus()]);
};

$("cfgForm").onsubmit = async (e) => {
  e.preventDefault();
  const patch = {
    provider: $("cfgProvider").value,
    endpoint: $("cfgEndpoint").value.trim(),
    model: $("cfgModel").value.trim(),
    thinking_level: $("cfgThinking").value,
    context_mode: $("cfgContext").value,
    system_prompt: $("cfgSystem").value,
    telegram_chat_id: $("cfgTelegramChat").value.trim(),
  };
  const key = $("cfgKey").value.trim();
  if (key) patch.api_key = key;
  await apiJson("/api/config", { method: "POST", body: JSON.stringify(patch) });
  $("cfgKey").value = "";
  $("cfgStatus").textContent = "Saved to Durable Object SQLite ✓";
  await refreshStatus();
};

$("authBtn").onclick = () => {
  $("authTokenInput").value = authToken;
  $("authDialog").showModal();
};
$("authCancelBtn").onclick = () => $("authDialog").close();
$("authForm").onsubmit = async (e) => {
  e.preventDefault();
  authToken = $("authTokenInput").value.trim();
  if (authToken) sessionStorage.setItem("erebus_token", authToken);
  else sessionStorage.removeItem("erebus_token");
  $("authDialog").close();
  await refreshAll().catch((err) => addMsg("error", err.message));
};

// Boot
refreshAll().catch((err) => {
  $("healthDot").className = "dot err";
  $("statWasm").textContent = "locked / error";
  showWelcome();
  addMsg("error", err.message);
});
