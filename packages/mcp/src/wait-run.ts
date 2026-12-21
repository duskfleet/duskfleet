import { constants } from "node:os";
import type { Run } from "@duskfleet/core";

/** The signals that stop a `run` waiting in a terminal: Ctrl-C, a kill, a closed terminal. */
export const RUN_STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export type RunStopSignal = (typeof RUN_STOP_SIGNALS)[number];

interface RunWaiter {
  cancelRun(id: string): Run;
  waitForRun(id: string, timeoutMs: number): Promise<Run>;
}

/** The shell's exit code for a process stopped by `signal`: 128 + its number (SIGINT = 130). */
export function signalExitCode(signal: RunStopSignal): number {
  return 128 + constants.signals[signal];
}

/**
 * `waitForRun` for a CLI process that supervises the run (#611). The agent CLI is spawned in its
 * own process group, so a terminal's Ctrl-C never reaches it, and Node's default handler would
 * exit at once: the child ran on unsupervised (no timeout, no cancel, no cost) and the row was
 * later swept as an orphan. While waiting, SIGINT / SIGTERM / SIGHUP cancel the run through
 * `RunManager.cancelRun` (recorded `cancelled`) and the wait goes on until the child is gone.
 * `interrupted` names the first signal, null when the run ended by itself. A second signal is
 * ignored: the cancel already sent SIGTERM, then SIGKILL after the grace period.
 */
export async function waitForRunOrInterrupt(
  runs: RunWaiter,
  runId: string,
  timeoutMs: number,
  notice: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Promise<{ run: Run; interrupted: RunStopSignal | null }> {
  let interrupted: RunStopSignal | null = null;
  const say = (line: string): void => {
    try {
      notice(line);
    } catch {
      // A closed terminal (SIGHUP) may refuse the write; the cancel matters, not the line.
    }
  };
  const handlers = RUN_STOP_SIGNALS.map((signal) => {
    const handler = (): void => {
      if (interrupted) return;
      interrupted = signal;
      say(`${signal}: cancelling run ${runId}, waiting for it to stop...`);
      try {
        runs.cancelRun(runId);
      } catch (err) {
        say(`could not cancel run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  try {
    const run = await runs.waitForRun(runId, timeoutMs);
    return { run, interrupted };
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }
}
