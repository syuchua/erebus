import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST_ROOT = path.resolve(__dirname, "..");

export function detectPlatformName() {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

export function readOsClipboard() {
  try {
    if (process.platform === "darwin") {
      return execFileSync("pbpaste", [], { encoding: "utf8", timeout: 1500 });
    }
    if (process.platform === "win32") {
      return execFileSync("powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], {
        encoding: "utf8",
        timeout: 2000,
      });
    }
    try {
      return execFileSync("xclip", ["-selection", "clipboard", "-o"], { encoding: "utf8", timeout: 1500 });
    } catch {
      return execFileSync("wl-paste", [], { encoding: "utf8", timeout: 1500 });
    }
  } catch {
    return "";
  }
}

export function writeOsClipboard(text) {
  try {
    if (process.platform === "darwin") {
      execFileSync("pbcopy", [], { input: text, encoding: "utf8", timeout: 1500 });
      return true;
    }
    if (process.platform === "win32") {
      execFileSync("powershell.exe", ["-NoProfile", "-Command", "$input | Set-Clipboard"], {
        input: text,
        encoding: "utf8",
        timeout: 2000,
      });
      return true;
    }
    try {
      execFileSync("xclip", ["-selection", "clipboard"], { input: text, encoding: "utf8", timeout: 1500 });
      return true;
    } catch {
      execFileSync("wl-copy", [], { input: text, encoding: "utf8", timeout: 1500 });
      return true;
    }
  } catch {
    return false;
  }
}

/**
 * Persistent OS mouse & keyboard injector controller.
 * - macOS: auto-compiles `input/macos-input.swift` via `swiftc -O` into `bin/erebus-input-macos`
 * - Windows: spawns persistent PowerShell + Win32 `user32.dll` helper
 * - Linux: invokes `xdotool` if present
 */
export class OsInputController {
  constructor({ enabled = true, log = console.log } = {}) {
    this.enabled = enabled;
    this.log = log;
    this.platform = detectPlatformName();
    this.child = null;
    this.ready = false;
    this.trusted = false;
    this.screen = { width: 1920, height: 1080 };
    this.hasXdotool = false;
  }

  async init() {
    if (!this.enabled) {
      this.log("[input] OS control disabled (--no-control)");
      return;
    }

    if (process.platform === "darwin") {
      const src = path.join(HOST_ROOT, "input", "macos-input.swift");
      const binDir = path.join(HOST_ROOT, "bin");
      const bin = path.join(binDir, "erebus-input-macos");
      const needsBuild =
        !fs.existsSync(bin) || fs.statSync(src).mtimeMs > fs.statSync(bin).mtimeMs;
      if (needsBuild) {
        fs.mkdirSync(binDir, { recursive: true });
        this.log("[input] Compiling native macOS CoreGraphics helper via swiftc...");
        execFileSync("swiftc", ["-O", src, "-o", bin], { stdio: "inherit", timeout: 60_000 });
      }
      await this._spawnPersistent(bin, []);
      if (!this.trusted) {
        this.log(
          "[input] WARNING: macOS Accessibility permission not granted yet! " +
            "Enable Terminal / node / erebus-input-macos in System Settings -> Privacy & Security -> Accessibility for real mouse/keyboard control.",
        );
      }
      return;
    }

    if (process.platform === "win32") {
      const script = path.join(HOST_ROOT, "input", "windows-input.ps1");
      await this._spawnPersistent("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script]);
      return;
    }

    // Linux fallback via xdotool
    try {
      execFileSync("which", ["xdotool"], { stdio: "ignore" });
      this.hasXdotool = true;
      this.ready = true;
      this.trusted = true;
      try {
        const out = execFileSync("xdotool", ["getdisplaygeometry"], { encoding: "utf8" }).trim();
        const [w, h] = out.split(/\s+/).map(Number);
        if (w > 0 && h > 0) this.screen = { width: w, height: h };
      } catch {}
      this.log(`[input] Linux xdotool ready (${this.screen.width}x${this.screen.height})`);
    } catch {
      this.log("[input] xdotool not found on Linux; running in view-only mode (install xdotool for mouse/keyboard)");
    }
  }

  _spawnPersistent(cmd, args) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
      this.child = child;
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      const timer = setTimeout(() => done(), 4000);
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          try {
            const msg = JSON.parse(line.trim());
            if (msg.type === "ready") {
              this.ready = true;
              this.trusted = Boolean(msg.trusted);
              if (msg.width > 0 && msg.height > 0) {
                this.screen = { width: msg.width, height: msg.height };
              }
              this.log(
                `[input] Native ${msg.platform} injector ready (${this.screen.width}x${this.screen.height}, trusted=${this.trusted})`,
              );
              clearTimeout(timer);
              done();
            }
          } catch {}
        }
      });

      child.stderr.on("data", (chunk) => {
        const s = chunk.toString("utf8").trim();
        if (s) this.log(`[input:err] ${s}`);
      });

      child.on("exit", (code) => {
        this.ready = false;
        this.child = null;
        clearTimeout(timer);
        done();
        if (code !== 0 && code !== null) {
          this.log(`[input] Helper exited with code ${code}`);
        }
      });
    });
  }

  get capabilities() {
    return {
      control: Boolean(this.enabled && this.ready),
      trusted: this.trusted,
      platform: this.platform,
      screen: this.screen,
      hostname: os.hostname(),
    };
  }

  send(event) {
    if (!this.enabled || !this.ready) return false;
    if (this.child && this.child.stdin && !this.child.stdin.destroyed) {
      try {
        this.child.stdin.write(`${JSON.stringify(event)}\n`);
        return true;
      } catch {
        return false;
      }
    }
    if (this.hasXdotool) {
      this._sendXdotool(event);
      return true;
    }
    return false;
  }

  _sendXdotool(ev) {
    const px = Math.round(Math.max(0, Math.min(1, Number(ev.x) || 0)) * this.screen.width);
    const py = Math.round(Math.max(0, Math.min(1, Number(ev.y) || 0)) * this.screen.height);
    const btn = ev.button === "right" ? "3" : ev.button === "middle" ? "2" : "1";
    try {
      if (ev.kind === "move") spawn("xdotool", ["mousemove", String(px), String(py)]);
      else if (ev.kind === "mousedown") spawn("xdotool", ["mousemove", String(px), String(py), "mousedown", btn]);
      else if (ev.kind === "mouseup") spawn("xdotool", ["mousemove", String(px), String(py), "mouseup", btn]);
      else if (ev.kind === "click") spawn("xdotool", ["mousemove", String(px), String(py), "click", btn]);
      else if (ev.kind === "wheel") {
        const dir = Number(ev.dy) > 0 ? "5" : "4";
        spawn("xdotool", ["mousemove", String(px), String(py), "click", dir]);
      } else if (ev.kind === "text" && ev.text) {
        spawn("xdotool", ["type", "--delay", "0", "--", String(ev.text)]);
      } else if (ev.kind === "hotkey" && Array.isArray(ev.keys)) {
        spawn("xdotool", ["key", ev.keys.join("+")]);
      }
    } catch {}
  }

  close() {
    if (this.child) {
      try {
        this.child.kill("SIGTERM");
      } catch {}
      this.child = null;
    }
    this.ready = false;
  }
}
