/**
 * The guided first run (#204): `run --first` is the same code as the last step of an interactive
 * `init`. Answers go in on stdin (a pipe); fake-claude.js plays the run.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { builtinHarnesses, harnessRefusal, loadConfig } from "@duskfleet/core";
import { defaultHarness } from "../dist/agent-clis.js";
import {
  FIRST_RUN_COST_NOTE,
  FIRST_RUN_PROMPT,
  firstRunAgentFields,
  firstRunAgentProblems,
  firstRunCostNote,
  harnessFromAnswer,
} from "../dist/first-run.js";
import { offersFirstRun } from "../dist/init.js";
import { testEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");
const cliEntry = path.join(here, "..", "dist", "cli.js");

/** A fresh setup: no agent, no project, claude found through CLAUDE_BIN. */
function makeRoot(extraYaml = "") {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-first-run-"));
  const configDir = path.join(root, "config");
  mkdirSync(configDir);
  const project = path.join(root, "my-app");
  mkdirSync(project);
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\ndefault_agent: null\nclaude:\n  default_timeout_minutes: 0.05\n${extraYaml}`,
  );
  writeFileSync(path.join(configDir, "projects.yaml"), "projects: {}\n");
  const agentFile = path.join(root, "data", "agents", "first-run.md");
  return { root, configDir, project: realpathSync(project), agentFile };
}

function cli(configDir, args, input = "", extraEnv = {}) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn", CLAUDE_BIN: fakeBinary, ...extraEnv }),
    encoding: "utf8",
    input,
  });
}

/**
 * Env where only Codex CLI is found: no CLAUDE_BIN (undefined is not passed to the child),
 * Copilot points at a missing file, PATH holds only `node` (no real `claude` of the machine) and
 * HOME is empty (no ~/.local/bin/claude).
 */
function onlyCodexEnv(root) {
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, path.join(bin, "node"));
  const home = path.join(root, "home");
  mkdirSync(home, { recursive: true });
  const missing = path.join(root, "no-such-binary");
  return { CLAUDE_BIN: undefined, COPILOT_BIN: missing, CURSOR_BIN: missing, PATH: bin, HOME: home };
}

test("run --first end to end: registers the project, creates the agent, runs haiku, prints the summary, deletes on n", () => {
  const { root, configDir, project, agentFile } = makeRoot();
  try {
    // Path from stdin, then "n" to "Keep the first-run agent?".
    const res = cli(configDir, ["run", "--first"], `${project}\nn\n`);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /read-only "first-run" agent, runs it with haiku and costs cents/);
    assert.match(res.stdout, /Project "my-app" registered in .+projects\.yaml/);
    assert.match(res.stdout, /Agent "first-run" written to .+first-run\.md/);
    assert.match(res.stdout, /Run \S+: completed/);
    assert.match(res.stdout, /duration \d+\.\d s, \d+ tokens \(\d+ in, \d+ out\), (API value|Cost) \$0\.0123/);
    assert.match(res.stdout, /The agent said:/);
    assert.match(res.stdout, /duskfleet run-info \S+/);
    assert.match(res.stdout, /duskfleet dashboard/);
    assert.match(res.stdout, /Deleted .+first-run\.md \(the run keeps its agent id\)/);
    assert.equal(existsSync(agentFile), false, "the agent was deleted on n");

    const config = loadConfig(configDir);
    assert.equal(config.projects.get("my-app")?.path, project, "registered in the private registry");
    assert.ok(readFileSync(config.userProjectsFile, "utf8").includes("my-app"));

    const runs = JSON.parse(cli(configDir, ["runs", "--json"]).stdout);
    assert.equal(runs.length, 1);
    const info = JSON.parse(cli(configDir, ["run-info", runs[0].id, "--json"]).stdout);
    assert.equal(info.agentId, "first-run", "the run row keeps its agent id after the delete");
    assert.equal(info.modelRequested, "haiku");
    assert.equal(info.projectId, "my-app");
    assert.equal(info.prompt, FIRST_RUN_PROMPT);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first twice: the agent is kept by default and reused on the second pass", () => {
  const { root, configDir, project, agentFile } = makeRoot();
  try {
    const first = cli(configDir, ["run", "--first", "--project", project], "\n");
    assert.equal(first.status, 0, first.stderr + first.stdout);
    assert.match(first.stdout, /Kept: .+first-run\.md/);
    assert.ok(existsSync(agentFile));
    const agent = loadConfig(configDir).agents.get("first-run");
    assert.equal(agent.model, "haiku");
    assert.equal(agent.permissionMode, "dontAsk");
    assert.deepEqual(agent.disallowedTools, ["Edit", "Write", "NotebookEdit"]);

    // No answer at all (end of input): the default keeps the agent again.
    const second = cli(configDir, ["run", "--first", "--project", project]);
    assert.equal(second.status, 0, second.stderr + second.stdout);
    assert.match(second.stdout, /Agent "first-run" already exists \(.+\); using it\./);
    assert.doesNotMatch(second.stdout, /registered in/, "the project is registered once");
    assert.match(second.stdout, /Run \S+: completed/);
    assert.doesNotMatch(
      second.stdout,
      /Keep the first-run agent/,
      "a pre-existing agent is never offered for deletion",
    );
    assert.ok(existsSync(agentFile));

    // Even an explicit "n" cannot delete a file this pass did not write.
    const third = cli(configDir, ["run", "--first", "--project", project], "n\n");
    assert.equal(third.status, 0, third.stderr + third.stdout);
    assert.ok(existsSync(agentFile));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first --json (#571): stdout is the run record as JSON, the human lines and questions on stderr", () => {
  const { root, configDir, project, agentFile } = makeRoot();
  try {
    const res = cli(configDir, ["run", "--first", "--project", project, "--json"], "n\n");
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const run = JSON.parse(res.stdout);
    assert.equal(run.status, "completed");
    assert.equal(run.agentId, "first-run");
    assert.equal(run.projectId, "my-app");
    assert.match(res.stderr, /First run on Claude Code: It creates a read-only "first-run" agent/);
    assert.match(res.stderr, /Run \S+: completed/);
    assert.match(res.stderr, /Keep the first-run agent\? \[Y\/n\]/);
    assert.match(res.stderr, /Deleted .+first-run\.md/);
    assert.equal(existsSync(agentFile), false, "the answer on stdin still deletes the agent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first on Ctrl-C cancels the run, asks nothing, keeps the agent and exits 130 (#611)", async () => {
  // FAKE_CLAUDE_MODE=hang overrides the fixed first-run prompt; the pid file says when it is up.
  const { root, configDir, project, agentFile } = makeRoot('  env_passthrough: ["FAKE_CLAUDE_*"]\n');
  const yamlPath = path.join(configDir, "duskfleet.yaml");
  // A minute, not 3 s: the signal must be what stops the run, never its timeout.
  writeFileSync(
    yamlPath,
    readFileSync(yamlPath, "utf8").replace("default_timeout_minutes: 0.05", "default_timeout_minutes: 1"),
  );
  const pidFile = path.join(root, "claude.pid");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let childPid = null;
  let child = null;
  try {
    child = spawn(process.execPath, [cliEntry, "run", "--first", "--project", project], {
      env: testEnv({
        DUSKFLEET_CONFIG: configDir,
        DUSKFLEET_LOG_LEVEL: "warn",
        CLAUDE_BIN: fakeBinary,
        FAKE_CLAUDE_MODE: "hang",
        FAKE_CLAUDE_PID_FILE: pidFile,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    // Up to 60 s: a loaded machine takes tens of seconds to start the CLI.
    for (let i = 0; i < 1200 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(pidFile), `the fake claude never started: ${stderr}${stdout}`);
    childPid = Number(readFileSync(pidFile, "utf8"));
    child.kill("SIGINT");
    const { code, signal } = await exited;
    assert.equal(signal, null, stderr);
    assert.equal(code, 130, stderr + stdout);
    assert.match(stderr, /SIGINT: cancelling run/);
    assert.match(stdout, /Run \S+: cancelled/);
    assert.doesNotMatch(stdout, /Keep the first-run agent\?/, "no question after a Ctrl-C");
    assert.match(stdout, /Kept the first-run agent \(interrupted, nothing asked\)/);
    assert.ok(existsSync(agentFile), "the agent file stays");
    assert.equal(alive(childPid), false, "the agent CLI is gone once run --first has exited");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (childPid && alive(childPid)) process.kill(childPid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first refuses a relative --project with a message that does not point at the CLI (#571)", () => {
  const { root, configDir, agentFile } = makeRoot();
  try {
    for (const args of [
      ["run", "--first", "--project", "playground/scratch"],
      ["run", "--first", "--project", "playground/scratch", "--json"],
    ]) {
      const res = cli(configDir, args);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /project path must be absolute, got "playground\/scratch"; give the full path/);
      assert.doesNotMatch(res.stderr, /only the CLI resolves/);
      if (args.includes("--json")) assert.equal(res.stdout, "", "no human line and no JSON on stdout");
    }
    assert.equal(existsSync(agentFile), false);
    assert.equal(loadConfig(configDir).projects.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first refuses an existing first-run agent that is not read-only and cheap, before registering anything", () => {
  const { root, configDir, project, agentFile } = makeRoot();
  try {
    mkdirSync(path.dirname(agentFile), { recursive: true });
    writeFileSync(
      agentFile,
      "---\ndescription: mine\nmodel: haiku\npermission_mode: acceptEdits\nallowed_tools: [Read, Bash]\nmax_budget_usd: 5\n---\nI edit things.\n",
    );
    assert.ok(loadConfig(configDir).agents.has("first-run"), "the fixture agent loads");
    const res = cli(configDir, ["run", "--first", "--project", project], "n\n");
    assert.equal(res.status, 1, res.stderr + res.stdout);
    assert.match(res.stderr, /existing "first-run" agent .+ is not the read-only, cheap agent/);
    assert.match(res.stderr, /permission_mode is acceptEdits/);
    assert.match(res.stderr, /disallowed_tools lacks Edit, Write, NotebookEdit/);
    assert.match(res.stderr, /allowed_tools contains Bash/);
    assert.match(res.stderr, /max_budget_usd is \$5, above \$0\.25/);
    assert.equal(loadConfig(configDir).projects.size, 0, "nothing registered");
    assert.equal(JSON.parse(cli(configDir, ["runs", "--json"]).stdout).length, 0, "nothing run");
    assert.ok(existsSync(agentFile), "the user's agent is left alone");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first refuses a first-run file that does not load (#569): unchanged, nothing registered, no delete offered", () => {
  const { root, configDir, project, agentFile } = makeRoot();
  try {
    mkdirSync(path.dirname(agentFile), { recursive: true });
    const content =
      "---\nid: first-run\ndescription: my own\nmodel: haiku\npermission_mode: dontAsk\nallowed_tools: [Read, Grep, Glob]\ndisallowed_tools: [Edit, Write, NotebookEdit]\nmax_budget: 0.25\n---\nMy hand-written persona.\n";
    writeFileSync(agentFile, content);
    const config = loadConfig(configDir);
    assert.equal(config.agents.has("first-run"), false, "the fixture file is skipped");
    assert.ok(config.skippedAgents.some((s) => s.id === "first-run"));
    for (const input of ["", "n\n"]) {
      const res = cli(configDir, ["run", "--first", "--project", project], input);
      assert.equal(res.status, 1, res.stderr + res.stdout);
      assert.match(res.stderr, /agent "first-run" is unavailable: its file .+first-run\.md does not load/);
      assert.match(res.stderr, /max_budget/);
      assert.doesNotMatch(res.stdout, /written to|Keep the first-run agent|Deleted/);
      assert.equal(readFileSync(agentFile, "utf8"), content, "the user's file is unchanged");
      assert.equal(loadConfig(configDir).projects.size, 0, "nothing registered");
      assert.equal(JSON.parse(cli(configDir, ["runs", "--json"]).stdout).length, 0, "nothing run");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("firstRunAgentProblems: the step's own agent passes, a project binding elsewhere does not", () => {
  const { root, configDir, project } = makeRoot();
  try {
    const config = loadConfig(configDir);
    const agent = {
      id: "first-run",
      source: "user",
      name: "first-run",
      description: "",
      model: "haiku",
      permissionMode: "dontAsk",
      allowedTools: ["Read", "Grep", "Glob"],
      disallowedTools: ["Edit", "Write", "NotebookEdit"],
      maxBudgetUsd: 0.25,
      systemPrompt: "",
      sourcePath: "x",
    };
    assert.deepEqual(firstRunAgentProblems(agent, project, config), []);
    assert.deepEqual(firstRunAgentProblems({ ...agent, project: "other" }, project, config), [
      'it is bound to project "other"',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first matches a project registered through a symlink, and an agent bound to it", () => {
  const { root, configDir, project, agentFile } = makeRoot();
  try {
    const link = path.join(root, "link-to-app");
    symlinkSync(project, link, "dir");
    writeFileSync(path.join(configDir, "projects.yaml"), `projects:\n  linked:\n    path: ${JSON.stringify(link)}\n`);
    const res = cli(configDir, ["run", "--first", "--project", project], "\n");
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.doesNotMatch(res.stdout, /registered in/, "no duplicate entry for the same directory");
    assert.match(res.stdout, /started on "linked"/);
    assert.deepEqual([...loadConfig(configDir).projects.keys()], ["linked"]);

    const config = loadConfig(configDir);
    const agent = { ...config.agents.get("first-run"), project: "linked" };
    assert.deepEqual(firstRunAgentProblems(agent, project, config), [], "bound to the same directory");
    assert.ok(existsSync(agentFile));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first: a run refused by startRun (spent budget) is reported, and the agent it created is offered for deletion", () => {
  const { root, configDir, project, agentFile } = makeRoot();
  try {
    const first = cli(configDir, ["run", "--first", "--project", project], "n\n");
    assert.equal(first.status, 0, first.stderr + first.stdout);
    assert.equal(existsSync(agentFile), false);

    // The first run cost $0.0123: a global hard-stop budget of $0.01 is spent.
    const db = new DatabaseSync(path.join(root, "data", "duskfleet.db"));
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO budgets (id, scope, scope_id, amount_usd, warn_percent, hard_stop, created_at, updated_at) VALUES ('b1', 'global', NULL, 0.01, 80, 1, ?, ?)",
    ).run(now, now);
    db.close();

    const res = cli(configDir, ["run", "--first", "--project", project], "n\n");
    assert.equal(res.status, 1, res.stderr + res.stdout);
    assert.match(res.stderr, /First run: the run was refused, nothing was run: .*budget/i);
    assert.match(res.stdout, /Deleted .+first-run\.md/, "the agent this pass wrote is offered for deletion");
    assert.equal(existsSync(agentFile), false);
    assert.equal(JSON.parse(cli(configDir, ["runs", "--json"]).stdout).length, 1, "no second run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run --first refuses a path outside allowed_project_roots with the config hint, creating nothing", () => {
  const allowed = mkdtempSync(path.join(tmpdir(), "duskfleet-allowed-"));
  const { root, configDir, project, agentFile } = makeRoot(`allowed_project_roots: [${JSON.stringify(allowed)}]\n`);
  try {
    const res = cli(configDir, ["run", "--first", "--project", project]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /outside allowed_project_roots/);
    assert.match(
      res.stderr,
      /add its parent to allowed_project_roots in .+duskfleet\.yaml \(docs\/configuration\.md\)/,
    );
    assert.equal(existsSync(agentFile), false);
    assert.equal(loadConfig(configDir).projects.size, 0);

    const extra = cli(configDir, ["run", "--first", "--agent", "x"]);
    assert.notEqual(extra.status, 0);
    assert.match(extra.stderr, /run --first takes only --project/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(allowed, { recursive: true, force: true });
  }
});

for (const [harness, cost, label] of [
  ["codex", /Codex subscription's usage; no dollar cost is reported/, "Codex CLI"],
  ["copilot", /premium request of your Copilot plan; no dollar cost is reported/, "GitHub Copilot CLI"],
]) {
  test(`run --first --harness ${harness} (#489): an agent with only fields the harness honours, run through the fake CLI`, () => {
    const { root, configDir, project } = makeRoot();
    try {
      const res = cli(configDir, ["run", "--first", "--harness", harness, "--project", project], "\n");
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, new RegExp(`First run on ${label}: `));
      assert.match(res.stdout, cost);
      assert.match(res.stdout, new RegExp(`started on "my-app" with ${label}; waiting`));
      assert.match(res.stdout, /Run \S+: completed/);
      assert.match(res.stdout, /no cost in dollars reported/);
      const agent = loadConfig(configDir).agents.get("first-run");
      assert.equal(agent.harness, harness);
      assert.equal(agent.permissionMode, "dontAsk", "read-only: Codex's read-only sandbox, Copilot's deny by default");
      assert.equal(agent.maxBudgetUsd, undefined, "no dollar budget: the harness cannot honour one");
      assert.equal(agent.model, undefined, "the CLI's own default model");
      if (harness === "copilot") {
        assert.deepEqual(agent.allowedTools, ["read"]);
        assert.deepEqual(agent.disallowedTools, ["write", "shell"]);
      } else {
        assert.equal(agent.allowedTools, undefined, "Codex takes no tool rules");
      }
      const runs = JSON.parse(cli(configDir, ["runs", "--json"]).stdout);
      const info = JSON.parse(cli(configDir, ["run-info", runs[0].id, "--json"]).stdout);
      assert.equal(info.harness, harness);
      assert.equal(info.modelRequested ?? null, null);

      // A later plain run --first (Claude usable too) reuses the kept agent on its own harness (#490).
      const again = cli(configDir, ["run", "--first", "--project", project], "\n");
      assert.equal(again.status, 0, again.stderr + again.stdout);
      assert.match(again.stdout, /Agent "first-run" already exists/);
      assert.match(again.stdout, new RegExp(`started on "my-app" with ${label}; waiting`));
      assert.doesNotMatch(again.stderr, /runs on harness/);

      // An explicit --harness for another CLI is not this step's agent.
      const other = cli(configDir, ["run", "--first", "--harness", "claude", "--project", project], "\n");
      assert.equal(other.status, 1, other.stderr + other.stdout);
      assert.match(other.stderr, new RegExp(`it runs on harness ${harness}, not claude`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("run --first with only Codex CLI found (#489): defaults to it", () => {
  const { root, configDir, project } = makeRoot();
  try {
    const res = cli(configDir, ["run", "--first", "--project", project], "\n", onlyCodexEnv(root));
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /First run on Codex CLI: /);
    assert.equal(loadConfig(configDir).agents.get("first-run").harness, "codex");

    // A CLI that is not found is refused by name, before anything is written.
    const refused = cli(configDir, ["run", "--first", "--harness", "copilot", "--project", project], "", {
      ...onlyCodexEnv(path.join(root, "again")),
    });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /GitHub Copilot CLI is not usable here \(GitHub Copilot CLI: not found/);
    const unknown = cli(configDir, ["run", "--first", "--harness", "gemini", "--project", project]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /--harness must be one of claude, copilot, codex, cursor, got "gemini"/);
    assert.equal(JSON.parse(cli(configDir, ["runs", "--json"]).stdout).length, 1, "nothing else run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("first run harness choice: Claude Code by default when usable, else the first found; answers by name", () => {
  assert.equal(defaultHarness(["claude", "copilot", "codex"]), "claude");
  assert.equal(defaultHarness(["copilot", "codex"]), "copilot");
  assert.equal(defaultHarness(["codex"]), "codex");
  assert.equal(defaultHarness([]), null);
  const usable = ["claude", "codex"];
  assert.equal(harnessFromAnswer("", usable, "claude"), "claude");
  assert.equal(harnessFromAnswer(null, usable, "claude"), "claude");
  assert.equal(harnessFromAnswer(" Codex ", usable, "claude"), "codex");
  assert.equal(harnessFromAnswer("copilot", usable, "claude"), null, "not one of the usable ones");
  assert.equal(firstRunCostNote("claude"), FIRST_RUN_COST_NOTE);
});

test("the first-run agent of each harness passes that harness's checks", () => {
  for (const harness of ["claude", "copilot", "codex", "cursor"]) {
    const fields = firstRunAgentFields(harness);
    assert.equal(harnessRefusal(fields, builtinHarnesses), null, harness);
  }
});

test("init offers the first run only on a terminal and never under --yes", () => {
  assert.equal(offersFirstRun(true, true), false);
  assert.equal(offersFirstRun(true, false), false);
  assert.equal(offersFirstRun(false, false), false);
  assert.equal(offersFirstRun(false, true), true);
});
