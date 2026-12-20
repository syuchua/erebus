import { execFileSync } from "node:child_process";

import { tmpdir } from "node:os";
import { join } from "node:path";

const args = [
  "build-exe", "src/edge-shell.zig", "-target", "wasm32-freestanding",
  "-O", "ReleaseSmall", "-fno-entry", "-rdynamic", "--export-memory", "--stack", "131072",
  "--initial-memory=524288", "--max-memory=2097152",
  "--cache-dir", join(tmpdir(), "erebus-zig-cache"), "--global-cache-dir", join(tmpdir(), "erebus-zig-global-cache"),
  "-femit-bin=src/vendor/edge-shell.wasm",
];
execFileSync("zig", args, { stdio: "inherit" });
console.log("[edge-shell] generated src/vendor/edge-shell.wasm");
