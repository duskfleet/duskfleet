/**
 * SIGTERM guard shared by the fake CLIs (fake-claude, fake-copilot, fake-codex, fake-cursor);
 * importing it installs the handler.
 *
 * SIGTERM (cancel, timeout, grace kill, MCP restart, Copilot's MCP check) without a handler can land
 * while Node writes its NODE_V8_COVERAGE file at exit and leave it empty, which fails the whole
 * `test:coverage` report ("coverage file is empty"). With a handler a SIGTERM during that write waits
 * for it; one that arrives earlier writes the coverage now, then dies of the signal as a real CLI
 * does (exit code null, never a 143 that would read as nonzero_exit).
 */
import v8 from "node:v8";

function dieOfSigterm() {
  if (process.env.NODE_V8_COVERAGE) {
    v8.takeCoverage();
    v8.stopCoverage();
  }
  process.removeAllListeners("SIGTERM");
  process.kill(process.pid, "SIGTERM");
}

process.on("SIGTERM", dieOfSigterm);

/** For a scenario that ends its own way: `handler` replaces the guard, with no moment without one. */
export function onSigterm(handler) {
  process.on("SIGTERM", handler);
  process.off("SIGTERM", dieOfSigterm);
}
