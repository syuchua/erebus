declare module "*.wasm" {
  const mod: WebAssembly.Module;
  export default mod;
}

declare module "@jitl/quickjs-wasmfile-release-sync/wasm" {
  const mod: WebAssembly.Module;
  export default mod;
}
