import { spawn, execFileSync } from "node:child_process";
import dgram from "node:dgram";

export const STREAM_PROFILES = {
  "turn-720p": { maxWidth: 1280, maxHeight: 720, fps: 30, bitrateKbps: 1200 },
  "balanced-1080p": { maxWidth: 1920, maxHeight: 1080, fps: 30, bitrateKbps: 2500 },
  "lan-hd": { maxWidth: 2560, maxHeight: 1440, fps: 60, bitrateKbps: 6000 },
  "lan-native": { maxWidth: 3840, maxHeight: 2160, fps: 60, bitrateKbps: 12000 },
};

/**
 * Auto-detects the first macOS AVFoundation screen device index (e.g. "[1] Capture screen 0").
 */
export function detectMacScreenDevice(ffmpegBin = "ffmpeg") {
  try {
    execFileSync(ffmpegBin, ["-f", "avfoundation", "-list_devices", "true", "-i", ""], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
  } catch (err) {
    const stderr = String(err?.stderr || "");
    const m = /\[(\d+)\]\s+Capture screen 0/i.exec(stderr) || /\[(\d+)\]\s+Capture screen/i.exec(stderr);
    if (m) return m[1];
  }
  return "1";
}

export function buildFfmpegArgs({
  profileName = "balanced-1080p",
  rtpPort,
  payloadType = 96,
  ssrc = 11111111,
  screenIndex = "",
  display = process.env.DISPLAY || ":0.0",
  ffmpegBin = "ffmpeg",
}) {
  const p = STREAM_PROFILES[profileName] || STREAM_PROFILES["balanced-1080p"];
  const scaleFilter =
    `fps=${p.fps},scale='min(${p.maxWidth},iw)':'min(${p.maxHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p`;
  const maxRate = `${p.bitrateKbps}k`;
  const bufSize = `${Math.max(400, Math.round(p.bitrateKbps / 2))}k`;

  const commonPrefix = [
    "-hide_banner",
    "-loglevel", "warning",
    "-probesize", "10M",
    "-analyzeduration", "0",
    "-fflags", "nobuffer",
    "-flags", "low_delay",
  ];
  const commonOut = [
    "-an",
    "-payload_type", String(payloadType),
    "-ssrc", String(ssrc),
    "-f", "rtp",
    `rtp://127.0.0.1:${rtpPort}?pkt_size=1200`,
  ];

  if (process.platform === "darwin") {
    const idx = screenIndex || detectMacScreenDevice(ffmpegBin);
    const macFilter =
      `fps=${p.fps},scale='min(${p.maxWidth},iw)':'min(${p.maxHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    return [
      ...commonPrefix,
      "-f", "avfoundation",
      "-pixel_format", "nv12",
      "-capture_cursor", "1",
      "-framerate", String(p.fps),
      "-i", `${idx}:none`,
      "-vf", macFilter,
      "-c:v", "h264_videotoolbox",
      "-realtime", "1",
      "-allow_sw", "1",
      "-profile:v", "baseline",
      "-b:v", maxRate,
      "-maxrate", maxRate,
      "-bufsize", bufSize,
      "-g", String(p.fps),
      "-bf", "0",
      ...commonOut,
    ];
  }

  if (process.platform === "win32") {
    return [
      ...commonPrefix,
      "-f", "gdigrab",
      "-framerate", String(p.fps),
      "-draw_mouse", "1",
      "-i", "desktop",
      "-vf", scaleFilter,
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-tune", "zerolatency",
      "-profile:v", "baseline",
      "-level", "3.1",
      "-x264-params", `repeat-headers=1:keyint=${p.fps}:min-keyint=${p.fps}`,
      "-b:v", maxRate,
      "-maxrate", maxRate,
      "-bufsize", bufSize,
      "-bf", "0",
      ...commonOut,
    ];
  }

  // Linux X11
  return [
    ...commonPrefix,
    "-f", "x11grab",
    "-framerate", String(p.fps),
    "-draw_mouse", "1",
    "-i", display,
    "-vf", scaleFilter,
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-profile:v", "baseline",
    "-level", "3.1",
    "-x264-params", `repeat-headers=1:keyint=${p.fps}:min-keyint=${p.fps}`,
    "-b:v", maxRate,
    "-maxrate", maxRate,
    "-bufsize", bufSize,
    "-bf", "0",
    ...commonOut,
  ];
}

/**
 * On-demand FFmpeg -> local UDP H.264 RTP screen streamer.
 * Consumes 0% CPU when no viewers are attached and restarts seamlessly on profile switches.
 */
export class ScreenRtpStreamer {
  constructor({ profile = "balanced-1080p", screenIndex = "", ffmpegBin = "ffmpeg", onRtpPacket, log = console.log }) {
    this.profile = STREAM_PROFILES[profile] ? profile : "balanced-1080p";
    this.screenIndex = screenIndex;
    this.ffmpegBin = ffmpegBin;
    this.onRtpPacket = onRtpPacket;
    this.log = log;
    this.udp = null;
    this.rtpPort = 0;
    this.proc = null;
    this.running = false;
    this.restartTimer = null;
    this.packetCount = 0;
  }

  async ensureUdp() {
    if (this.udp) return this.rtpPort;
    await new Promise((resolve, reject) => {
      const sock = dgram.createSocket("udp4");
      sock.on("error", reject);
      sock.on("message", (msg) => {
        this.packetCount += 1;
        this.onRtpPacket?.(msg);
      });
      sock.bind(0, "127.0.0.1", () => {
        this.udp = sock;
        this.rtpPort = sock.address().port;
        resolve();
      });
    });
    return this.rtpPort;
  }

  async start() {
    if (this.proc) return;
    this.running = true;
    clearTimeout(this.restartTimer);
    const port = await this.ensureUdp();
    const args = buildFfmpegArgs({
      profileName: this.profile,
      rtpPort: port,
      screenIndex: this.screenIndex,
      ffmpegBin: this.ffmpegBin,
    });
    const p = STREAM_PROFILES[this.profile];
    this.log(`[capture] Starting FFmpeg (${this.profile}: max ${p.maxWidth}x${p.maxHeight} @ ${p.fps}fps, ${p.bitrateKbps} kbps) -> udp://127.0.0.1:${port}`);
    const child = spawn(this.ffmpegBin, args, { stdio: ["ignore", "ignore", "pipe"] });
    this.proc = child;

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.log(`[ffmpeg] ${text}`);
    });

    child.on("exit", (code, sig) => {
      if (this.proc === child) this.proc = null;
      if (this.running) {
        this.log(`[capture] FFmpeg exited (code=${code}, sig=${sig}); retrying in 2s...`);
        this.restartTimer = setTimeout(() => void this.start(), 2000);
      }
    });
  }

  stop() {
    this.running = false;
    clearTimeout(this.restartTimer);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill("SIGTERM");
      } catch {}
      this.log("[capture] Stopped FFmpeg (0 viewers -> idle 0% CPU)");
    }
  }

  async setProfile(nextProfile) {
    if (!STREAM_PROFILES[nextProfile]) return false;
    if (nextProfile === this.profile && this.proc) return true;
    this.profile = nextProfile;
    if (this.running || this.proc) {
      this.stop();
      await new Promise((r) => setTimeout(r, 150));
      await this.start();
    }
    return true;
  }

  destroy() {
    this.stop();
    if (this.udp) {
      try {
        this.udp.close();
      } catch {}
      this.udp = null;
    }
  }
}
