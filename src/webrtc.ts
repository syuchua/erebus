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
  joinedAt: number;
}

export type RtcSignalPayload =
  | { type: "offer"; to?: string; sdp: unknown }
  | { type: "answer"; to?: string; sdp: unknown }
  | { type: "ice"; to?: string; candidate: unknown }
  | { type: "request_offer"; to?: string }
  | { type: "ping" };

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
