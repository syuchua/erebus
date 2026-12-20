/** Select the one Durable Object alarm time from all durable job sources. */
export function earliestAlarmTime(...times: Array<number | null | undefined>): number | null {
  let earliest: number | null = null;
  for (const time of times) {
    if (time == null || !Number.isFinite(time)) continue;
    earliest = earliest == null ? time : Math.min(earliest, time);
  }
  return earliest;
}

/** Bounded exponential retry delay for idempotent durable cleanup jobs. */
export function runtimeJobRetryDelay(attempts: number): number {
  return Math.min(15 * 60_000, 30_000 * 2 ** Math.min(Math.max(0, Math.floor(attempts)), 5));
}

/** Idempotently release a Browser Run session, distinguishing gone from closing. */
export async function closeBrowserRunSession(
  binding: Pick<BrowserRun, "getSession" | "closeSession">,
  sessionId: string,
): Promise<"missing" | "closed" | "closing"> {
  const session = await binding.getSession(sessionId);
  if (!session) return "missing";
  const result = await binding.closeSession(sessionId);
  return result.status;
}
