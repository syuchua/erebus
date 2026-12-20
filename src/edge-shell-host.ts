export type EdgeShellHost = {
  fetchUrl: (url: string) => Promise<Uint8Array>;
  vfsGet: (path: string) => Promise<Uint8Array>;
  vfsPut: (path: string, bytes: Uint8Array) => Promise<void>;
};

export type EdgeShellResult = { output: string; is_error?: boolean };

/** Drives one no-import Zig shell instance through its bounded host yield cycle. */
export async function runEdgeShellWasm(command: string, host: EdgeShellHost, module: WebAssembly.Module): Promise<EdgeShellResult> {
  if (!command.trim() || command.length > 4096) return { output: "command must contain 1–4096 characters", is_error: true };
  try {
    const instance = await WebAssembly.instantiate(module);
    const e = instance.exports as Record<string, any>;
    const encoder = new TextEncoder(); const decoder = new TextDecoder();
    const input = encoder.encode(command);
    const ptr = e.shell_input_ptr() as number;
    if (input.length > Number(e.shell_input_capacity())) throw new Error("command exceeds shell input limit");
    new Uint8Array(e.memory.buffer, ptr, input.length).set(input);
    let status = Number(e.shell_start(ptr, input.length));
    if (status !== 1 && status !== 3) throw new Error("unsupported shell syntax or unsafe path");
    const readYield = (): Record<string, unknown> => JSON.parse(decoder.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len())));
    let operation = readYield();
    let bytes: Uint8Array;
    if (operation.op === "fetch") bytes = await host.fetchUrl(String(operation.url));
    else if (operation.op === "vfs_get") bytes = await host.vfsGet(String(operation.path));
    else throw new Error("unexpected Zig shell source operation");
    if (bytes.byteLength > Number(e.shell_input_capacity())) throw new Error("source exceeds Zig shell's 64 KiB limit");
    const responsePtr = e.shell_response_ptr() as number;
    new Uint8Array(e.memory.buffer, responsePtr, bytes.length).set(bytes);
    status = Number(e.shell_resume(responsePtr, bytes.length));
    if (status === 4) throw new Error("Zig shell pipeline exceeded its output limit");
    let savedTo = "";
    if (status === 2) {
      operation = readYield();
      if (operation.op !== "vfs_put") throw new Error("unexpected Zig shell write operation");
      const outPtr = e.shell_output_ptr() as number; const outLen = Number(e.shell_output_len());
      const output = new Uint8Array(e.memory.buffer, outPtr, outLen).slice();
      const path = String(operation.path);
      await host.vfsPut(path, output);
      savedTo = `Wrote ${outLen} bytes to ${path}\n\n`;
      status = Number(e.shell_resume(responsePtr, 0));
    }
    if (status !== 0) throw new Error(`Unexpected Zig shell status ${status}`);
    const outPtr = e.shell_output_ptr() as number; const outLen = Number(e.shell_output_len());
    return { output: `${savedTo}${decoder.decode(new Uint8Array(e.memory.buffer, outPtr, outLen))}` || "(empty output)" };
  } catch (error) {
    return { output: error instanceof Error ? error.message : String(error), is_error: true };
  }
}
