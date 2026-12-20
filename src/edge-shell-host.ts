export type EdgeShellHost = {
  fetchUrl: (url: string) => Promise<Uint8Array>;
  vfsGet: (path: string) => Promise<Uint8Array>;
  vfsPut: (path: string, bytes: Uint8Array) => Promise<void>;
  vfsList: (path: string) => Promise<string>;
  vfsDelete: (path: string) => Promise<void>;
};

export type EdgeShellResult = { output: string; stdout: string; stderr: string; exit_code: number; truncated: boolean; is_error?: boolean };

/** Drives one no-import Zig shell instance through its bounded host yield cycle. */
export async function runEdgeShellWasm(command: string, host: EdgeShellHost, module: WebAssembly.Module): Promise<EdgeShellResult> {
  const fail = (message: string, exit_code = 1): EdgeShellResult => ({ output: message, stdout: "", stderr: message, exit_code, truncated: false, is_error: true });
  if (!command.trim() || command.length > 4096) return fail("command must contain 1–4096 characters", 2);
  try {
    const instance = await WebAssembly.instantiate(module);
    const e = instance.exports as Record<string, any>;
    const encoder = new TextEncoder(); const decoder = new TextDecoder();
    const input = encoder.encode(command);
    const ptr = e.shell_input_ptr() as number;
    if (input.length > Number(e.shell_input_capacity())) return fail("command exceeds shell input limit", 3);
    new Uint8Array(e.memory.buffer, ptr, input.length).set(input);
    let status = Number(e.shell_start(ptr, input.length));
    if (status === 4) return fail(Number(e.shell_error_code()) === 3 ? "shell command or output exceeded a resource limit" : "unsupported shell syntax or unsafe path", Number(e.shell_error_code()) || 2);
    if (status !== 1 && status !== 3 && status !== 6 && status !== 7) return fail(`unexpected Zig shell status ${status}`, 1);
    const readYield = (): Record<string, unknown> => JSON.parse(decoder.decode(new Uint8Array(e.memory.buffer, e.shell_yield_ptr(), e.shell_yield_len())));
    let operation = readYield();
    let bytes: Uint8Array;
    let hostOperations = 0;
    const callHost = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (++hostOperations > 2) throw new Error("Shell exceeded its two-operation host budget");
      return await fn();
    };
    if (operation.op === "fetch") bytes = await callHost(() => host.fetchUrl(String(operation.url)));
    else if (operation.op === "vfs_get") bytes = await callHost(() => host.vfsGet(String(operation.path)));
    else if (operation.op === "vfs_list") bytes = encoder.encode(await callHost(() => host.vfsList(String(operation.path))));
    else if (operation.op === "vfs_del") {
      const path = String(operation.path);
      await callHost(() => host.vfsDelete(path));
      status = Number(e.shell_resume(e.shell_response_ptr(), 0));
      if (status !== 0) throw new Error(`Unexpected Zig shell status ${status}`);
      return { output: `Deleted ${path}`, stdout: "", stderr: "", exit_code: 0, truncated: false };
    } else throw new Error("unexpected Zig shell source operation");
    if (bytes.byteLength > Number(e.shell_input_capacity())) return fail("source exceeds Zig shell's 64 KiB limit", 3);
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
      await callHost(() => host.vfsPut(path, output));
      savedTo = `Wrote ${outLen} bytes to ${path}\n\n`;
      status = Number(e.shell_resume(responsePtr, 0));
    }
    if (status !== 0) return fail(status === 4 && Number(e.shell_error_code()) === 3 ? "shell command or output exceeded a resource limit" : `Unexpected Zig shell status ${status}`, status === 4 ? (Number(e.shell_error_code()) || 1) : 1);
    const outPtr = e.shell_output_ptr() as number; const outLen = Number(e.shell_output_len());
    const stdout = decoder.decode(new Uint8Array(e.memory.buffer, outPtr, outLen));
    return { output: `${savedTo}${stdout}` || "(empty output)", stdout, stderr: "", exit_code: 0, truncated: false };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
