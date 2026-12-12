/**
 * Issue #531: a dollar budget for one run that the harness cannot stop at (`hardBudgetUsd`
 * false: codex, copilot, cursor) is refused when the schedule is created or updated, with the
 * field named, like `effort` / `gate.agent.effort` (#497). Before, create stored it and the
 * refusal came from `RunManager.startRun` on every fire: a gate error each tick, and a
 * `resume_once` that always started fresh.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "./helpers.js"; // before @duskfleet/core: drops an inherited CLAUDE_BIN
import {
  ClaudeCodeExecutor,
  CodexExecutor,
  CopilotExecutor,
  HarnessRegistry,
  harnessBudgetRefusal,
  loadConfig,
  openDatabase,
  RunManager,
  RunRepository,
  ScheduleRepository,
  Scheduler,
} from "@duskfleet/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeClaude = path.join(here, "fake-claude.js");
const fakeCopilot = path.join(here, "fake-copilot.js");
const fakeCodex = path.join(here, "fake-codex.js");

const AGENTS = {
  claude: "permission_mode: dontAsk",
  "claude-gate": "permission_mode: dontAsk",
  codex: "harness: codex\npermission_mode: acceptEdits",
  "codex-gate": "harness: codex\npermission_mode: dontAsk",
  copilot: "harness: copilot\nallowed_tools: [write]",
  "copilot-gate": "harness: copilot\nallowed_tools: [write]",
};

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-schedule-budget-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    [
      "data_dir: ../data",
      `allowed_project_roots: [${JSON.stringify(root)}]`,
      "claude:",
      `  binary: ${JSON.stringify(fakeClaude)}`,
      "copilot:",
      `  binary: ${JSON.stringify(fakeCopilot)}`,
      "codex:",
      `  binary: ${JSON.stringify(fakeCodex)}`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(configDir, "projects.yaml"),
    `projects:\n  demo:\n    path: ${JSON.stringify(realpathSync(project))}\n`,
  );
  for (const [id, frontmatter] of Object.entries(AGENTS)) {
    writeFileSync(path.join(configDir, "agents", `${id}.md`), `---\n${frontmatter}\n---\nBe brief.\n`);
  }
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const registry = new HarnessRegistry([
    new ClaudeCodeExecutor({ binary: fakeClaude, strictMcpConfig: true, allowBypassPermissions: false }),
    new CopilotExecutor({ binary: config.copilot.binary }),
    new CodexExecutor({ binary: config.codex.binary }),
  ]);
  const runs = new RunManager(config, new RunRepository(db), registry);
  const schedules = new ScheduleRepository(db);
  const scheduler = new Scheduler(schedules, runs, { tickMs: 1000, holder: "A" });
  const cleanup = () => {
    scheduler.stop();
    runs.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { schedules, scheduler, cleanup };
}

const base = (agentId, extra = {}) => ({
  name: `s-${agentId}`,
  agentId,
  projectId: "demo",
  prompt: "hello",
  cron: "0 3 * * *",
  ...extra,
});

test("harnessBudgetRefusal names the field on a harness without a hard dollar budget", () => {
  const refuse = harnessBudgetRefusal;
  assert.equal(
    refuse(0.2, "gate.agent.budget_usd", { id: "x", harness: "codex" }),
    'agent "x": gate.agent.budget_usd is not supported by harness codex (it cannot stop a run at a dollar budget)',
  );
  assert.equal(refuse(undefined, "resume_budget_usd", { id: "x", harness: "codex" }), null, "unset");
  assert.equal(refuse(null, "resume_budget_usd", { id: "x", harness: "codex" }), null, "cleared");
  assert.equal(refuse(1, "resume_budget_usd", { id: "x" }), null, "claude stops at a budget");
  assert.equal(refuse(1, "resume_budget_usd", { id: "x", harness: "nope" }), null, "unknown: left to harnessRefusal");
});

test("create_schedule refuses gate.agent.budget_usd for a codex or copilot gate agent", () => {
  const t = setup();
  try {
    for (const gateAgent of ["codex-gate", "copilot-gate"]) {
      const harness = gateAgent.split("-")[0];
      const gate = { agent: { agentId: gateAgent, prompt: "check", budgetUsd: 0.2 } };
      assert.throws(
        () => t.scheduler.create(base("claude", { gate })),
        new RegExp(`agent "${gateAgent}": gate\\.agent\\.budget_usd is not supported by harness ${harness}`),
      );
    }
    assert.equal(t.schedules.list().length, 0, "nothing stored");
    const ok = t.scheduler.create(base("claude", { gate: { agent: { agentId: "codex-gate", prompt: "check" } } }));
    assert.ok(ok.id, "the same gate without a budget is accepted");
    const claudeGate = t.scheduler.create(
      base("copilot", { gate: { agent: { agentId: "claude-gate", prompt: "check", budgetUsd: 0.2 } } }),
    );
    assert.ok(claudeGate.id, "a claude gate agent keeps its budget");
  } finally {
    t.cleanup();
  }
});

test("update_schedule refuses a gate budget for a codex gate agent", () => {
  const t = setup();
  try {
    const s = t.scheduler.create(base("claude"));
    const gate = { agent: { agentId: "codex-gate", prompt: "check", budgetUsd: 0.2 } };
    assert.throws(
      () => t.scheduler.update(s.id, { gate }),
      /agent "codex-gate": gate\.agent\.budget_usd is not supported by harness codex/,
    );
    assert.equal(t.schedules.get(s.id).gate, null, "the gate was not stored");
  } finally {
    t.cleanup();
  }
});

test("create_schedule and update_schedule refuse resume_budget_usd for a codex or copilot agent", () => {
  const t = setup();
  try {
    for (const agentId of ["codex", "copilot"]) {
      assert.throws(
        () => t.scheduler.create(base(agentId, { onFailure: "resume_once", resumeBudgetUsd: 2 })),
        new RegExp(`agent "${agentId}": resume_budget_usd is not supported by harness ${agentId}`),
      );
    }
    const s = t.scheduler.create(base("codex", { onFailure: "resume_once" }));
    assert.throws(
      () => t.scheduler.update(s.id, { resumeBudgetUsd: 2 }),
      /agent "codex": resume_budget_usd is not supported by harness codex/,
    );
    assert.equal(t.schedules.get(s.id).resumeBudgetUsd, null);
    const claude = t.scheduler.create(base("claude", { onFailure: "resume_once", resumeBudgetUsd: 2 }));
    assert.equal(t.schedules.get(claude.id).resumeBudgetUsd, 2, "claude keeps its resume budget");
  } finally {
    t.cleanup();
  }
});
