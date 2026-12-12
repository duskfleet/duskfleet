/**
 * Model overrides (issue #604): `model: ""` or a blank string on `run_agent` used to be treated as
 * an override, so the agent's own `model:` was dropped and the run fell back to the CLI default —
 * the most expensive one. An empty or blank value is now treated as omitted, the way the CLI's
 * `run --model=` already does, and the run records `modelRequested: null`.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ClaudeCodeExecutor, HarnessRegistry, loadConfig, openDatabase, RunManager, RunRepository } from "@duskfleet/core";
import { testEnv } from "./helpers.js"; // before @duskfleet/core: drops an inherited CLAUDE_BIN

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeClaude = path.join(here, "fake-claude.js");

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-model-override-"));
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
      "  default_max_budget_usd: 2",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(configDir, "projects.yaml"),
    `projects:\n  demo:\n    path: ${JSON.stringify(realpathSync(project))}\n`,
  );
  writeFileSync(path.join(configDir, "agents", "cheap.md"), "---\nmodel: haiku\n---\nBe brief.\n");
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const registry = new HarnessRegistry([
    new ClaudeCodeExecutor({ binary: fakeClaude, strictMcpConfig: true, allowBypassPermissions: false }),
  ]);
  const repo = new RunRepository(db);
  const runs = new RunManager(config, repo, registry);
  const cleanup = () => {
    runs.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { project: realpathSync(project), runs, repo, cleanup };
}

/** The model as it appears in the child's argv. */
function argvModel(argv) {
  const at = argv.indexOf("--model");
  return at === -1 ? null : argv[at + 1];
}

test("an empty or blank model is omitted, so the agent's model still reaches the child", async () => {
  const t = setup();
  try {
    for (const model of ["", "  "]) {
      const started = await t.runs.startRun({
        agentId: "cheap",
        projectPath: t.project,
        prompt: `hello ${JSON.stringify(model)}`,
        model,
      });
      assert.equal(t.repo.get(started.id).modelRequested, null, `${JSON.stringify(model)}: nothing requested`);
      const run = await t.runs.waitForRun(started.id, 15_000);
      assert.equal(
        argvModel(run.command.argv),
        "haiku",
        `${JSON.stringify(model)}: argv ${run.command.argv.join(" ")}`,
      );
      assert.equal(run.status, "completed");
    }
  } finally {
    t.cleanup();
  }
});

test("a real model still wins over the agent's and is recorded", async () => {
  const t = setup();
  try {
    const started = await t.runs.startRun({
      agentId: "cheap",
      projectPath: t.project,
      prompt: "hello",
      model: "sonnet",
    });
    assert.equal(t.repo.get(started.id).modelRequested, "sonnet");
    const run = await t.runs.waitForRun(started.id, 15_000);
    assert.equal(argvModel(run.command.argv), "sonnet");
  } finally {
    t.cleanup();
  }
});
