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

export interface RunInterruptGuard {
  /** The first stop signal seen since the guard was installed, null if none. */
  readonly interrupted: RunStopSignal | null;
  /**
   * Waits for `runId` to end; a signal seen before (while `startRun` was spawning) cancels it at
   * once. Disposes the guard when the run has ended.
   */
  wait(runId: string, timeoutMs: number): Promise<{ run: Run; interrupted: RunStopSignal | null }>;
  /** Removes the handlers; for a caller whose `startRun` threw. Idempotent. */
  dispose(): void;
}

/**
 * Supervision of a run by the CLI process that starts it (#611). The agent CLI is spawned in its
 * own process group, so a terminal's Ctrl-C never reaches it, and Node's default handler would
 * exit at once: the child ran on unsupervised (no timeout, no cancel, no cost) and the row was
 * later swept as an orphan. Install the guard BEFORE `startRun`: a signal that arrives while the
 * run is being spawned is remembered and cancels the run as soon as its id is known. While
 * waiting, SIGINT / SIGTERM / SIGHUP cancel the run through `RunManager.cancelRun` (recorded
 * `cancelled`) and the wait goes on until the child is gone. A second signal is ignored: the
 * cancel already sent SIGTERM, then SIGKILL after the grace period. A failed write on a closed
 * terminal (SIGHUP) arrives as an `error` event on stderr; the guard swallows it until disposed
 * so it cannot crash the process before the cancel is recorded.
 */
export function guardRunInterrupt(
  runs: RunWaiter,
  notice: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): RunInterruptGuard {
  let interrupted: RunStopSignal | null = null;
  let target: string | null = null;
  let disposed = false;
  const say = (line: string): void => {
    try {
      notice(line);
    } catch {
      // A closed terminal (SIGHUP) may refuse the write; the cancel matters, not the line.
    }
  };
  const cancel = (runId: string): void => {
    try {
      runs.cancelRun(runId);
    } catch (err) {
      say(`could not cancel run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const ignoreWriteError = (): void => {};
  process.stderr.on("error", ignoreWriteError);
  const handlers = RUN_STOP_SIGNALS.map((signal) => {
    const handler = (): void => {
      if (interrupted) return;
      interrupted = signal;
      if (target) {
        say(`${signal}: cancelling run ${target}, waiting for it to stop...`);
        cancel(target);
      } else {
        say(`${signal}: the run is starting; cancelling it as soon as it has started...`);
      }
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    process.stderr.removeListener("error", ignoreWriteError);
  };
  return {
    get interrupted() {
      return interrupted;
    },
    async wait(runId, timeoutMs) {
      target = runId;
      try {
        if (interrupted) {
          say(`${interrupted}: cancelling run ${runId}, waiting for it to stop...`);
          cancel(runId);
        }
        const run = await runs.waitForRun(runId, timeoutMs);
        return { run, interrupted };
      } finally {
        dispose();
      }
    },
    dispose,
  };
}
