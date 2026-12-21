import test from "node:test";
import assert from "node:assert/strict";
import {
  mapVideoClientPoint,
  mintCloudflareTurnIceServers,
  parseRtcControlMessage,
  parseRtcSignalMessage,
  sanitizeRtcPlatform,
  sanitizeRtcRole,
  sanitizeRtcRoom,
} from "../src/webrtc.ts";

test("sanitizeRtcRoom, sanitizeRtcRole, and sanitizeRtcPlatform enforce safe identifiers", () => {
  assert.equal(sanitizeRtcRoom("Mac-Mini_01"), "mac-mini_01");
  assert.equal(sanitizeRtcRoom("!!!"), "desktop");
  assert.equal(sanitizeRtcRole("host"), "host");
  assert.equal(sanitizeRtcRole("viewer"), "viewer");
  assert.equal(sanitizeRtcRole("other"), "viewer");
  assert.equal(sanitizeRtcPlatform("macOS!"), "macos");
  assert.equal(sanitizeRtcPlatform(""), "browser");
});

test("mapVideoClientPoint accounts for object-fit contain letterboxing and pillarboxing", () => {
  // 16:9 video (1920x1080) inside a square 400x400 container -> letterboxed vertically: contentY=87.5, contentH=225
  const center = mapVideoClientPoint({
    clientX: 200,
    clientY: 200,
    rectLeft: 0,
    rectTop: 0,
    rectWidth: 400,
    rectHeight: 400,
    videoWidth: 1920,
    videoHeight: 1080,
  });
  assert.equal(center.inside, true);
  assert.equal(center.x, 0.5);
  assert.equal(center.y, 0.5);

  const inTopLetterbox = mapVideoClientPoint({
    clientX: 200,
    clientY: 20,
    rectLeft: 0,
    rectTop: 0,
    rectWidth: 400,
    rectHeight: 400,
    videoWidth: 1920,
    videoHeight: 1080,
  });
  assert.equal(inTopLetterbox.inside, false);
  assert.equal(inTopLetterbox.y, 0);
});

test("parseRtcControlMessage validates remote input, profile switch, caps, and clipboard payloads", () => {
  assert.deepEqual(parseRtcControlMessage('{"type":"input","kind":"move","x":1.5,"y":-0.2}'), {
    type: "input",
    kind: "move",
    x: 1,
    y: 0,
  });
  assert.deepEqual(parseRtcControlMessage('{"type":"input","kind":"click","x":0.25,"y":0.75,"button":"right"}'), {
    type: "input",
    kind: "click",
    x: 0.25,
    y: 0.75,
    button: "right",
  });
  assert.deepEqual(parseRtcControlMessage('{"type":"input","kind":"hotkey","keys":["Meta","c"]}'), {
    type: "input",
    kind: "hotkey",
    keys: ["Meta", "c"],
  });
  assert.deepEqual(parseRtcControlMessage('{"type":"input","kind":"text","text":"你好 Erebus"}'), {
    type: "input",
    kind: "text",
    text: "你好 Erebus",
  });
  assert.deepEqual(parseRtcControlMessage('{"type":"set_profile","profile":"turn-720p"}'), {
    type: "set_profile",
    profile: "turn-720p",
  });
  assert.deepEqual(
    parseRtcControlMessage('{"type":"host_caps","control":true,"platform":"macOS","screen":{"width":3840,"height":2160},"profile":"balanced-1080p"}'),
    {
      type: "host_caps",
      control: true,
      platform: "macos",
      screen: { width: 3840, height: 2160 },
      profile: "balanced-1080p",
    },
  );
  assert.equal(parseRtcControlMessage('{"type":"input","kind":"exec"}'), null);
  assert.equal(parseRtcControlMessage("bad"), null);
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
