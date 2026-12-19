import wasmModule from "./vendor/zpi-core.wasm";
import { ZpiWasmRuntime } from "./vendor/zpi-core.mjs";

let runtimePromise: Promise<ZpiWasmRuntime> | null = null;

/**
 * Returns a shared `ZpiWasmRuntime` instance backed by the bundled
 * `zpi-core.wasm` (`wasm32-freestanding`, 0 host imports).
 */
export function getWasmRuntime(): Promise<ZpiWasmRuntime> {
  if (!runtimePromise) {
    runtimePromise = ZpiWasmRuntime.load(wasmModule).catch((err) => {
      runtimePromise = null;
      throw err;
    });
  }
  return runtimePromise;
}
