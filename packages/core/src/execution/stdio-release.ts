/**
 * The last step of ending a run's process group (#542), shared by every executor.
 *
 * A run ends on the child's `close` event, which Node emits only once every stdio pipe is closed.
 * Signalling the group reaches what the CLI spawned in it (hooks, shells), but not a descendant
 * that left it (`setsid`, a detached child, a daemon) and kept the inherited stdout or stderr:
 * that one would keep the run `running`, past its timeout and its cancel, for as long as it lives.
 * Once the group has had its SIGKILL, stop reading the pipes as soon as the child itself has
 * exited: Node then emits `close` and the run settles. Output written after that is dropped.
 */
import type { ChildProcess } from "node:child_process";

export function releaseStdioAfterExit(proc: ChildProcess): void {
  const release = () => {
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  };
  if (proc.exitCode !== null || proc.signalCode !== null) release();
  else proc.once("exit", release);
}
