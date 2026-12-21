#!/usr/bin/env node
/**
 * Syncs `zpi-core.wasm` and `@zpi/core` runtime bindings into `src/vendor/`.
 *
 * Resolution order:
 *   1. Local sibling checkout `../zpi` (fastest for local development)
 *   2. GitHub Releases `syuchua/zpi` (`ZPI_CORE_VERSION`, default `v0.6.0`)
 *      with SHA-256 verification against `zpi-core.wasm.sha256`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const vendorDir = path.join(root, "src", "vendor");
const wasmDest = path.join(vendorDir, "zpi-core.wasm");
const mjsDest = path.join(vendorDir, "zpi-core.mjs");
const dtsDest = path.join(vendorDir, "zpi-core.d.mts");

const version = process.env.ZPI_CORE_VERSION || "v0.6.0";
const localZpi = path.resolve(root, "..", "zpi");
const localWasm = path.join(localZpi, "zig-out", "bin", "zpi-core.wasm");
const localMjs = path.join(localZpi, "packages", "zpi-core", "index.mjs");
const localDts = path.join(localZpi, "packages", "zpi-core", "index.d.ts");

fs.mkdirSync(vendorDir, { recursive: true });

// Copy QuickJS-WASM binary into src/vendor/quickjs.wasm so @cloudflare/vite-plugin bundles it as a native .wasm module.
const quickjsSrc = path.join(root, "node_modules", "@jitl", "quickjs-wasmfile-release-sync", "dist", "emscripten-module.wasm");
const quickjsDest = path.join(vendorDir, "quickjs.wasm");
if (fs.existsSync(quickjsSrc)) {
  fs.copyFileSync(quickjsSrc, quickjsDest);
}

if (fs.existsSync(localWasm) && fs.existsSync(localMjs)) {
  fs.copyFileSync(localWasm, wasmDest);
  fs.copyFileSync(localMjs, mjsDest);
  if (fs.existsSync(localDts)) fs.copyFileSync(localDts, dtsDest);
  const kb = (fs.statSync(wasmDest).size / 1024).toFixed(1);
  console.log(`[sync:core] copied local zpi-core.wasm (${kb} KiB) and @zpi/core from ../zpi`);
  process.exit(0);
}

if (fs.existsSync(wasmDest) && fs.existsSync(mjsDest) && !process.env.FORCE_SYNC) {
  console.log(`[sync:core] src/vendor/zpi-core.wasm already present (set FORCE_SYNC=1 to re-download)`);
  process.exit(0);
}

const baseRel = `https://github.com/syuchua/zpi/releases/download/${version}`;
const baseRaw = `https://raw.githubusercontent.com/syuchua/zpi/${version}/packages/zpi-core`;

console.log(`[sync:core] downloading zpi-core.wasm (${version}) from GitHub Releases...`);
const [wasmResp, shaResp, mjsResp, dtsResp] = await Promise.all([
  fetch(`${baseRel}/zpi-core.wasm`),
  fetch(`${baseRel}/zpi-core.wasm.sha256`),
  fetch(`${baseRaw}/index.mjs`),
  fetch(`${baseRaw}/index.d.ts`),
]);

if (!wasmResp.ok) throw new Error(`Failed to fetch zpi-core.wasm: HTTP ${wasmResp.status}`);
if (!shaResp.ok) throw new Error(`Failed to fetch zpi-core.wasm.sha256: HTTP ${shaResp.status}`);
if (!mjsResp.ok) throw new Error(`Failed to fetch @zpi/core index.mjs: HTTP ${mjsResp.status}`);

const wasmBuf = Buffer.from(await wasmResp.arrayBuffer());
const expectedSha = (await shaResp.text()).trim().split(/\s+/)[0].toLowerCase();
const actualSha = crypto.createHash("sha256").update(wasmBuf).digest("hex");
if (expectedSha !== actualSha) {
  throw new Error(`SHA-256 mismatch for zpi-core.wasm: expected ${expectedSha}, got ${actualSha}`);
}

fs.writeFileSync(wasmDest, wasmBuf);
fs.writeFileSync(mjsDest, await mjsResp.text());
if (dtsResp.ok) fs.writeFileSync(dtsDest, await dtsResp.text());
console.log(`[sync:core] verified & synced zpi-core.wasm (${(wasmBuf.length / 1024).toFixed(1)} KiB, sha256=${actualSha.slice(0, 12)}…)`);
