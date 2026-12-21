#!/usr/bin/env node
/**
 * Erebus Unattended WebRTC Remote Host Daemon
 *
 * Connects to an Erebus Durable Object (`/api/rtc/ws`) with Bearer auth, mints fresh
 * Cloudflare Free TURN credentials (`/api/rtc/ice`) per peer, streams hardware-accelerated
 * H.264 desktop video only while Viewers are attached (0% CPU when idle), and executes
 * real OS mouse/keyboard & clipboard commands received over the encrypted WebRTC DataChannel.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpPacket } from "werift";
import { ScreenRtpStreamer, STREAM_PROFILES } from "./capture.mjs";
import { OsInputController, detectPlatformName, readOsClipboard, writeOsClipboard } from "./input.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-control") out.noControl = true;
    else if (a === "--url" && argv[i + 1]) out.url = argv[++i];
    else if (a === "--token" && argv[i + 1]) out.token = argv[++i];
    else if (a === "--room" && argv[i + 1]) out.room = argv[++i];
    else if (a === "--agent" && argv[i + 1]) out.agent = argv[++i];
    else if (a === "--label" && argv[i + 1]) out.label = argv[++i];
    else if (a === "--profile" && argv[i + 1]) out.profile = argv[++i];
    else if (a === "--screen" && argv[i + 1]) out.screen = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

function loadRepoSecretToken() {
  try {
    const secPath = path.resolve(__dirname, "..", "..", ".secrets");
    if (!fs.existsSync(secPath)) return "";
    const parsed = JSON.parse(fs.readFileSync(secPath, "utf8"));
    return String(parsed.EREBUS_TOKEN || "").trim();
  } catch {
    return "";
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Usage: node host/src/index.mjs [options]
  --url <https://erebus.example.com>   Erebus Worker base URL (or env EREBUS_URL)
  --token <EREBUS_TOKEN>               Operator Bearer token (or env EREBUS_TOKEN / ../.secrets)
  --room <slug>                        WebRTC room slug (default: desktop)
  --agent <slug>                       DO shard ID (default: primary)
  --label <name>                       Display label in /remote (default: hostname)
  --profile <name>                     turn-720p | balanced-1080p | lan-hd | lan-native
  --screen <index>                     macOS avfoundation screen index (auto-detected if omitted)
  --no-control                         Disable OS mouse/keyboard injection (view-only host)
`);
  process.exit(0);
}

const BASE_URL = (args.url || process.env.EREBUS_URL || "https://erebus.yuchu.me").replace(/\/+$/, "");
const TOKEN = (args.token || process.env.EREBUS_TOKEN || loadRepoSecretToken()).trim();
const ROOM = (args.room || process.env.EREBUS_ROOM || "desktop").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "") || "desktop";
const AGENT_ID = (args.agent || process.env.EREBUS_AGENT_ID || "primary").trim().toLowerCase() || "primary";
const LABEL = (args.label || process.env.EREBUS_LABEL || os.hostname().replace(/\.local$/, "")).trim().slice(0, 48);
const INITIAL_PROFILE = STREAM_PROFILES[args.profile || process.env.EREBUS_PROFILE || "balanced-1080p"]
  ? (args.profile || process.env.EREBUS_PROFILE || "balanced-1080p")
  : "balanced-1080p";
const SCREEN_INDEX = String(args.screen || process.env.EREBUS_SCREEN_INDEX || "").trim();
const ALLOW_CONTROL = !args.noControl && process.env.EREBUS_ALLOW_CONTROL !== "false";

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function flattenIceServers(rawList) {
  const out = [];
  for (const entry of rawList || []) {
    const urls = Array.isArray(entry.urls) ? entry.urls : entry.urls ? [entry.urls] : [];
    for (const u of urls) {
      const item = { urls: u };
      if (entry.username) item.username = entry.username;
      if (entry.credential) item.credential = entry.credential;
      out.push(item);
    }
  }
  return out.length > 0 ? out : [{ urls: "stun:stun.cloudflare.com:3478" }];
}

async function fetchIceServers() {
  const headers = { "X-Erebus-Agent": AGENT_ID };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const resp = await fetch(`${BASE_URL}/api/rtc/ice?ttl=3600`, { headers });
  if (!resp.ok) {
    throw new Error(`GET /api/rtc/ice HTTP ${resp.status}`);
  }
  const data = await resp.json();
  return {
    mode: data.mode || "stun-only",
    iceServers: flattenIceServers(data.iceServers),
  };
}

const inputCtrl = new OsInputController({ enabled: ALLOW_CONTROL, log });
await inputCtrl.init();

const peers = new Map(); // viewerPeerId -> { pc, dc, track }
const offersInFlight = new Map(); // viewerPeerId -> timestamp
let idleStopTimer = null;

const streamer = new ScreenRtpStreamer({
  profile: INITIAL_PROFILE,
  screenIndex: SCREEN_INDEX,
  log,
  onRtpPacket: (buf) => {
    if (peers.size === 0) return;
    let pkt;
    try {
      pkt = RtpPacket.deSerialize(buf);
    } catch {
      return;
    }
    for (const peer of peers.values()) {
      try {
        peer.track.writeRtp(pkt);
      } catch {}
    }
  },
});

function broadcastHostCaps() {
  const caps = inputCtrl.capabilities;
  const payload = JSON.stringify({
    type: "host_caps",
    control: caps.control,
    trusted: caps.trusted,
    platform: caps.platform,
    screen: caps.screen,
    profile: streamer.profile,
    profiles: Object.keys(STREAM_PROFILES),
  });
  for (const peer of peers.values()) {
    if (peer.dc && peer.dc.readyState === "open") {
      try {
        peer.dc.send(payload);
      } catch {}
    }
  }
}

function scheduleIdleCaptureStop() {
  clearTimeout(idleStopTimer);
  if (peers.size === 0) {
    idleStopTimer = setTimeout(() => {
      if (peers.size === 0) streamer.stop();
    }, 5000);
  }
}

let ws = null;
let wsPingTimer = null;
let reconnectDelay = 1500;
let shuttingDown = false;

function sendSignal(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function closePeer(peerId) {
  const entry = peers.get(peerId);
  if (!entry) return;
  peers.delete(peerId);
  try {
    entry.dc?.close();
  } catch {}
  try {
    entry.pc?.close();
  } catch {}
  log(`[rtc] Peer closed (${peerId}); active viewers=${peers.size}`);
  scheduleIdleCaptureStop();
}

async function createOfferForViewer(viewerId, { force = false } = {}) {
  const now = Date.now();
  const prevTs = offersInFlight.get(viewerId) || 0;
  // Deduplicate simultaneous peer_joined + request_offer signals for the same viewer.
  if (!force && now - prevTs < 4000) {
    log(`[rtc] Skipping duplicate offer for ${viewerId} (${now - prevTs}ms since previous)`);
    return;
  }
  offersInFlight.set(viewerId, now);

  closePeer(viewerId);
  clearTimeout(idleStopTimer);

  let ice = { mode: "stun-only", iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] };
  try {
    ice = await fetchIceServers();
  } catch (err) {
    log(`[rtc] ICE refresh warning: ${err.message}`);
  }

  // If another newer offer superseded us while awaiting ICE, abort cleanly.
  if (offersInFlight.get(viewerId) !== now) return;

  const pc = new RTCPeerConnection({
    iceServers: ice.iceServers,
    codecs: {
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/H264",
          clockRate: 90000,
          payloadType: 96,
          parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
          rtcpFeedback: [
            { type: "nack" },
            { type: "nack", parameter: "pli" },
            { type: "ccm", parameter: "fir" },
            { type: "goog-remb" },
          ],
        }),
      ],
    },
  });

  const track = new MediaStreamTrack({ kind: "video" });
  pc.addTransceiver(track, { direction: "sendonly" });

  const dc = pc.createDataChannel("erebus-sync", { ordered: true });
  const entry = { pc, dc, track };
  peers.set(viewerId, entry);

  dc.stateChanged.subscribe((state) => {
    if (state === "open") {
      log(`[dc] Open with ${viewerId}`);
      broadcastHostCaps();
    }
  });

  let loggedFirstInput = false;
  dc.onMessage.subscribe(async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw || "{}"));
    } catch {
      return;
    }
    if (msg.type === "input") {
      if (!loggedFirstInput) {
        loggedFirstInput = true;
        log(`[input] Receiving remote input from ${viewerId} (first=${msg.kind}, trusted=${inputCtrl.capabilities.trusted})`);
      }
      inputCtrl.send(msg);
    } else if (msg.type === "set_profile" && typeof msg.profile === "string" && STREAM_PROFILES[msg.profile]) {
      log(`[rtc] Viewer ${viewerId} requested profile switch -> ${msg.profile}`);
      await streamer.setProfile(msg.profile);
      broadcastHostCaps();
    } else if (msg.type === "clipboard" && typeof msg.text === "string") {
      const ok = writeOsClipboard(msg.text);
      log(`[clip] Synced ${msg.text.length} chars from ${viewerId} -> OS clipboard (${ok ? "ok" : "skipped"})`);
    } else if (msg.type === "clipboard_pull") {
      const text = readOsClipboard();
      if (text && dc.readyState === "open") {
        try {
          dc.send(JSON.stringify({ type: "clipboard", from: LABEL, text: text.slice(0, 32 * 1024) }));
        } catch {}
      }
    }
  });

  pc.onIceCandidate.subscribe((cand) => {
    if (cand) {
      sendSignal({
        type: "ice",
        to: viewerId,
        candidate: {
          candidate: cand.candidate,
          sdpMid: cand.sdpMid,
          sdpMLineIndex: cand.sdpMLineIndex,
        },
      });
    }
  });

  pc.connectionStateChange.subscribe((state) => {
    log(`[rtc] Peer ${viewerId} connectionState=${state} (ICE=${ice.mode})`);
    if (state === "failed" || state === "closed" || state === "disconnected") {
      setTimeout(() => {
        const cur = peers.get(viewerId);
        if (cur && cur.pc === pc && (pc.connectionState === "failed" || pc.connectionState === "closed" || pc.connectionState === "disconnected")) {
          closePeer(viewerId);
        }
      }, state === "disconnected" ? 5000 : 0);
    }
  });

  await streamer.start();

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendSignal({
    type: "offer",
    to: viewerId,
    sdp: { type: offer.type, sdp: offer.sdp },
  });
  log(`[rtc] Sent H.264 offer to viewer ${viewerId}`);
}

function connectSignaling() {
  if (shuttingDown) return;
  const wsBase = BASE_URL.replace(/^http/, "ws");
  const params = new URLSearchParams({
    agent: AGENT_ID,
    room: ROOM,
    role: "host",
    label: LABEL,
    control: inputCtrl.capabilities.control ? "1" : "0",
    platform: detectPlatformName(),
  });
  const wsUrl = `${wsBase}/api/rtc/ws?${params.toString()}`;
  const headers = { "X-Erebus-Agent": AGENT_ID };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;

  log(`[ws] Connecting to ${BASE_URL}/api/rtc/ws (room="${ROOM}", label="${LABEL}", control=${inputCtrl.capabilities.control})`);
  const sock = new WebSocket(wsUrl, { headers });
  ws = sock;

  sock.on("open", () => {
    reconnectDelay = 1500;
    log(`[ws] Connected and standing by (0% CPU until a Viewer joins)`);
    clearInterval(wsPingTimer);
    wsPingTimer = setInterval(() => {
      if (sock.readyState === WebSocket.OPEN) {
        try {
          sock.send("ping");
        } catch {}
      }
    }, 30_000);
  });

  sock.on("message", async (raw) => {
    const str = raw.toString("utf8");
    if (str === "pong") return;
    let msg;
    try {
      msg = JSON.parse(str);
    } catch {
      return;
    }

    try {
      if (msg.type === "rtc_welcome") {
        log(`[ws] Joined room "${msg.room}" as ${msg.peer_id} (${(msg.peers || []).length} existing peer(s))`);
        for (const p of msg.peers || []) {
          if (p.role === "viewer" && p.peer_id) {
            await createOfferForViewer(p.peer_id);
          }
        }
      } else if (msg.type === "peer_joined" && msg.role === "viewer" && msg.peer_id) {
        log(`[ws] Viewer joined: ${msg.peer_id}`);
        await createOfferForViewer(msg.peer_id);
      } else if (msg.type === "request_offer" && msg.from) {
        await createOfferForViewer(msg.from);
      } else if (msg.type === "answer" && msg.from && msg.sdp) {
        const entry = peers.get(msg.from);
        if (entry && entry.pc.signalingState === "have-local-offer") {
          await entry.pc.setRemoteDescription(msg.sdp);
        }
      } else if (msg.type === "ice" && msg.from && msg.candidate) {
        const entry = peers.get(msg.from);
        if (entry && msg.candidate.candidate) {
          await entry.pc.addIceCandidate(msg.candidate).catch(() => {});
        }
      } else if (msg.type === "peer_left" && msg.peer_id) {
        closePeer(msg.peer_id);
      }
    } catch (err) {
      log(`[rtc] Signal handling error (${msg.type}): ${err.message}`);
    }
  });

  sock.on("close", (code, reason) => {
    clearInterval(wsPingTimer);
    if (ws === sock) ws = null;
    if (shuttingDown) return;
    log(`[ws] Disconnected (code=${code} ${reason.toString("utf8")}); reconnecting in ${reconnectDelay}ms...`);
    setTimeout(connectSignaling, reconnectDelay);
    reconnectDelay = Math.min(30_000, Math.round(reconnectDelay * 1.7));
  });

  sock.on("error", (err) => {
    log(`[ws] Error: ${err.message}`);
  });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log("Shutting down Erebus Remote Host...");
  clearInterval(wsPingTimer);
  clearTimeout(idleStopTimer);
  for (const id of [...peers.keys()]) closePeer(id);
  streamer.destroy();
  inputCtrl.close();
  try {
    ws?.close();
  } catch {}
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

connectSignaling();
