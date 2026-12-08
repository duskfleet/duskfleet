/**
 * Grace kill after the result line (#44): a child that keeps running after printing its
 * result, or exits while a descendant (a user-level Stop hook) holds its stdout open, is
 * ended by signalling its process group; the run keeps the result's verdict and records a note.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./helpers.js"; // before @duskfleet/core: drops an inherited CLAUDE_BIN

import { ClaudeCodeExecutor, loadConfig, openDatabase, RunManager, RunRepository } from "@duskfleet/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");
const skip = process.platform === "win32" ? "no process groups on Windows" : false;

function makeApp() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-grace-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\nallowed_project_roots: ["${root}"]\ndefault_agent: coder\nclaude:\n  binary: "${fakeBinary}"\n  default_timeout_minutes: 0.5\n`,
  );
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\npermission_mode: acceptEdits\n---\nBe brief.\n`);
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const executor = new ClaudeCodeExecutor({
    binary: config.claude.binary,
    strictMcpConfig: true,
    allowBypassPermissions: false,
    resultGraceMs: 300,
  });
  const runs = new RunManager(config, new RunRepository(db), executor);
  const cleanup = async () => {
    runs.shutdown();
    await new Promise((r) => setTimeout(r, 300));
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { project: realpathSync(project), runs, cleanup };
}

const graceNotes = (app, runId) =>
  app.runs
    .events(runId)
    .filter((e) => e.type === "note" && e.payload?.graceKill)
    .map((e) => e.payload);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a child still running after its result is ended and the run completes", { skip }, async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "linger", projectPath: app.project });
    const t0 = Date.now();
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.ok(Date.now() - t0 < 5_000, "ended by the grace kill, not by the timeout");
    assert.equal(run.resultText, "Done: created hello.txt");
    const notes = graceNotes(app, run.id);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].graceKill.childAlive, true);
    assert.equal(notes[0].graceKill.afterMs, 300);
    assert.match(notes[0].message, /still running 0\.3 s after the result line/);
  } finally {
    await app.cleanup();
  }
});

test("a descendant holding stdout after the child exits is killed with the group", { skip }, async () => {
  const app = makeApp();
  let hookPid = null;
  try {
    const started = await app.runs.startRun({ prompt: "linger-hook", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.exitCode, 0);
    const notes = graceNotes(app, run.id);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].graceKill.childAlive, false);
    hookPid = Number(readFileSync(path.join(app.project, "hook.pid"), "utf8"));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(alive(hookPid), false, "the hook process was killed");
  } finally {
    if (hookPid && alive(hookPid)) process.kill(hookPid, "SIGKILL");
    await app.cleanup();
  }
});

/**
 * #542: a descendant that left the process group (setsid, a detached daemon) and keeps stdout
 * open is out of reach of the group's signals. Once the group had its SIGKILL and the child
 * exited, the executor stops reading the pipes: the run ends at its timeout (or cancel) plus the
 * kill grace, not when the descendant exits (30 s in the fake).
 */
for (const how of ["timed_out", "cancelled"]) {
  test(`a detached descendant holding stdout cannot keep a ${how} run alive`, { skip }, async () => {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "duskfleet-escape-")));
    let escapedPid = null;
    try {
      const executor = new ClaudeCodeExecutor({
        binary: fakeBinary,
        strictMcpConfig: true,
        allowBypassPermissions: false,
        killGraceMs: 300,
      });
      const t0 = Date.now();
      let cancelled = false;
      let handle = null;
      handle = executor.execute(
        {
          cwd,
          prompt: "hang-escape",
          sessionId: randomUUID(),
          permissionMode: "acceptEdits",
          // Long enough for a slow machine's node to start the fake and its daemon first: a
          // timeout before the daemon exists would test nothing (and leave no escaped.pid).
          ...(how === "timed_out" ? { timeoutMs: 3_000 } : {}),
        },
        (ev) => {
          if (how !== "cancelled" || cancelled || ev.type !== "init" || !handle) return;
          cancelled = true;
          // Cancel once the fake has started its daemon (it writes escaped.pid right after).
          const pidFile = path.join(cwd, "escaped.pid");
          const poll = setInterval(() => {
            if (!existsSync(pidFile)) return;
            clearInterval(poll);
            handle.cancel();
          }, 50);
        },
      );
      const result = await handle.done;
      const elapsed = Date.now() - t0;
      escapedPid = Number(readFileSync(path.join(cwd, "escaped.pid"), "utf8"));
      assert.equal(result.outcome, how);
      // The daemon holds stdout for 30 s: settling well before that is the point.
      assert.ok(elapsed < 15_000, `settled after ${elapsed} ms, not when the descendant exits`);
      assert.equal(alive(escapedPid), true, "the descendant is outside the group: still alive");
    } finally {
      const pidFile = path.join(cwd, "escaped.pid");
      if (!escapedPid && existsSync(pidFile)) escapedPid = Number(readFileSync(pidFile, "utf8"));
      if (escapedPid && alive(escapedPid)) process.kill(escapedPid, "SIGKILL");
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test("a child that exits after its result gets no grace kill", { skip }, async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "ok", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    await new Promise((r) => setTimeout(r, 500)); // past the 300 ms grace
    assert.deepEqual(graceNotes(app, run.id), []);
  } finally {
    await app.cleanup();
  }
});
