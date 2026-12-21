/**
 * Authenticated WebRTC signaling helpers + Cloudflare Realtime TURN credential minter.
 *
 * Uses Cloudflare's 1,000 GB/month free TURN egress when CF_TURN_KEY_ID & CF_TURN_API_TOKEN
 * are configured, falling back to public Cloudflare STUN for direct P2P when unset.
 */

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RtcIceConfig {
  mode: "cloudflare-turn" | "stun-only";
  iceServers: IceServerEntry[];
  ttl: number;
  note?: string;
}

export interface RtcPeerMeta {
  kind: "rtc";
  room: string;
  peerId: string;
  role: "host" | "viewer";
  label: string;
  control?: boolean;
  platform?: string;
  joinedAt: number;
}

export type RtcSignalPayload =
  | { type: "offer"; to?: string; sdp: unknown }
  | { type: "answer"; to?: string; sdp: unknown }
  | { type: "ice"; to?: string; candidate: unknown }
  | { type: "request_offer"; to?: string }
  | { type: "ping" };

export type RtcMouseButton = "left" | "right" | "middle";

export type RtcInputEvent =
  | { kind: "move"; x: number; y: number }
  | { kind: "mousedown" | "mouseup" | "click" | "dblclick"; x: number; y: number; button: RtcMouseButton }
  | { kind: "wheel"; x: number; y: number; dx: number; dy: number }
  | { kind: "keydown" | "keyup"; key: string; code: string; ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean }
  | { kind: "text"; text: string }
  | { kind: "hotkey"; keys: string[] };

export type RtcControlMessage =
  | { type: "clipboard"; text: string; from?: string }
  | { type: "clipboard_pull" }
  | {
      type: "host_caps";
      control: boolean;
      trusted?: boolean;
      platform: string;
      screen?: { width: number; height: number };
      profile?: string;
      profiles?: string[];
    }
  | { type: "set_profile"; profile: string }
  | ({ type: "input" } & RtcInputEvent);

const DEFAULT_STUN_SERVERS: IceServerEntry[] = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

export function sanitizeRtcRoom(raw?: string | null): string {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
  return s && /^[a-z0-9]/.test(s) ? s : "desktop";
}

export function sanitizeRtcRole(raw?: string | null): "host" | "viewer" {
  return String(raw || "").trim().toLowerCase() === "host" ? "host" : "viewer";
}

export function sanitizeRtcPlatform(raw?: string | null): string {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 16);
  return clean || "browser";
}

export function clampNorm(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, Number(v.toFixed(5))));
}

/**
 * Maps a client viewport coordinate (clientX, clientY) inside a `<video>` box
 * using `object-fit: contain` into normalized [0..1] remote desktop coordinates.
 */
export function mapVideoClientPoint(input: {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  videoWidth: number;
  videoHeight: number;
}): { x: number; y: number; inside: boolean } {
  const { clientX, clientY, rectLeft, rectTop, rectWidth, rectHeight, videoWidth, videoHeight } = input;
  if (rectWidth <= 0 || rectHeight <= 0) return { x: 0, y: 0, inside: false };

  let contentX = rectLeft;
  let contentY = rectTop;
  let contentW = rectWidth;
  let contentH = rectHeight;

  if (videoWidth > 0 && videoHeight > 0) {
    const boxRatio = rectWidth / rectHeight;
    const vidRatio = videoWidth / videoHeight;
    if (vidRatio > boxRatio) {
      contentW = rectWidth;
      contentH = rectWidth / vidRatio;
      contentY = rectTop + (rectHeight - contentH) / 2;
    } else {
      contentH = rectHeight;
      contentW = rectHeight * vidRatio;
      contentX = rectLeft + (rectWidth - contentW) / 2;
    }
  }

  const rawX = (clientX - contentX) / contentW;
  const rawY = (clientY - contentY) / contentH;
  const inside = rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1;
  return { x: clampNorm(rawX), y: clampNorm(rawY), inside };
}

export function parseRtcControlMessage(raw: string): RtcControlMessage | null {
  if (!raw || raw.length > 64 * 1024) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = String(obj?.type || "");
  if (type === "clipboard" && typeof obj.text === "string") {
    return {
      type: "clipboard",
      text: obj.text.slice(0, 32 * 1024),
      ...(typeof obj.from === "string" && obj.from.trim() ? { from: obj.from.trim().slice(0, 48) } : {}),
    };
  }
  if (type === "clipboard_pull") {
    return { type: "clipboard_pull" };
  }
  if (type === "set_profile" && typeof obj.profile === "string") {
    const profile = obj.profile.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32);
    return profile ? { type: "set_profile", profile } : null;
  }
  if (type === "host_caps") {
    const screenObj = obj.screen && typeof obj.screen === "object" ? (obj.screen as Record<string, unknown>) : null;
    const sw = Number(screenObj?.width || 0);
    const sh = Number(screenObj?.height || 0);
    const profiles = Array.isArray(obj.profiles)
      ? obj.profiles.map((p) => String(p || "").trim()).filter(Boolean).slice(0, 8)
      : undefined;
    return {
      type: "host_caps",
      control: Boolean(obj.control),
      ...(typeof obj.trusted === "boolean" ? { trusted: obj.trusted } : {}),
      platform: sanitizeRtcPlatform(typeof obj.platform === "string" ? obj.platform : "browser"),
      ...(sw > 0 && sh > 0 ? { screen: { width: Math.round(sw), height: Math.round(sh) } } : {}),
      ...(typeof obj.profile === "string" && obj.profile.trim() ? { profile: obj.profile.trim().slice(0, 32) } : {}),
      ...(profiles && profiles.length > 0 ? { profiles } : {}),
    };
  }
  if (type === "input") {
    const kind = String(obj.kind || "");
    if (kind === "move") {
      return { type: "input", kind: "move", x: clampNorm(obj.x), y: clampNorm(obj.y) };
    }
    if (kind === "mousedown" || kind === "mouseup" || kind === "click" || kind === "dblclick") {
      const btn = obj.button === "right" || obj.button === "middle" ? obj.button : "left";
      return { type: "input", kind, x: clampNorm(obj.x), y: clampNorm(obj.y), button: btn };
    }
    if (kind === "wheel") {
      const dx = Math.max(-2000, Math.min(2000, Math.round(Number(obj.dx) || 0)));
      const dy = Math.max(-2000, Math.min(2000, Math.round(Number(obj.dy) || 0)));
      return { type: "input", kind: "wheel", x: clampNorm(obj.x), y: clampNorm(obj.y), dx, dy };
    }
    if (kind === "keydown" || kind === "keyup") {
      const key = typeof obj.key === "string" ? obj.key.slice(0, 32) : "";
      const code = typeof obj.code === "string" ? obj.code.slice(0, 32) : "";
      if (!key && !code) return null;
      return {
        type: "input",
        kind,
        key,
        code,
        ctrl: Boolean(obj.ctrl),
        alt: Boolean(obj.alt),
        shift: Boolean(obj.shift),
        meta: Boolean(obj.meta),
      };
    }
    if (kind === "text" && typeof obj.text === "string" && obj.text.length > 0) {
      return { type: "input", kind: "text", text: obj.text.slice(0, 2000) };
    }
    if (kind === "hotkey" && Array.isArray(obj.keys)) {
      const keys = obj.keys.map((k) => String(k || "").trim().slice(0, 24)).filter(Boolean).slice(0, 6);
      if (keys.length === 0) return null;
      return { type: "input", kind: "hotkey", keys };
    }
  }
  return null;
}

export async function mintCloudflareTurnIceServers(
  keyId?: string,
  apiToken?: string,
  { ttl = 3600, customIdentifier, fetchImpl = fetch }: { ttl?: number; customIdentifier?: string; fetchImpl?: typeof fetch } = {},
): Promise<RtcIceConfig> {
  const cleanId = String(keyId || "").trim();
  const cleanTok = String(apiToken || "").trim();
  if (!cleanId || !cleanTok) {
    return {
      mode: "stun-only",
      iceServers: DEFAULT_STUN_SERVERS,
      ttl: 0,
      note: "Configure Cloudflare TURN Key ID & API Token in /admin → MCP & Bridges (or Worker secrets) for 1,000 GB/mo free NAT relay.",
    };
  }

  const safeTtl = Math.min(86400, Math.max(60, Math.floor(ttl)));
  const body: Record<string, unknown> = { ttl: safeTtl };
  if (customIdentifier?.trim()) body.customIdentifier = customIdentifier.trim().slice(0, 64);

  const resp = await fetchImpl(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cleanId)}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cleanTok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Cloudflare TURN API HTTP ${resp.status}${errText ? `: ${errText.slice(0, 180)}` : ""}`);
  }
  const data = (await resp.json()) as { iceServers?: IceServerEntry[] | IceServerEntry };
  const list = Array.isArray(data?.iceServers)
    ? data.iceServers
    : data?.iceServers
      ? [data.iceServers]
      : DEFAULT_STUN_SERVERS;
  return {
    mode: "cloudflare-turn",
    iceServers: list,
    ttl: safeTtl,
  };
}

export function parseRtcSignalMessage(raw: string): RtcSignalPayload | null {
  if (!raw || raw.length > 64 * 1024) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = String(obj?.type || "");
  const to = typeof obj.to === "string" && obj.to.trim() ? obj.to.trim().slice(0, 64) : undefined;
  if (type === "ping") return { type: "ping" };
  if (type === "request_offer") return { type: "request_offer", to };
  if (type === "offer" && obj.sdp) return { type: "offer", to, sdp: obj.sdp };
  if (type === "answer" && obj.sdp) return { type: "answer", to, sdp: obj.sdp };
  if (type === "ice" && obj.candidate !== undefined) return { type: "ice", to, candidate: obj.candidate };
  return null;
}
