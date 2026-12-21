import test from "node:test";
import assert from "node:assert/strict";
import {
  mintCloudflareTurnIceServers,
  parseRtcSignalMessage,
  sanitizeRtcRole,
  sanitizeRtcRoom,
} from "../src/webrtc.ts";

test("sanitizeRtcRoom and sanitizeRtcRole enforce safe slugs and roles", () => {
  assert.equal(sanitizeRtcRoom("Mac-Mini_01"), "mac-mini_01");
  assert.equal(sanitizeRtcRoom("!!!"), "desktop");
  assert.equal(sanitizeRtcRole("host"), "host");
  assert.equal(sanitizeRtcRole("viewer"), "viewer");
  assert.equal(sanitizeRtcRole("other"), "viewer");
});

test("mintCloudflareTurnIceServers falls back to STUN when unconfigured and mints TURN when configured", async () => {
  const stun = await mintCloudflareTurnIceServers("", "");
  assert.equal(stun.mode, "stun-only");
  assert.ok(stun.iceServers.length >= 1);

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(String(init.body)) });
    return new Response(
      JSON.stringify({
        iceServers: [
          { urls: ["stun:stun.cloudflare.com:3478"] },
          { urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "u1", credential: "p1" },
        ],
      }),
      { status: 200 },
    );
  };

  const turn = await mintCloudflareTurnIceServers("turn-key-123", "turn-tok-xyz", {
    ttl: 7200,
    customIdentifier: "erebus-primary",
    fetchImpl: fakeFetch,
  });
  assert.equal(turn.mode, "cloudflare-turn");
  assert.equal(turn.ttl, 7200);
  assert.equal(turn.iceServers.length, 2);
  assert.match(calls[0].url, /turn-key-123\/credentials\/generate-ice-servers$/);
  assert.equal(calls[0].headers.Authorization, "Bearer turn-tok-xyz");
});

test("parseRtcSignalMessage validates signaling messages and rejects malformed or oversized payloads", () => {
  assert.deepEqual(parseRtcSignalMessage('{"type":"request_offer","to":"p1"}'), { type: "request_offer", to: "p1" });
  assert.deepEqual(parseRtcSignalMessage('{"type":"offer","to":"p2","sdp":{"type":"offer","sdp":"v=0"}}'), {
    type: "offer",
    to: "p2",
    sdp: { type: "offer", sdp: "v=0" },
  });
  assert.equal(parseRtcSignalMessage('{"type":"evil"}'), null);
  assert.equal(parseRtcSignalMessage("not-json"), null);
  assert.equal(parseRtcSignalMessage("x".repeat(70_000)), null);
});
