/**
 * Orphan recovery with several Duskfleet processes on one database: a run is failed
 * only when its owning process is gone (dead pid on this host, or no owner recorded and
 * older than the longest timeout),
 * at startup and by the scheduler lease holder's periodic sweep.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BusyError,
  ClaudeCodeExecutor,
  formatHolder,
  loadConfig,
  openDatabase,
  RunManager,
  RunRepository,
  ScheduleRepository,
  Scheduler,
} from "@duskfleet/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");

function makeApp(extraYaml = "") {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-orphans-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  mkdirSync(path.join(root, "project-b"));
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\nallowed_project_roots: ["${root}"]\ndefault_agent: coder\n${extraYaml}scheduler:\n  enabled: true\nclaude:\n  binary: "${fakeBinary}"\n  default_timeout_minutes: 0.05\n`,
  );
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\npermission_mode: acceptEdits\n---\nBe brief.\n`);
  writeFileSync(path.join(configDir, "agents", "other.md"), `---\npermission_mode: acceptEdits\n---\nBe brief.\n`);
  writeFileSync(path.join(configDir, "agents", "helper.md"), `---\npermission_mode: acceptEdits\n---\nHelp.\n`);
  writeFileSync(
    path.join(configDir, "agents", "scout.md"),
    `---\npermission_mode: dontAsk\nisolated: true\n---\nRead only.\n`,
  );
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const repo = new RunRepository(db);
  const manager = (owner) =>
    new RunManager(
      config,
      repo,
      new ClaudeCodeExecutor({ binary: fakeBinary, strictMcpConfig: true, allowBypassPermissions: false }),
      owner ? { owner } : {},
    );
  const a = manager(); // this test process, alive
  const cleanup = async () => {
    a.shutdown();
    await new Promise((r) => setTimeout(r, 300));
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return {
    config,
    db,
    repo,
    project: realpathSync(project),
    projectB: realpathSync(path.join(root, "project-b")),
    a,
    manager,
    cleanup,
  };
}

/** A pid that existed a moment ago and is gone now. */
function deadPid() {
  const r = spawnSync(process.execPath, ["-e", ""]);
  return r.pid;
}

/** A finished run turned back into a `running` row with the given owner. */
async function runningRow(app, owner) {
  const started = await app.a.startRun({ prompt: "ok", projectPath: app.project });
  await app.a.waitForRun(started.id, 10_000);
  app.db
    .prepare("UPDATE runs SET status = 'running', ended_at = NULL, error = NULL, owner = ? WHERE id = ?")
    .run(owner, started.id);
  return started.id;
}

/** A finished run turned back into a `pending` row (never started) with the given owner. */
async function pendingRow(app, owner, agentId) {
  const started = await app.a.startRun({ prompt: "ok", projectPath: app.project, ...(agentId ? { agentId } : {}) });
  await app.a.waitForRun(started.id, 10_000);
  app.db
    .prepare(
      "UPDATE runs SET status = 'pending', started_at = NULL, ended_at = NULL, error = NULL, owner = ? WHERE id = ?",
    )
    .run(owner, started.id);
  return started.id;
}

/** Move a run's start `ms` into the past. */
function backdate(app, id, ms) {
  const at = new Date(Date.now() - ms).toISOString();
  app.db.prepare("UPDATE runs SET created_at = ?, started_at = ? WHERE id = ?").run(at, at, id);
}

test("a second process's startup recovery leaves a live owner's run alone; the owner completes it", async () => {
  const app = makeApp();
  try {
    const started = await app.a.startRun({ prompt: "ok", projectPath: app.project });
    assert.equal(started.owner, app.a.owner);
    assert.equal(started.owner, formatHolder("unknown", hostname(), process.pid));

    const b = app.manager(formatHolder("mcp", hostname(), deadPid()));
    assert.equal(b.recoverOrphans(), 0, "owner pid is alive");
    assert.equal(b.getRun(started.id).status, "running");

    const run = await app.a.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.costUsd, 0.0123);
    assert.equal(run.resultText, "Done: created hello.txt");
  } finally {
    await app.cleanup();
  }
});

test("startup recovery fails runs of a dead owner and legacy rows, not runs of another host", async () => {
  const app = makeApp();
  try {
    const dead = formatHolder("serve", hostname(), deadPid());
    const deadRun = await runningRow(app, dead);
    const legacyRun = await runningRow(app, null);
    backdate(app, legacyRun, 2 * 60_000); // timeout 0.05 min + the one-minute margin
    const remoteRun = await runningRow(app, formatHolder("serve", "some-other-host", 1));

    const b = app.manager(formatHolder("cli", hostname(), deadPid()));
    assert.equal(b.recoverOrphans(), 2);
    const failed = b.getRun(deadRun);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, `orphaned: owning process ${dead} is gone`);
    assert.ok(failed.endedAt);
    assert.equal(b.getRun(legacyRun).status, "failed", "owner NULL is recovered as before");
    assert.equal(b.getRun(remoteRun).status, "running", "another host's pids cannot be checked from here");
  } finally {
    await app.cleanup();
  }
});

test("a recent row without owner may belong to a process on an older build: left alone", async () => {
  const app = makeApp();
  try {
    const stale = await runningRow(app, null);
    const b = app.manager(formatHolder("mcp", hostname(), deadPid()));
    assert.equal(b.recoverOrphans(), 0, "younger than the longest timeout");
    assert.equal(b.getRun(stale).status, "running");
    assert.throws(() => b.cancelRun(stale), /owned by \(unrecorded/);
    backdate(app, stale, 2 * 60_000);
    assert.equal(b.recoverOrphans(), 1, "older than any run may live");
    assert.equal(b.getRun(stale).error, "orphaned: owning process (unrecorded) is gone");
  } finally {
    await app.cleanup();
  }
});

test("an owner without a usable pid (0 or empty) is gone; a row is failed only once", async () => {
  const app = makeApp();
  try {
    const zero = await runningRow(app, formatHolder("serve", hostname(), 0));
    const empty = await runningRow(app, `serve@${hostname()}:`);
    const b = app.manager(formatHolder("cli", hostname(), deadPid()));
    const c = app.manager(formatHolder("mcp", hostname(), deadPid()));
    assert.equal(b.recoverOrphans(), 2, "pid 0 would otherwise hit process.kill(0, 0)");
    assert.equal(c.recoverOrphans(), 0, "already failed: no second transition");
    for (const id of [zero, empty]) {
      assert.equal(b.getRun(id).status, "failed");
      const changes = b.events(id).filter((e) => e.type === "status_change" && e.payload.to === "failed");
      assert.equal(changes.length, 1);
    }
  } finally {
    await app.cleanup();
  }
});

test("a pending row of a dead owner (died before the spawn) is failed as orphaned; a live owner's is left alone", async () => {
  const app = makeApp();
  try {
    const dead = formatHolder("mcp", hostname(), deadPid());
    const stuck = await pendingRow(app, dead);
    // Rows first, owners after: a live owner's pending row counts for the busy guards (#539).
    const live = await pendingRow(app, dead);
    const remote = await pendingRow(app, dead);
    const setOwner = app.db.prepare("UPDATE runs SET owner = ? WHERE id = ?");
    setOwner.run(formatHolder("serve", hostname(), process.ppid), live);
    setOwner.run(formatHolder("serve", "some-other-host", 1), remote);

    const b = app.manager(formatHolder("cli", hostname(), deadPid()));
    const recovered = b.recoverOrphanRuns();
    assert.deepEqual(
      recovered.map((r) => [r.id, r.status]),
      [[stuck, "pending"]],
    );
    const failed = b.getRun(stuck);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, `orphaned: owning process ${dead} is gone`);
    assert.ok(failed.endedAt);
    assert.equal(failed.startedAt, null, "it never started");
    assert.ok(failed.reviewReasons.includes("orphaned"));
    const changes = b.events(stuck).filter((e) => e.type === "status_change" && e.payload.to === "failed");
    assert.deepEqual(
      changes.map((e) => e.payload.from),
      ["pending"],
    );
    assert.equal(b.getRun(live).status, "pending", "a live owner may be spawning it right now");
    assert.equal(b.getRun(remote).status, "pending", "another host's pids cannot be checked from here");
    assert.equal(b.recoverOrphans(), 0, "already failed: no second transition");
  } finally {
    await app.cleanup();
  }
});

test("the lease holder's sweep fails a stuck pending row too", async () => {
  const app = makeApp();
  try {
    const scheduler = new Scheduler(new ScheduleRepository(app.db), app.a, {
      tickMs: 1000,
      holder: app.a.owner,
      now: () => new Date("2026-10-16T10:00:00Z"),
    });
    const stuck = await pendingRow(app, formatHolder("mcp", hostname(), deadPid()));
    await scheduler.tick();
    assert.equal(app.a.getRun(stuck).status, "failed");
    scheduler.stop();
  } finally {
    await app.cleanup();
  }
});

test("another live process's run counts for the busy guards and cannot be cancelled from here", async () => {
  const app = makeApp();
  try {
    // A live owner that is not this RunManager: the parent of this test process.
    const other = await runningRow(app, formatHolder("serve", hostname(), process.ppid));
    await assert.rejects(app.a.startRun({ prompt: "ok", projectPath: app.project }), /project busy: run /);
    assert.throws(() => app.a.cancelRun(other), /owned by .*another live Duskfleet process/);
    assert.equal(app.a.getRun(other).status, "running");
  } finally {
    await app.cleanup();
  }
});

test("another live process's pending run (between insert and spawn) counts for the busy guards too (#539)", async () => {
  // Room in the global cap (it counts other processes' runs too): the project and agent guards are under test.
  const app = makeApp("max_concurrent_runs: 5\n");
  try {
    const live = formatHolder("serve", hostname(), process.ppid);
    const other = await pendingRow(app, live);
    // The same agent and another non-isolated agent on the same checkout: project busy.
    for (const agentId of ["coder", "helper"]) {
      await assert.rejects(
        app.a.startRun({ prompt: "ok", projectPath: app.project, agentId }),
        (err) => err instanceof BusyError && err.message.startsWith(`project busy: run ${other} `),
      );
    }
    assert.equal(app.a.getRun(other).status, "pending", "left alone: its owner is alive");

    // An isolated agent skips the project guard but not its own limit.
    const scout = await pendingRow(app, live, "scout");
    await assert.rejects(
      app.a.startRun({ prompt: "ok", projectPath: app.project, agentId: "scout" }),
      (err) =>
        err instanceof BusyError &&
        err.message.startsWith(`agent busy: agent scout already has 1 of 1 runs (${scout})`),
    );

    // A pending row of a dead owner is not a run: it blocks nothing.
    app.db
      .prepare("UPDATE runs SET owner = ? WHERE id IN (?, ?)")
      .run(formatHolder("mcp", hostname(), deadPid()), other, scout);
    const started = await app.a.startRun({ prompt: "ok", projectPath: app.project, agentId: "scout" });
    assert.equal((await app.a.waitForRun(started.id, 10_000)).status, "completed");
  } finally {
    await app.cleanup();
  }
});

test("another live process's run counts against max_concurrent_runs; a dead owner's does not", async () => {
  const app = makeApp("max_concurrent_runs: 1\n");
  try {
    // Another agent on another project: only the global cap can refuse it.
    const other = await runningRow(app, formatHolder("serve", hostname(), process.ppid));
    const refused = app.a.startRun({ agentId: "other", prompt: "ok", projectPath: app.projectB });
    await assert.rejects(refused, (err) => {
      assert.ok(err instanceof BusyError, "a BusyError, so the scheduler defers instead of failing");
      assert.match(err.message, /max_concurrent_runs \(1\) reached/);
      return true;
    });
    assert.equal(app.a.getRun(other).status, "running");

    // Once that owner is gone, its row no longer holds the slot.
    app.db.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(formatHolder("serve", hostname(), deadPid()), other);
    const started = await app.a.startRun({ agentId: "other", prompt: "ok", projectPath: app.projectB });
    assert.equal((await app.a.waitForRun(started.id, 10_000)).status, "completed");
  } finally {
    await app.cleanup();
  }
});

test("the scheduler lease holder sweeps orphans on its tick, at most once a minute", async () => {
  const app = makeApp();
  try {
    let now = new Date("2026-10-16T10:00:00Z");
    const scheduler = new Scheduler(new ScheduleRepository(app.db), app.a, {
      tickMs: 1000,
      holder: app.a.owner,
      now: () => now,
    });

    const first = await runningRow(app, formatHolder("serve", hostname(), deadPid()));
    await scheduler.tick();
    assert.equal(app.a.getRun(first).status, "failed", "swept on the first tick");

    const second = await runningRow(app, formatHolder("serve", hostname(), deadPid()));
    now = new Date("2026-10-16T10:00:30Z");
    await scheduler.tick();
    assert.equal(app.a.getRun(second).status, "running", "30 s later: no sweep yet");
    now = new Date("2026-10-16T10:01:00Z");
    await scheduler.tick();
    assert.equal(app.a.getRun(second).status, "failed", "a minute later: swept");

    // The holder's own live run is never swept.
    const live = await app.a.startRun({ prompt: "hang", projectPath: app.project });
    now = new Date("2026-10-16T10:02:00Z");
    await scheduler.tick();
    assert.equal(app.a.getRun(live.id).status, "running");
    app.a.cancelRun(live.id);
    assert.equal((await app.a.waitForRun(live.id, 10_000)).status, "cancelled");
    scheduler.stop();
  } finally {
    await app.cleanup();
  }
});
