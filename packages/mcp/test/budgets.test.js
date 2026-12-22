/**
 * Monthly budgets per scope (global / agent / project): validation and one budget per scope,
 * spend counted from this UTC month's runs, a spent hard-stop budget refuses runs with
 * BudgetError and pauses the schedules of its scope (tick recorded as skipped_budget), and a
 * warn-only budget never refuses. Runs of unknown cost (cost_status unpriced, or still running)
 * count at a stand-in under unpriced_policy: count, and not at all under allow.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "./helpers.js"; // drops an inherited CLAUDE_BIN before any executor is built
import {
  BudgetError,
  BusyError,
  budgetPauseReason,
  ClaudeCodeExecutor,
  DailyCapError,
  isBudgetPause,
  loadConfig,
  openDatabase,
  RunManager,
  RunRepository,
  ScheduleRepository,
  Scheduler,
  unknownCostRuns,
  utcMonthStart,
} from "@duskfleet/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");

// fake-claude reports $0.0123 per run.
function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-budget-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const demo = path.join(root, "demo");
  const side = path.join(root, "side");
  mkdirSync(demo);
  mkdirSync(side);
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\ndefault_agent: coder\nmax_concurrent_per_agent: 5\nmax_concurrent_per_project: 5\nscheduler:\n  enabled: true\n  tick_seconds: 5\nclaude:\n  binary: "${fakeBinary}"\n  default_timeout_minutes: 0.05\n`,
  );
  writeFileSync(
    path.join(configDir, "projects.yaml"),
    `projects:\n  demo:\n    path: ${demo}\n  side:\n    path: ${side}\n`,
  );
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\nproject: demo\n---\nBe brief.\n`);
  writeFileSync(path.join(configDir, "agents", "helper.md"), `---\nproject: demo\n---\nHelp.\n`);
  writeFileSync(path.join(configDir, "agents", "other.md"), `---\nproject: side\n---\nElsewhere.\n`);
  writeFileSync(
    path.join(configDir, "agents", "capped.md"),
    `---\nproject: side\nmax_budget_usd: 0.25\n---\nCapped.\n`,
  );
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const runs = new RunManager(
    config,
    new RunRepository(db),
    new ClaudeCodeExecutor({ binary: config.claude.binary, strictMcpConfig: true, allowBypassPermissions: false }),
  );
  const repo = new ScheduleRepository(db);
  const scheduler = new Scheduler(repo, runs, { tickMs: 1000, holder: "A" });
  const run = async (agentId, prompt = "ok") => {
    const r = await runs.startRun({ prompt, agentId });
    return runs.waitForRun(r.id, 15_000);
  };
  const close = async () => {
    scheduler.stop();
    runs.shutdown();
    await new Promise((r) => setTimeout(r, 300));
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { config, db, runs, repo, scheduler, run, close };
}

test("set_budget validation: scope ids must exist, amount > 0, warn_percent 1-100; one budget per scope", async () => {
  const t = setup();
  try {
    assert.throws(() => t.runs.setBudget({ scope: "agent", scopeId: "ghost", amountUsd: 1 }), /unknown agent: ghost/);
    assert.throws(() => t.runs.setBudget({ scope: "project", scopeId: "nope", amountUsd: 1 }), /unknown project: nope/);
    assert.throws(() => t.runs.setBudget({ scope: "agent", amountUsd: 1 }), /needs scope_id/);
    assert.throws(() => t.runs.setBudget({ scope: "global", scopeId: "x", amountUsd: 1 }), /takes no scope_id/);
    assert.throws(() => t.runs.setBudget({ scope: "global", amountUsd: 0 }), /amount_usd must be a number > 0/);
    assert.throws(
      () => t.runs.setBudget({ scope: "global", amountUsd: 1, warnPercent: 120 }),
      /warn_percent must be a whole number/,
    );
    assert.throws(() => t.runs.setBudget({ scope: "team", amountUsd: 1 }), /scope must be one of/);

    const first = t.runs.setBudget({ scope: "global", amountUsd: 10 });
    assert.equal(first.warnPercent, 80, "warn_percent defaults to 80");
    assert.equal(first.hardStop, true, "hard_stop defaults to true");
    assert.equal(first.state, "ok");
    const again = t.runs.setBudget({ scope: "global", amountUsd: 20, hardStop: false });
    assert.equal(again.id, first.id, "setting a scope's budget again replaces it");
    assert.equal(again.amountUsd, 20);
    assert.equal(again.hardStop, false);
    t.runs.setBudget({ scope: "agent", scopeId: "coder", amountUsd: 5 });
    assert.equal(t.runs.budgetStatuses().length, 2);
    assert.equal(t.runs.deleteBudget(first.id), true);
    assert.equal(t.runs.deleteBudget(first.id), false);
    assert.equal(t.runs.budgetStatuses().length, 1);
  } finally {
    await t.close();
  }
});

test("spend counts this UTC month only; warn from warn_percent, over at the amount", async () => {
  const t = setup();
  try {
    const old = await t.run("coder");
    t.db
      .prepare("UPDATE runs SET created_at = ? WHERE id = ?")
      .run(new Date(Date.parse(utcMonthStart(new Date())) - 1000).toISOString(), old.id);
    t.runs.setBudget({ scope: "agent", scopeId: "coder", amountUsd: 0.015, warnPercent: 50 });
    let [s] = t.runs.budgetStatuses();
    assert.equal(s.spentUsd, 0, "last month's run is not counted");
    assert.equal(s.state, "ok");
    assert.equal(s.periodStart, utcMonthStart(new Date()));

    await t.run("coder");
    [s] = t.runs.budgetStatuses();
    assert.equal(s.spentUsd, 0.0123);
    assert.equal(s.percent, 82);
    assert.equal(s.state, "warn", "82% is past the 50% threshold, below the amount");

    await t.run("coder");
    [s] = t.runs.budgetStatuses();
    assert.equal(s.state, "over");
  } finally {
    await t.close();
  }
});

test("a spent hard-stop project budget refuses runs on the project and pauses its schedules; other scopes are untouched", async () => {
  const t = setup();
  try {
    const inScope = t.scheduler.create({ name: "coder hourly", agentId: "coder", prompt: "ok", cron: "0 * * * *" });
    const sibling = t.scheduler.create({ name: "helper hourly", agentId: "helper", prompt: "ok", cron: "0 * * * *" });
    const outside = t.scheduler.create({ name: "other hourly", agentId: "other", prompt: "ok", cron: "0 * * * *" });
    t.runs.setBudget({ scope: "project", scopeId: "demo", amountUsd: 0.02 });

    await t.run("coder");
    await t.run("helper");
    assert.equal(t.runs.budgetStatuses()[0].state, "over", "$0.0246 of $0.02");

    // The scheduler path: the due tick is refused, recorded as skipped_budget, and every
    // schedule of project demo (whatever its agent) is paused.
    t.repo.update(inScope.id, { nextRunAt: new Date(Date.now() - 1000).toISOString() });
    await t.scheduler.tick();
    await t.scheduler.settled();
    const after = t.repo.get(inScope.id);
    assert.equal(after.lastOutcome, "skipped_budget");
    assert.match(after.lastError, /budget: the project demo budget is spent \(\$0\.0246 of \$0\.02 this month, UTC\)/);
    assert.match(after.lastError, /Paused 2 schedule\(s\) of that scope: coder hourly, helper hourly/);
    assert.equal(after.enabled, false, "paused");
    assert.equal(after.nextRunAt, null, "a paused schedule has no next run");
    assert.equal(t.repo.get(sibling.id).enabled, false, "the other schedule of the project is paused too");
    assert.equal(t.repo.get(outside.id).enabled, true, "a schedule on another project keeps running");
    // #546: every paused row says it is a budget pause (the sibling has no firing of its own),
    // not an auto-pause; resume clears it like any other paused_reason.
    for (const id of [inScope.id, sibling.id]) {
      const row = t.repo.get(id);
      assert.equal(row.pausedReason, budgetPauseReason({ scope: "project", scopeId: "demo" }));
      assert.ok(isBudgetPause(row.pausedReason), "told apart from a pause by hand");
      assert.equal(row.autoPausedAt, null, "not an auto-pause");
    }
    assert.equal(t.repo.get(outside.id).pausedReason, null);
    assert.ok(!isBudgetPause("the last 3 runs did no useful work (3 completed with 0 tool calls); last run r1"));

    await assert.rejects(t.runs.startRun({ prompt: "ok", agentId: "helper" }), (err) => {
      assert.ok(err instanceof BudgetError, "refused as BudgetError");
      assert.ok(!(err instanceof BusyError) && !(err instanceof DailyCapError), "neither busy nor a daily cap");
      return true;
    });
    assert.equal((await t.run("other")).status, "completed", "runs on another project still start");
  } finally {
    await t.close();
  }
});

test("a project registered through a symlink: runs started with its path (as written or real) are covered and counted (#544)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-budget-link-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const realProj = path.join(root, "real", "proj");
  mkdirSync(realProj, { recursive: true });
  symlinkSync(path.join(root, "real"), path.join(root, "link"), "dir");
  const linkedProj = path.join(root, "link", "proj");
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\nmax_concurrent_per_agent: 5\nmax_concurrent_per_project: 5\nclaude:\n  binary: "${fakeBinary}"\n  default_timeout_minutes: 0.05\n`,
  );
  writeFileSync(path.join(configDir, "projects.yaml"), `projects:\n  symproj:\n    path: ${linkedProj}\n`);
  writeFileSync(path.join(configDir, "agents", "free.md"), `---\nmodel: haiku\n---\nBe brief.\n`);
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const runs = new RunManager(
    config,
    new RunRepository(db),
    new ClaudeCodeExecutor({ binary: config.claude.binary, strictMcpConfig: true, allowBypassPermissions: false }),
  );
  const run = async (target) =>
    runs.waitForRun((await runs.startRun({ prompt: "ok", agentId: "free", ...target })).id, 15_000);
  try {
    // Started with the registered (symlinked) path: recognised as the project, settings and all.
    const byPath = await run({ projectPath: linkedProj });
    assert.equal(byPath.status, "completed");
    assert.equal(byPath.projectId, "symproj", "the realpath matches the registry entry written through the symlink");

    const budget = runs.setBudget({ scope: "project", scopeId: "symproj", amountUsd: 0.005 });
    assert.equal(runs.budgetStatuses()[0].spentUsd, 0.0123);
    for (const target of [{ projectId: "symproj" }, { projectPath: linkedProj }, { projectPath: realProj }]) {
      await assert.rejects(
        runs.startRun({ prompt: "ok", agentId: "free", ...target }),
        BudgetError,
        JSON.stringify(target),
      );
    }

    // A row of an older build: realpath stored, no project id. Still counted by the project's path.
    runs.deleteBudget(budget.id);
    const legacy = await run({ projectPath: realProj });
    db.prepare("UPDATE runs SET project_id = NULL WHERE id = ?").run(legacy.id);
    runs.setBudget({ scope: "project", scopeId: "symproj", amountUsd: 1 });
    assert.equal(runs.budgetStatuses()[0].spentUsd, 0.0246, "both runs count against the project");
  } finally {
    runs.shutdown();
    await new Promise((r) => setTimeout(r, 300));
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a spent global budget refuses every run; a warn-only (hard_stop: false) budget never refuses", async () => {
  const t = setup();
  try {
    const budget = t.runs.setBudget({ scope: "global", amountUsd: 0.01, hardStop: false });
    await t.run("coder");
    assert.equal(t.runs.budgetStatuses()[0].state, "over");
    assert.equal((await t.run("other")).status, "completed", "warn only: still runs");

    t.runs.setBudget({ scope: "global", amountUsd: 0.01 });
    const s = t.scheduler.create({ name: "other hourly", agentId: "other", prompt: "ok", cron: "0 * * * *" });
    await assert.rejects(t.runs.startRun({ prompt: "ok", agentId: "other" }), BudgetError);
    assert.equal(t.repo.get(s.id).enabled, false, "the global budget pauses every schedule");
    assert.equal(t.runs.budgetReason({ agentId: "coder" }) !== null, true);

    t.runs.deleteBudget(budget.id);
    assert.equal(t.runs.budgetReason({ agentId: "coder" }), null, "no budget, no refusal");
    assert.equal(t.repo.get(s.id).enabled, false, "deleting the budget does not resume what it paused");
  } finally {
    await t.close();
  }
});

test("cost_status is settled with the run: reported / estimated by billing type, unpriced without a result", async () => {
  const t = setup();
  try {
    const priced = await t.run("coder");
    assert.equal(priced.costUsd, 0.0123);
    assert.equal(priced.costStatus, priced.billingType === "subscription" ? "estimated" : "reported");
    const crashed = await t.run("coder", "crash");
    assert.equal(crashed.costUsd, null);
    assert.equal(crashed.costStatus, "unpriced", "no result line: unpriced");
    assert.throws(
      () => t.runs.setBudget({ scope: "global", amountUsd: 1, unpricedPolicy: "ignore" }),
      /unpriced_policy must be one of count, allow/,
    );
    assert.equal(t.runs.setBudget({ scope: "global", amountUsd: 1 }).unpricedPolicy, "count", "count by default");
  } finally {
    await t.close();
  }
});

test("set_budget without unpriced_policy keeps the stored policy; a new budget gets count", async () => {
  const t = setup();
  try {
    t.runs.setBudget({ scope: "global", amountUsd: 1, unpricedPolicy: "allow" });
    const kept = t.runs.setBudget({ scope: "global", amountUsd: 2 });
    assert.equal(kept.amountUsd, 2);
    assert.equal(kept.unpricedPolicy, "allow", "an update without the policy keeps allow");
    assert.equal(t.runs.setBudget({ scope: "global", amountUsd: 2, unpricedPolicy: "count" }).unpricedPolicy, "count");
    assert.equal(
      t.runs.setBudget({ scope: "agent", scopeId: "coder", amountUsd: 1 }).unpricedPolicy,
      "count",
      "insert: count",
    );
  } finally {
    await t.close();
  }
});

test("the stand-in is the cap the run ran with, else the agent's max_budget_usd, else default_max_budget_usd", () => {
  const source = {
    list: () => [],
    spentSince: () => 0,
    unknownCostSince: () => [
      { id: "a", agentId: "capped", kind: "unpriced", startedCapUsd: 0.3 },
      { id: "b", agentId: "capped", kind: "running", startedCapUsd: null },
      { id: "c", agentId: "other", kind: "running", startedCapUsd: null },
      { id: "d", agentId: "gone", kind: "unpriced", startedCapUsd: null },
    ],
  };
  const config = {
    projects: new Map(),
    agents: new Map([
      ["capped", { maxBudgetUsd: 0.25 }],
      ["other", {}],
    ]),
    claude: { defaultMaxBudgetUsd: 5 },
  };
  assert.deepEqual(
    unknownCostRuns(source, config, { scope: "global", scopeId: null }).map((r) => [r.id, r.standInUsd]),
    [
      ["a", 0.3],
      ["b", 0.25],
      ["c", 5],
      ["d", 5],
    ],
  );
});

test("an unpriced run counts as the cap it ran with; allow ignores it", async () => {
  const t = setup();
  try {
    // capped: max_budget_usd 0.25 = main pass 0.13 + wrap-up reserve 0.12 (never above half, #659); a crash recorded the
    // main pass only, so the reserve is added back: the run may have died in its wrap-up.
    const capped = await t.run("capped", "crash");
    assert.equal(capped.costStatus, "unpriced");
    assert.deepEqual(
      capped.phases.map((p) => [p.phase, p.budgetUsd, p.reserveUsd]),
      [["main", 0.13, 0.12]],
    );
    t.runs.setBudget({ scope: "project", scopeId: "side", amountUsd: 1 });
    let [s] = t.runs.budgetStatuses();
    assert.equal(s.spentUsd, 0);
    assert.equal(s.unpricedRuns, 1);
    assert.equal(s.standInUsd, 0.25, "main pass plus reserve: the whole cap");
    assert.equal(s.countedUsd, 0.25);
    assert.equal(s.state, "ok");

    const sched = t.scheduler.create({ name: "other hourly", agentId: "other", prompt: "ok", cron: "0 * * * *" });
    await t.run("other", "crash"); // no max_budget_usd: default_max_budget_usd 5 (main pass 4.5 + reserve 0.5)
    [s] = t.runs.budgetStatuses();
    assert.equal(s.unpricedRuns, 2);
    assert.equal(s.countedUsd, 5.25);
    assert.equal(s.state, "over");
    assert.equal(s.overByRunning, false);
    await assert.rejects(t.runs.startRun({ prompt: "ok", agentId: "other" }), (err) => {
      assert.ok(err instanceof BudgetError);
      assert.match(
        err.message,
        /\$5\.25 counted of \$1 this month, UTC: \$0 recorded plus \$5\.25 standing in for 2 unpriced run/,
      );
      assert.match(err.message, /or set unpriced_policy: allow on it/);
      return true;
    });
    assert.equal(t.repo.get(sched.id).enabled, false, "settled over: the scope's schedules are paused");

    const unpriced = t.runs.unpricedRunsByBudget();
    assert.equal(unpriced.length, 1, "doctor lists the budget with unpriced runs");
    assert.deepEqual(
      unpriced[0].runs.map((r) => [r.agentId, r.standInUsd]),
      [
        ["capped", 0.25],
        ["other", 5],
      ],
    );

    t.runs.setBudget({ scope: "project", scopeId: "side", amountUsd: 1, unpricedPolicy: "allow" });
    [s] = t.runs.budgetStatuses();
    assert.equal(s.unpricedRuns, 2, "still reported");
    assert.equal(s.standInUsd, 0);
    assert.equal(s.state, "ok", "allow: unknown costs do not count");
    assert.equal((await t.run("other")).status, "completed");
  } finally {
    await t.close();
  }
});

test("a running run counts at its stand-in: refused while it runs, without pausing schedules", async () => {
  const t = setup();
  try {
    const sched = t.scheduler.create({ name: "other hourly", agentId: "other", prompt: "ok", cron: "0 * * * *" });
    t.runs.setBudget({ scope: "project", scopeId: "side", amountUsd: 0.2 });
    const going = await t.runs.startRun({ prompt: "hang", agentId: "capped" });
    let [s] = t.runs.budgetStatuses();
    assert.equal(s.runningRuns, 1);
    assert.equal(s.standInUsd, 0.25);
    assert.equal(s.state, "over");
    assert.equal(s.overByRunning, true);
    await assert.rejects(t.runs.startRun({ prompt: "ok", agentId: "other" }), (err) => {
      assert.ok(err instanceof BudgetError);
      assert.match(err.message, /hard_stop refuses new runs until they end/);
      return true;
    });
    assert.equal(t.repo.get(sched.id).enabled, true, "over only by a running run: nothing paused");
    t.runs.cancelRun(going.id);
    await t.runs.waitForRun(going.id, 15_000);
    [s] = t.runs.budgetStatuses();
    assert.equal(s.runningRuns, 0);
    assert.equal(s.unpricedRuns, 1, "cancelled without a result: unpriced");
  } finally {
    await t.close();
  }
});

test("the cap a run was started with is stored and wins over the agent's: running, ended, or swept with no phases", async () => {
  const t = setup();
  try {
    t.runs.setBudget({ scope: "project", scopeId: "side", amountUsd: 100 });
    // capped has max_budget_usd 0.25; run_agent max_budget_usd 20 overrides it for this run.
    const going = await t.runs.startRun({ prompt: "hang", agentId: "capped", maxBudgetUsd: 20 });
    assert.equal(new RunRepository(t.db).get(going.id).maxBudgetUsd, 20, "stored at start");
    let [s] = t.runs.budgetStatuses();
    assert.equal(s.runningRuns, 1);
    assert.equal(s.standInUsd, 20, "running: the started cap, not the agent's 0.25");
    t.runs.cancelRun(going.id);
    await t.runs.waitForRun(going.id, 15_000);
    [s] = t.runs.budgetStatuses();
    assert.equal(s.unpricedRuns, 1);
    assert.equal(s.standInUsd, 20, "ended unpriced: still the started cap");
    // An orphan sweep can leave a failed run with no phases: the stored cap still applies.
    t.db.prepare("UPDATE runs SET phases_json = '[]' WHERE id = ?").run(going.id);
    [s] = t.runs.budgetStatuses();
    assert.equal(s.standInUsd, 20, "no phases: the started cap");
    // A row from before migration 26 (no stored cap) falls back to the agent's cap.
    t.db.prepare("UPDATE runs SET max_budget_usd = NULL WHERE id = ?").run(going.id);
    [s] = t.runs.budgetStatuses();
    assert.equal(s.standInUsd, 0.25, "no stored cap, no phases: the agent's max_budget_usd");

    // A plain run stores the whole cap: main pass plus the wrap-up reserve.
    const plain = await t.run("capped");
    assert.equal(plain.maxBudgetUsd, 0.25);
  } finally {
    await t.close();
  }
});

test("unknown cost = no cost_usd: an older build's NULL cost_status and a NULL started_at count; a refused spawn does not", async () => {
  const t = setup();
  try {
    const oldBuild = await t.run("other", "crash");
    const noStart = await t.run("other", "crash");
    const pricedOldBuild = await t.run("other");
    // A process still on the old build closes runs without cost_status; a failed write to running
    // leaves a spawned run without started_at.
    t.db.prepare("UPDATE runs SET cost_status = NULL WHERE id IN (?, ?)").run(oldBuild.id, pricedOldBuild.id);
    t.db.prepare("UPDATE runs SET started_at = NULL WHERE id = ?").run(noStart.id);

    const rows = new RunRepository(t.db);
    const refusing = new RunManager(t.config, rows, {
      binary: "refusing-claude",
      execute() {
        throw new Error("refused before spawning");
      },
    });
    await assert.rejects(refusing.startRun({ prompt: "ok", agentId: "other" }), /refused before spawning/);
    const refused = rows.list({ agentId: "other" }).filter((r) => r.error === "refused before spawning");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].status, "failed");
    assert.equal(refused[0].costUsd, 0, "nothing launched: cost 0");
    assert.notEqual(refused[0].costStatus, "unpriced");
    refusing.shutdown();

    assert.deepEqual(
      rows.budgets
        .unknownCostSince({ scope: "global", scopeId: null }, utcMonthStart(new Date()))
        .map((r) => r.id)
        .sort(),
      [oldBuild.id, noStart.id].sort(),
    );
  } finally {
    await t.close();
  }
});

test("migration 25 backfills cost_status of finished runs; old unpriced rows of the month count", async () => {
  const t = setup();
  try {
    const priced = await t.run("other");
    const crashed = await t.run("other", "crash");
    t.db.prepare("UPDATE runs SET billing_type = 'subscription' WHERE id = ?").run(priced.id);
    // Back to schema 24, as an upgraded installation would be.
    t.db.exec(
      "ALTER TABLE runs DROP COLUMN max_budget_usd; ALTER TABLE runs DROP COLUMN cost_status; ALTER TABLE budgets DROP COLUMN unpriced_policy; DELETE FROM schema_migrations WHERE version IN (25, 26);",
    );
    const dataDir = path.dirname(t.db.prepare("PRAGMA database_list").get().file);
    const db = openDatabase(dataDir);
    try {
      const rows = new RunRepository(db);
      assert.equal(rows.get(priced.id).costStatus, "estimated", "subscription: estimated");
      assert.equal(rows.get(crashed.id).costStatus, "unpriced");
      rows.budgets.upsert({
        scope: "global",
        scopeId: null,
        amountUsd: 5,
        warnPercent: 80,
        hardStop: true,
        unpricedPolicy: "count",
      });
      assert.deepEqual(
        rows.budgets.unknownCostSince({ scope: "global", scopeId: null }, utcMonthStart(new Date())).map((r) => r.id),
        [crashed.id],
      );
    } finally {
      db.close();
    }
  } finally {
    await t.close();
  }
});
