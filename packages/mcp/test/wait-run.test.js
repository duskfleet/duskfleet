/**
 * The run interrupt guard of the CLI (#611): installed before startRun, it remembers a stop
 * signal that arrives while the run is spawning and cancels the run as soon as its id is known.
 * Signals are delivered with process.emit (the listeners only; nothing is sent to the process).
 */
import "./helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { guardRunInterrupt, signalExitCode } from "../dist/wait-run.js";

function fakeRuns() {
  const calls = [];
  return {
    calls,
    cancelRun(id) {
      calls.push(`cancel ${id}`);
      return { id, status: "cancelled" };
    },
    async waitForRun(id) {
      calls.push(`wait ${id}`);
      return { id, status: calls.includes(`cancel ${id}`) ? "cancelled" : "completed" };
    },
  };
}

test("a signal before the run id exists cancels the run once wait is called, before waiting", async () => {
  const runs = fakeRuns();
  const notices = [];
  const before = { hup: process.listenerCount("SIGHUP"), err: process.stderr.listenerCount("error") };
  const guard = guardRunInterrupt(runs, (line) => notices.push(line));
  assert.equal(process.stderr.listenerCount("error"), before.err + 1, "a stderr write error is swallowed");
  process.emit("SIGHUP");
  process.emit("SIGHUP");
  assert.equal(guard.interrupted, "SIGHUP");
  assert.deepEqual(runs.calls, [], "no run id yet: nothing to cancel");
  const { run, interrupted } = await guard.wait("r1", 1000);
  assert.deepEqual(runs.calls, ["cancel r1", "wait r1"]);
  assert.equal(run.status, "cancelled");
  assert.equal(interrupted, "SIGHUP");
  assert.equal(notices.length, 2, notices.join("\n"));
  assert.match(notices[0], /the run is starting; cancelling it as soon as it has started/);
  assert.match(notices[1], /SIGHUP: cancelling run r1/);
  assert.equal(process.listenerCount("SIGHUP"), before.hup, "handlers removed after the wait");
  assert.equal(process.stderr.listenerCount("error"), before.err, "stderr listener removed after the wait");
  assert.equal(signalExitCode(interrupted), 129);
});

test("no signal: the run is waited for, never cancelled; dispose after a refused start removes the handlers", async () => {
  const runs = fakeRuns();
  const before = process.listenerCount("SIGTERM");
  const guard = guardRunInterrupt(runs, () => {});
  const { run, interrupted } = await guard.wait("r2", 1000);
  assert.equal(interrupted, null);
  assert.equal(run.status, "completed");
  assert.deepEqual(runs.calls, ["wait r2"]);

  const refused = guardRunInterrupt(runs, () => {});
  assert.equal(process.listenerCount("SIGTERM"), before + 1);
  refused.dispose();
  refused.dispose();
  assert.equal(process.listenerCount("SIGTERM"), before);
});
