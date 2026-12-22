/**
 * End-to-end smoke test using the fake Claude binary. Exercises the real
 * RunManager, executor, SQLite storage and state machine without network.
 *
 *   npm run build && npm test
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./helpers.js"; // before @duskfleet/core: drops an inherited CLAUDE_BIN

import {
  agentDefinitionHash,
  agentSpecSchema,
  billingTypeOf,
  budgetPlan,
  ClaudeCodeExecutor,
  loadConfig,
  looksLikeContextExhaustion,
  MAX_TIMEOUT_MINUTES,
  mergeResults,
  needsReview,
  openDatabase,
  REVIEW_REASON_LABELS,
  RunManager,
  RunRepository,
  reviewReasons,
  runSilence,
  summarizeRun,
  WRAP_UP_PROMPT,
} from "@duskfleet/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");

/** `extraYaml` is appended to duskfleet.yaml; `agents` maps an id to extra agent files (full Markdown). */
function makeApp({ extraYaml = "", agents = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-test-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  const realProject = realpathSync(project); // validation resolves symlinks (/tmp -> /private/tmp on macOS)
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\nallowed_project_roots: ["${root}"]\ndefault_agent: coder\nclaude:\n  binary: "${fakeBinary}"\n  default_timeout_minutes: 0.05\n  env_passthrough: ["FAKE_CLAUDE_*"]\n${extraYaml}`,
  );
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\npermission_mode: acceptEdits\n---\nBe brief.\n`);
  for (const [id, content] of Object.entries(agents)) {
    writeFileSync(path.join(configDir, "agents", `${id}.md`), content);
  }
  writeFileSync(
    path.join(configDir, "agents", "no-reserve.md"),
    `---\nmax_budget_usd: 2\nwrap_up_reserve_usd: 0\n---\nNo wrap-up.\n`,
  );
  writeFileSync(path.join(configDir, "agents", "tiny.md"), `---\nmax_budget_usd: 0.6\n---\nTiny budget.\n`);
  writeFileSync(
    path.join(configDir, "agents", "connected.md"),
    `---\npermission_mode: dontAsk\ninherit_mcp: true\nadd_dirs: ["${root}/extra"]\nallowed_tools: ["mcp__claude_ai_Figma", "mcp__plugin_productivity_atlassian", "mcp__claude_ai_Figma__get_metadata"]\n---\nUse MCP.\n`,
  );
  writeFileSync(
    path.join(configDir, "agents", "two-servers.md"),
    `---\npermission_mode: dontAsk\ninherit_mcp: true\nallowed_tools: ["mcp__example_tracker", "mcp__example_design"]\n---\nUse MCP.\n`,
  );
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const executor = new ClaudeCodeExecutor({
    binary: config.claude.binary,
    strictMcpConfig: true,
    allowBypassPermissions: false,
  });
  const runs = new RunManager(config, new RunRepository(db), executor);
  const cleanup = async () => {
    runs.shutdown();
    await new Promise((r) => setTimeout(r, 300)); // let killed processes close and handlers settle
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, config, project: realProject, runs, db, cleanup };
}

test("successful run is recorded with metrics", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "ok", projectPath: app.project, model: "haiku" });
    assert.equal(started.status, "running");
    assert.ok(started.claudeSessionId);
    assert.equal(started.command.binary, fakeBinary);
    assert.equal(started.command.cwd, app.project);
    assert.deepEqual(started.command.argv.slice(0, 4), ["-p", "--output-format", "stream-json", "--verbose"]);
    assert.ok(started.command.argv.includes("--model") && started.command.argv.includes("haiku"));
    assert.ok(started.command.argv.includes("--append-system-prompt"));
    assert.ok(!started.command.argv.includes("ok"), "the prompt goes on stdin: not in argv, not in command_json");
    assert.ok(!started.command.argv.includes("--"), "no positional prompt left to guard");
    assert.equal(started.prompt, "ok", "the prompt column keeps it");

    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.modelUsed, "haiku");
    assert.equal(run.exitCode, 0);
    assert.equal(run.numTurns, 2);
    assert.equal(run.toolCalls, 1);
    assert.equal(run.inputTokens, 22);
    assert.equal(run.outputTokens, 13);
    assert.equal(run.cacheReadTokens, 24254);
    assert.equal(run.costUsd, 0.0123);
    assert.equal(run.resultText, "Done: created hello.txt");
    assert.equal(run.terminationReason, "completed");
    assert.equal(run.humanIntervention, false);
    assert.ok(run.durationMs >= 0);

    const events = app.runs.events(run.id).map((e) => e.type);
    assert.deepEqual(events, ["status_change", "status_change", "init", "tool_use", "status_change"]);
  } finally {
    await app.cleanup();
  }
});

test("billingTypeOf: an ANTHROPIC_API_KEY in the child's environment means api, else subscription", () => {
  assert.equal(billingTypeOf({ ANTHROPIC_API_KEY: "sk-ant-test" }), "api");
  assert.equal(billingTypeOf({}), "subscription");
  assert.equal(billingTypeOf({ ANTHROPIC_API_KEY: "  " }), "subscription", "a blank key authenticates nothing");
});

test("billing_type is recorded when the run spawns and survives the reload", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "ok", projectPath: app.project });
    const expected = billingTypeOf(process.env);
    assert.equal(started.billingType, expected);
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.billingType, expected);
    assert.equal(summarizeRun(run).billingType, expected);
    const raw = app.db.prepare("SELECT billing_type FROM runs WHERE id = ?").get(run.id);
    assert.equal(raw.billing_type, expected);
  } finally {
    await app.cleanup();
  }
});

test("last_event_at is stamped when the run produces output", async () => {
  const app = makeApp();
  try {
    const before = new Date().toISOString();
    const started = await app.runs.startRun({ prompt: "ok", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.ok(run.lastEventAt, "set by the first stream-json event");
    assert.ok(run.lastEventAt >= before && run.lastEventAt <= run.endedAt);
  } finally {
    await app.cleanup();
  }
});

test("runSilence: running rows only, 5 min suspicious, 15 min critical, start time before any event", () => {
  const now = Date.parse("2026-10-21T12:00:00Z");
  const ago = (min) => new Date(now - min * 60_000).toISOString();
  const running = (lastEventAt, startedAt = ago(60)) => ({ status: "running", startedAt, lastEventAt });
  assert.equal(runSilence(running(ago(4)), now), null);
  assert.deepEqual(runSilence(running(ago(5)), now), { level: "suspicious", silentMs: 5 * 60_000 });
  assert.equal(runSilence(running(ago(14)), now).level, "suspicious");
  assert.equal(runSilence(running(ago(15)), now).level, "critical");
  assert.equal(runSilence(running(null, ago(6)), now).level, "suspicious", "no event yet: silent since the start");
  assert.equal(runSilence(running(null, ago(2)), now), null);
  assert.equal(runSilence({ status: "completed", startedAt: ago(60), lastEventAt: ago(30) }, now), null);
  assert.equal(runSilence({ status: "pending", startedAt: null, lastEventAt: null }, now), null);
});

test("eval bundle: agent_hash, model_used and claude_code_version are stored on the run", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "ok", projectPath: app.project, model: "haiku" });
    assert.match(started.agentHash, /^[0-9a-f]{12}$/, "hashed at start, before the child runs");
    assert.equal(started.claudeCodeVersion, null, "unknown until the init line");
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.agentHash, started.agentHash);
    assert.equal(run.modelUsed, "haiku");
    assert.equal(run.claudeCodeVersion, "9.9.9", "from the init line of fake-claude.js");
    const summary = summarizeRun(run);
    assert.equal(summary.agentHash, run.agentHash);
    assert.equal(summary.claudeCodeVersion, "9.9.9");
    const raw = app.db.prepare("SELECT agent_hash, claude_code_version FROM runs WHERE id = ?").get(run.id);
    assert.deepEqual({ ...raw }, { agent_hash: run.agentHash, claude_code_version: "9.9.9" });

    // Same agent, same hash; an edit to the agent file changes it.
    const again = await app.runs.startRun({ prompt: "ok", projectPath: app.project });
    await app.runs.waitForRun(again.id, 10_000);
    assert.equal(again.agentHash, run.agentHash);
    writeFileSync(
      path.join(app.root, "config", "agents", "coder.md"),
      `---\npermission_mode: acceptEdits\n---\nBe briefer.\n`,
    );
    const edited = await app.runs.startRun({ prompt: "ok", projectPath: app.project });
    await app.runs.waitForRun(edited.id, 10_000);
    assert.notEqual(edited.agentHash, run.agentHash);
  } finally {
    await app.cleanup();
  }
});

test("agentDefinitionHash ignores where the agent was loaded from and covers a link's project agent file", () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-hash-"));
  try {
    mkdirSync(path.join(root, ".claude", "agents"), { recursive: true });
    const file = path.join(root, ".claude", "agents", "worker.md");
    writeFileSync(file, "---\nname: worker\n---\nv1\n");
    const base = {
      id: "w",
      name: "w",
      description: "",
      permissionMode: "dontAsk",
      systemPrompt: "",
      claudeAgent: "worker",
    };
    const a = agentDefinitionHash({ ...base, source: "builtin", sourcePath: "/a/w.md" }, root);
    const b = agentDefinitionHash({ ...base, source: "user", sourcePath: "/b/w.md", model: undefined }, root);
    assert.equal(a, b, "source, sourcePath and undefined fields do not count");
    assert.notEqual(agentDefinitionHash({ ...base, source: "user", sourcePath: "", model: "haiku" }, root), a);
    writeFileSync(file, "---\nname: worker\n---\nv2\n");
    assert.notEqual(agentDefinitionHash({ ...base, source: "builtin", sourcePath: "/a/w.md" }, root), a);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("error result marks the run failed", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "error", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "failed");
    assert.equal(run.exitCode, 1);
    assert.match(run.error, /API Error/);
    assert.equal(run.terminationReason, "api_error");
    // A generic API error matches no failure code.
    assert.equal(run.errorCode, null);
    assert.equal(run.errorFamily, null);
  } finally {
    await app.cleanup();
  }
});

test("a max-turns stop is stored as error_code max_turns_exhausted", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "max-turns", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "failed");
    assert.equal(run.errorCode, "max_turns_exhausted");
    assert.equal(run.errorFamily, "limit");
    assert.equal(run.errorDetail, null);
    const summary = summarizeRun(run);
    assert.equal(summary.errorCode, "max_turns_exhausted");
  } finally {
    await app.cleanup();
  }
});

test("a non-zero exit after a non-error result does not classify the agent's prose", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "prose-exit", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "failed");
    assert.match(run.error, /503 retry test/);
    assert.equal(run.errorCode, null);
    assert.equal(run.errorFamily, null);
  } finally {
    await app.cleanup();
  }
});

test("permission denials flag human intervention", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "denied", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.permissionDenials, 1);
    assert.equal(run.humanIntervention, true);
  } finally {
    await app.cleanup();
  }
});

test("crash without result line fails with exit code", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "crash", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "failed");
    assert.equal(run.exitCode, 3);
    assert.match(run.error, /no result message/);
  } finally {
    await app.cleanup();
  }
});

test("timeout kills a hanging run", async () => {
  const app = makeApp(); // default_timeout_minutes: 0.05 = 3s
  try {
    const started = await app.runs.startRun({ prompt: "hang", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(run.status, "timed_out");
  } finally {
    await app.cleanup();
  }
});

test("cancel_run stops a running process", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "hang", projectPath: app.project });
    await new Promise((r) => setTimeout(r, 300));
    app.runs.cancelRun(started.id);
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "cancelled");
    assert.equal(app.runs.activeCount(), 0);
  } finally {
    await app.cleanup();
  }
});

test("subagent invocations are recorded as run_agents rows with the persona hash", async () => {
  const app = makeApp();
  try {
    mkdirSync(path.join(app.project, ".claude", "agents"), { recursive: true });
    writeFileSync(
      path.join(app.project, ".claude", "agents", "reviewer.md"),
      `---\ndescription: Reviews diffs\ntools: Bash, Read\n---\nReview.\n`,
    );
    const started = await app.runs.startRun({ prompt: "subagent", projectPath: app.project, model: "opus" });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.modelUsed, "mixed", "tokens on two models: neither the main model nor the subagent's haiku");
    assert.equal(run.modelRequested, "opus");
    assert.deepEqual(run.usageByModel, {
      opus: { inputTokens: 22, outputTokens: 13, cacheReadTokens: 1200, cacheCreationTokens: 400 },
      "claude-haiku-5-5": { inputTokens: 7, outputTokens: 60, cacheReadTokens: 500, cacheCreationTokens: 300 },
    });
    assert.deepEqual(
      [run.inputTokens, run.outputTokens, run.cacheReadTokens, run.cacheCreationTokens],
      [29, 73, 1700, 700],
      "totals are the modelUsage sum, subagent included, not the main-session `usage`",
    );
    assert.equal(run.resultText, "Reviewer found two issues.");
    assert.equal(run.toolCalls, 3, "Agent call + two subagent tool calls");

    const subagents = app.runs.agents(run.id);
    assert.equal(subagents.length, 1);
    const [s] = subagents;
    assert.equal(s.runId, run.id);
    assert.equal(s.subagentType, "reviewer");
    assert.equal(s.description, "Review the diff");
    assert.equal(s.prompt, "Review the diff and report problems. Do not edit files.");
    assert.equal(
      s.resultText,
      "Two findings:\n- x is unused\n- y lacks a test.",
      "hand-back frame, indent and footer stripped",
    );
    assert.equal(s.status, "completed");
    assert.equal(s.model, "claude-haiku-5-5");
    assert.equal(s.parentAgentId, null);
    assert.equal(s.parentToolUseId, "toolu_agent_1");
    assert.equal(s.toolCalls, 2);
    assert.deepEqual(s.tools, ["Bash", "Read"]);
    assert.deepEqual(s.usage, { inputTokens: 5, outputTokens: 60, cacheReadTokens: 500, cacheCreationTokens: 300 });
    assert.equal(s.totalTokens, 865, "from task_notification");
    assert.equal(s.durationMs, 4500);
    assert.equal(s.startedAt, "2026-10-12T20:27:46.000Z", "first nested message's timestamp");
    assert.equal(s.endedAt, "2026-10-12T20:27:50.000Z");
    assert.match(s.definitionHash, /^[0-9a-f]{12}$/, "hash of .claude/agents/reviewer.md");

    const events = app.runs.events(run.id);
    assert.deepEqual(
      events.map((e) => [e.type, e.agentId]),
      [
        ["status_change", null],
        ["status_change", null],
        ["init", null],
        ["tool_use", null],
        ["subagent_start", "a6b73b2ad14bf09f8"],
        ["tool_use", "a6b73b2ad14bf09f8"],
        ["tool_use", "a6b73b2ad14bf09f8"],
        ["subagent_end", "a6b73b2ad14bf09f8"],
        ["status_change", null],
      ],
    );
    assert.equal(events[7].payload.status, "completed");
  } finally {
    await app.cleanup();
  }
});

test("local_bash task lines are not subagents; a real subagent in the same stream still is", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "subagent-bash", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.toolCalls, 4, "the Bash call, the Agent call and two subagent tool calls");
    const subagents = app.runs.agents(run.id);
    assert.deepEqual(
      subagents.map((s) => [s.agentId, s.subagentType]),
      [["a6b73b2ad14bf09f8", "reviewer"]],
      "no row for the local_bash task bks4b6ifo",
    );
    const starts = app.runs.events(run.id).filter((e) => e.type === "subagent_start" || e.type === "subagent_end");
    assert.deepEqual(
      starts.map((e) => [e.type, e.agentId]),
      [
        ["subagent_start", "a6b73b2ad14bf09f8"],
        ["subagent_end", "a6b73b2ad14bf09f8"],
      ],
    );
  } finally {
    await app.cleanup();
  }
});

test("subagent rows recorded by an older parser are repaired from the jsonl log by the backfill, never on read", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "subagent", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    // What the 2026-10-14 run looked like to its reader: no type, no brief, raw report, no duration,
    // and left open (the process died before closing it) although the log has its hand-back.
    app.db
      .prepare(
        "UPDATE run_agents SET subagent_type = 'unknown', description = NULL, prompt = NULL, result_text = ?, duration_ms = NULL, total_tokens = NULL, tool_calls = 0, status = 'running', ended_at = NULL WHERE run_id = ?",
      )
      .run(
        "[Subagent hand-back] frame. The report follows:\n  raw report\nagentId: x\n<usage>tool_uses: 2</usage>",
        run.id,
      );
    // A row the log knows nothing about, never closed: interrupted by the backfill.
    const [orig] = app.runs.agents(run.id);
    const { runId: _r, definitionHash: _h, ...ghost } = orig;
    new RunRepository(app.db).upsertAgent(
      run.id,
      { ...ghost, agentId: "ghost", parentToolUseId: null, resultText: null, status: "running", endedAt: null },
      null,
    );

    assert.equal(app.runs.agents(run.id)[0].subagentType, "unknown", "a read does not write");
    assert.deepEqual(await app.runs.repairSubagents(), { runsChecked: 1, rowsRepaired: 2 });
    assert.deepEqual(
      await app.runs.repairSubagents(),
      { runsChecked: 1, rowsRepaired: 0 },
      "re-running settles: nothing left to write",
    );
    const [s, g] = app.runs.agents(run.id);
    assert.equal(s.status, "completed", "closed from the log's hand-back");
    assert.ok(s.endedAt);
    assert.equal(g.status, "interrupted");
    assert.equal(g.endedAt, run.endedAt);
    assert.equal(s.subagentType, "reviewer");
    assert.equal(s.description, "Review the diff");
    assert.equal(s.prompt, "Review the diff and report problems. Do not edit files.");
    assert.equal(
      s.resultText,
      "Two findings:\n- x is unused\n- y lacks a test.",
      "the log's report replaces the raw one",
    );
    assert.equal(s.durationMs, 4500);
    assert.equal(s.totalTokens, 865);
    assert.equal(s.toolCalls, 2);
    // Written back: a plain read of the table now has it too.
    const row = app.db
      .prepare("SELECT subagent_type, prompt, duration_ms FROM run_agents WHERE run_id = ?")
      .get(run.id);
    assert.equal(row.subagent_type, "reviewer");
    assert.equal(row.duration_ms, 4500);
  } finally {
    await app.cleanup();
  }
});

test("the backfill leaves open rows alone when the run's log is gone", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "subagent", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    app.db.prepare("UPDATE run_agents SET status = 'running', ended_at = NULL WHERE run_id = ?").run(run.id);
    rmSync(run.logPath, { force: true });
    assert.deepEqual(await app.runs.repairSubagents(), { runsChecked: 1, rowsRepaired: 0 });
    const [s] = app.runs.agents(run.id);
    assert.equal(s.status, "running", "no log read: nothing says the run left it open");
    assert.equal(s.endedAt, null);
  } finally {
    await app.cleanup();
  }
});

test("a subagent still open when the run is cancelled is recorded as interrupted", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "subagent-hang", projectPath: app.project });
    // Wait for the subagent row (written on subagent_start), then a short settle for the two
    // nested tool calls the fake binary emits right after it before hanging. The run timeout
    // is 3 s, so the wait is bounded well below it; a fixed 500 ms was flaky on slow runners.
    const deadline = Date.now() + 2_000;
    while (app.runs.agents(started.id).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 200));
    app.runs.cancelRun(started.id);
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "cancelled");
    const [s] = app.runs.agents(run.id);
    assert.equal(s.subagentType, "reviewer");
    assert.equal(s.status, "interrupted");
    assert.equal(s.endedAt, run.endedAt);
    assert.equal(s.toolCalls, 2);
    assert.equal(s.definitionHash, null, "no .claude/agents/reviewer.md in this project");
    assert.equal(app.runs.events(run.id).filter((e) => e.type === "subagent_end").length, 1);
  } finally {
    await app.cleanup();
  }
});

test("CLAUDE_BIN is not passed on to the run's child", async () => {
  const app = makeApp();
  process.env.CLAUDE_BIN = path.join(app.root, "no-such-claude"); // missing: resolution falls through to claude.binary
  try {
    const started = await app.runs.startRun({ prompt: "env", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.resultText, "CLAUDE_BIN unset");
  } finally {
    delete process.env.CLAUDE_BIN;
    await app.cleanup();
  }
});

test("a variable outside the env allow-list does not reach the run's child; env_passthrough adds it", async () => {
  const app = makeApp({
    agents: { "gh-user": `---\nenv_passthrough: ["DF_TEST_SECRET"]\n---\nUses gh.\n` },
  });
  process.env.DF_TEST_SECRET = "1";
  try {
    const plain = await app.runs.waitForRun(
      (await app.runs.startRun({ prompt: "env-secret", projectPath: app.project })).id,
      10_000,
    );
    assert.equal(plain.status, "completed");
    assert.equal(plain.resultText, "DF_TEST_SECRET unset; PATH set; HOME set", "PATH and HOME still reach the child");

    const passed = await app.runs.waitForRun(
      (await app.runs.startRun({ prompt: "env-secret", projectPath: app.project, agentId: "gh-user" })).id,
      10_000,
    );
    assert.equal(passed.status, "completed");
    assert.equal(passed.resultText, "DF_TEST_SECRET 1; PATH set; HOME set");
  } finally {
    delete process.env.DF_TEST_SECRET;
    await app.cleanup();
  }
});

test("project validation rejects paths outside allowed roots", async () => {
  const app = makeApp();
  try {
    await assert.rejects(
      () => app.runs.startRun({ prompt: "ok", projectPath: tmpdir() }),
      /outside allowed_project_roots/,
    );
    await assert.rejects(
      () => app.runs.startRun({ prompt: "ok", projectPath: "relative/path" }),
      // Core (MCP, scheduler) has no shell directory: the error says where an absolute path comes from.
      /must be absolute: relative\/path \(only the CLI resolves a relative path.*pwd.*registered project id\)/,
    );
    await assert.rejects(() => app.runs.startRun({ prompt: "ok" }), /project_path or project_id/);
  } finally {
    await app.cleanup();
  }
});

test("orphaned runs are failed on restart", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "hang", projectPath: app.project });
    // Simulate a restart: new RunManager over the same database.
    const repo = new RunRepository(app.db);
    const fresh = new RunManager(
      app.config,
      repo,
      new ClaudeCodeExecutor({ binary: fakeBinary, strictMcpConfig: true, allowBypassPermissions: false }),
    );
    assert.equal(fresh.recoverOrphans(), 1);
    assert.equal(fresh.getRun(started.id).status, "failed");
  } finally {
    await app.cleanup();
  }
});

test("private data/projects.yaml merges over config/projects.yaml", () => {
  const app = makeApp();
  try {
    const dataDir = app.config.dataDir;
    writeFileSync(
      path.join(app.root, "config", "projects.yaml"),
      `projects:\n  shared:\n    path: ${app.project}\n  mine:\n    path: ${app.project}\n    description: versioned\n`,
    );
    writeFileSync(
      path.join(dataDir, "projects.yaml"),
      `projects:\n  mine:\n    path: ${app.project}\n    description: private\n    inherit_mcp: true\n`,
    );
    const fresh = app.runs.reloadConfig();
    assert.deepEqual([...fresh.projects.keys()].sort(), ["mine", "shared"]);
    assert.equal(fresh.projects.get("mine").description, "private", "private entry wins");
    assert.equal(fresh.projects.get("mine").inheritMcp, true);
    assert.equal(fresh.userProjectsFile, path.join(dataDir, "projects.yaml"));
  } finally {
    app.cleanup();
  }
});

test("inherit_mcp drops --strict-mcp-config and add_dirs become --add-dir", async () => {
  const app = makeApp();
  try {
    const strict = await app.runs.startRun({ prompt: "ok", projectPath: app.project });
    assert.ok(strict.command.argv.includes("--strict-mcp-config"), "default runs are strict");
    assert.ok(!strict.command.argv.includes("--add-dir"));
    await app.runs.waitForRun(strict.id, 10_000); // one run per project at a time

    const open = await app.runs.startRun({ prompt: "ok", projectPath: app.project, agentId: "connected" });
    assert.ok(!open.command.argv.includes("--strict-mcp-config"), "inherit_mcp removes the strict flag");
    const i = open.command.argv.indexOf("--add-dir");
    assert.ok(i >= 0 && open.command.argv[i + 1] === `${app.root}/extra`);
    assert.ok(open.command.argv.includes("mcp__claude_ai_Figma"));
    assert.equal(open.permissionMode, "dontAsk");
    await app.runs.waitForRun(open.id, 10_000);
  } finally {
    await app.cleanup();
  }
});

test("denied tool calls are recorded per tool and flag the run for review", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "denied", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(run.permissionDenials, 1);
    assert.deepEqual(run.deniedTools, [{ tool: "Bash", summary: null }]);
    assert.equal(run.humanIntervention, true);
    const summary = app.runs.listRuns({ limit: 1 })[0];
    assert.equal(summary.id, run.id);
    assert.deepEqual(summary.deniedTools, [{ tool: "Bash", summary: null }]);
  } finally {
    await app.cleanup();
  }
});

test("a second run on a busy project or a busy agent is refused, not queued", async () => {
  const app = makeApp();
  try {
    const other = path.join(app.root, "project2");
    mkdirSync(other);
    const first = await app.runs.startRun({ prompt: "hang", projectPath: app.project });
    await assert.rejects(
      () => app.runs.startRun({ prompt: "ok", projectPath: app.project, agentId: "connected" }),
      /project busy: run .* \(agent coder\)/,
    );
    await assert.rejects(
      () => app.runs.startRun({ prompt: "ok", projectPath: realpathSync(other) }),
      /agent busy: agent coder already has 1 of 1 runs/,
    );
    const okRun = await app.runs.startRun({ prompt: "ok", projectPath: realpathSync(other), agentId: "connected" });
    assert.equal(okRun.status, "running", "different project and different agent is fine");
    app.runs.cancelRun(first.id);
    await app.runs.waitForRun(first.id, 10_000);
    await app.runs.waitForRun(okRun.id, 10_000);
  } finally {
    await app.cleanup();
  }
});

const parallelAgents = {
  reviewer: `---\npermission_mode: dontAsk\nmax_concurrent: 3\nisolated: true\n---\nRead only.\n`,
};

test("an agent with max_concurrent: 3 runs three at once; the fourth is refused", async () => {
  const app = makeApp({ extraYaml: "max_concurrent_runs: 10\n", agents: parallelAgents });
  try {
    assert.equal(app.config.agents.get("reviewer").maxConcurrent, 3);
    assert.equal(app.config.agents.get("reviewer").isolated, true);
    assert.equal(app.config.agents.get("coder").maxConcurrent, undefined, "default agents keep the global limit");
    const started = [];
    for (let i = 0; i < 3; i++) {
      started.push(await app.runs.startRun({ prompt: "hang", projectPath: app.project, agentId: "reviewer" }));
    }
    assert.ok(started.every((r) => r.status === "running"));
    await assert.rejects(
      () => app.runs.startRun({ prompt: "ok", projectPath: app.project, agentId: "reviewer" }),
      (err) => {
        assert.match(err.message, /^agent busy: agent reviewer already has 3 of 3 runs/);
        for (const r of started) assert.ok(err.message.includes(r.id), "the message lists the active runs");
        assert.match(err.message, /its max_concurrent is 3/);
        return true;
      },
    );
    for (const r of started) app.runs.cancelRun(r.id);
    for (const r of started) await app.runs.waitForRun(r.id, 10_000);
  } finally {
    await app.cleanup();
  }
});

test("max_concurrent_runs stays the hard cap over an agent's max_concurrent", async () => {
  const app = makeApp({ agents: parallelAgents }); // max_concurrent_runs defaults to 2
  try {
    const a = await app.runs.startRun({ prompt: "hang", projectPath: app.project, agentId: "reviewer" });
    const b = await app.runs.startRun({ prompt: "hang", projectPath: app.project, agentId: "reviewer" });
    await assert.rejects(
      () => app.runs.startRun({ prompt: "ok", projectPath: app.project, agentId: "reviewer" }),
      /max_concurrent_runs \(2\) reached/,
    );
    app.runs.cancelRun(a.id);
    app.runs.cancelRun(b.id);
    await app.runs.waitForRun(a.id, 10_000);
    await app.runs.waitForRun(b.id, 10_000);
  } finally {
    await app.cleanup();
  }
});

test("an isolated agent and a normal agent share a project; two normal agents do not", async () => {
  const app = makeApp({ extraYaml: "max_concurrent_runs: 10\n", agents: parallelAgents });
  try {
    // isolated first, then a normal agent: the isolated run does not occupy the project
    const isolated = await app.runs.startRun({ prompt: "hang", projectPath: app.project, agentId: "reviewer" });
    const normal = await app.runs.startRun({ prompt: "hang", projectPath: app.project, agentId: "coder" });
    assert.equal(normal.status, "running");
    // normal first, then another isolated run: not blocked by the per-project guard
    const isolated2 = await app.runs.startRun({ prompt: "hang", projectPath: app.project, agentId: "reviewer" });
    assert.equal(isolated2.status, "running");
    // a second normal agent in the same project is still refused
    await assert.rejects(
      () => app.runs.startRun({ prompt: "ok", projectPath: app.project, agentId: "connected" }),
      /project busy: run .* \(agent coder\)/,
    );
    for (const r of [isolated, normal, isolated2]) app.runs.cancelRun(r.id);
    for (const r of [isolated, normal, isolated2]) await app.runs.waitForRun(r.id, 10_000);
  } finally {
    await app.cleanup();
  }
});

/** The loader's error for the skipped agent file `id` (#462: a bad agent file is skipped, not fatal). */
async function skippedError(agents, id) {
  const app = makeApp({ agents });
  try {
    assert.equal(app.config.agents.has(id), false, `${id} is not loaded`);
    return app.config.skippedAgents.find((s) => s.id === id)?.error ?? "";
  } finally {
    await app.cleanup();
  }
}

test("max_concurrent must be a whole number >= 1", async () => {
  for (const bad of ["0", "1.5", '"two"']) {
    const error = await skippedError({ broken: `---\nmax_concurrent: ${bad}\n---\nx\n` }, "broken");
    assert.match(error, /invalid agent file .*broken\.md: max_concurrent: /);
    assert.match(error, /max_concurrent must be a whole number >= 1/);
  }
});

test("timeout_minutes is capped at the longest timer Node holds (#502)", async () => {
  assert.equal(MAX_TIMEOUT_MINUTES, 35791);
  assert.ok(MAX_TIMEOUT_MINUTES * 60_000 <= 2 ** 31 - 1, "the cap fits a setTimeout");
  const app = makeApp({
    agents: { edge: `---\ntimeout_minutes: 35791\n---\nx\n`, over: `---\ntimeout_minutes: 35792\n---\nx\n` },
  });
  try {
    assert.equal(app.config.agents.get("edge")?.timeoutMinutes, 35791);
    assert.equal(app.config.agents.has("over"), false);
    const error = app.config.skippedAgents.find((s) => s.id === "over")?.error ?? "";
    assert.match(error, /timeout_minutes must be a number > 0 and <= 35791/);
  } finally {
    await app.cleanup();
  }
  assert.equal(agentSpecSchema.safeParse({ id: "edge", system_prompt: "x", timeout_minutes: 35791 }).success, true);
  const spec = agentSpecSchema.safeParse({ id: "over", system_prompt: "x", timeout_minutes: 40000 });
  assert.equal(spec.success, false);
  assert.match(spec.error.issues[0].message, /<= 35791/);
});

test("claude.default_timeout_minutes above the timer cap is refused (#502)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-test-"));
  try {
    const configDir = path.join(root, "config");
    mkdirSync(path.join(configDir, "agents"), { recursive: true });
    writeFileSync(
      path.join(configDir, "duskfleet.yaml"),
      `data_dir: ../data\nclaude:\n  binary: "${fakeBinary}"\n  default_timeout_minutes: 40000\n`,
    );
    assert.throws(() => loadConfig(configDir), /claude\.default_timeout_minutes must be a number > 0 and <= 35791/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daily caps load from frontmatter and are validated", async () => {
  const app = makeApp({ agents: { capped: `---\nmax_daily_runs: 3\nmax_daily_cost_usd: 1.5\n---\nx\n` } });
  try {
    const a = app.config.agents.get("capped");
    assert.equal(a.maxDailyRuns, 3);
    assert.equal(a.maxDailyCostUsd, 1.5);
  } finally {
    await app.cleanup();
  }
  for (const [key, bad, msg] of [
    ["max_daily_runs", "0", /max_daily_runs must be a whole number >= 1/],
    ["max_daily_runs", "2.5", /max_daily_runs must be a whole number >= 1/],
    ["max_daily_cost_usd", "0", /max_daily_cost_usd must be a number > 0/],
    ["max_daily_cost_usd", '"lots"', /max_daily_cost_usd must be a number > 0/],
  ]) {
    const error = await skippedError({ broken: `---\n${key}: ${bad}\n---\nx\n` }, "broken");
    assert.match(error, new RegExp(`invalid agent file .*broken\\.md: ${key}: `));
    assert.match(error, msg);
  }
});

test("MCP servers mounted and allow-list mismatches are recorded on the run", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "ok", projectPath: app.project, agentId: "connected" });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.deepEqual(run.mcp.mounted, [{ name: "claude.ai Figma", status: "connected" }]);
    assert.deepEqual(run.mcp.used, []);
    assert.deepEqual(
      run.mcp.allowListedMissing,
      ["mcp__plugin_productivity_atlassian"],
      "tool-level entries resolve to their server prefix",
    );
    const notes = app.runs
      .events(run.id)
      .filter((e) => e.type === "note")
      .map((e) => e.payload.message);
    // The plugin-named server is absent from the very first init, so the process was restarted once
    // (for nothing: a name mismatch is the same on every start) before the mismatch was recorded.
    assert.equal(notes.length, 2);
    assert.match(notes[0], /init reported no server for mcp__plugin_productivity_atlassian.*restarted once/);
    assert.match(notes[1], /never mounted.*mcp__plugin_productivity_atlassian.*mounted: mcp__claude_ai_Figma/);
    const summary = summarizeRun(app.runs.listRuns({ limit: 1 })[0]);
    assert.equal(summary.id, run.id);
    assert.equal(summary.needsReview, true);
    assert.deepEqual(summary.mcpAllowListedMissing, ["mcp__plugin_productivity_atlassian"]);
  } finally {
    await app.cleanup();
  }
});

test("an allow-listed server that was simply not called is not 'missing' when init listed no servers", async () => {
  // Claude Code 2.1.306 reports mcp_servers: [] when connectors load as deferred tools, so a call
  // on one server says nothing about another: no note, no needs-review (false positive seen 2026-10-21).
  const app = makeApp();
  try {
    const started = await app.runs.startRun({
      prompt: "deferred-mcp",
      projectPath: app.project,
      agentId: "two-servers",
    });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.deepEqual(run.mcp.mounted, []);
    assert.deepEqual(run.mcp.used, ["mcp__example_tracker"]);
    assert.deepEqual(run.mcp.allowListedMissing, []);
    assert.deepEqual(run.reviewReasons, []);
    const notes = app.runs.events(run.id).filter((e) => e.type === "note");
    assert.equal(notes.length, 0);
    assert.equal(summarizeRun(app.runs.listRuns({ limit: 1 })[0]).needsReview, false);
    // An empty init list is no evidence for the restart either: one process, one init.
    assert.equal(app.runs.events(run.id).filter((e) => e.type === "init").length, 1);
  } finally {
    await app.cleanup();
  }
});

test("a child whose init lacks an allow-listed connector is restarted once, before any model turn", async () => {
  const app = makeApp({
    agents: {
      figma: `---\npermission_mode: dontAsk\ninherit_mcp: true\nallowed_tools: ["mcp__claude_ai_Figma__get_metadata"]\n---\nUse Figma.\n`,
      strict: `---\npermission_mode: dontAsk\nallowed_tools: ["mcp__claude_ai_Figma"]\n---\nNo MCP inherited.\n`,
    },
  });
  const spawns = () => Number(readFileSync(path.join(app.project, "fake-claude-spawns"), "utf8"));
  try {
    // First init: only the project's own server. Second: the connector is there; the run goes on with it.
    const started = await app.runs.startRun({ prompt: "mcp-missing-once", projectPath: app.project, agentId: "figma" });
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "completed");
    assert.equal(spawns(), 2);
    assert.deepEqual(run.mcp.mounted, [{ name: "claude.ai Figma", status: "connected" }]);
    assert.deepEqual(run.mcp.allowListedMissing, []);
    assert.deepEqual(run.reviewReasons, []);
    assert.notEqual(run.claudeSessionId, started.claudeSessionId, "the second process gets a fresh session id");
    const notes = app.runs.events(run.id).filter((e) => e.type === "note");
    assert.equal(notes.length, 1);
    assert.match(notes[0].payload.message, /init reported no server for mcp__claude_ai_Figma \(mounted: duskfleet\)/);
    assert.deepEqual(notes[0].payload.mcpRestart.missing, ["mcp__claude_ai_Figma"]);
    assert.equal(notes[0].payload.mcpRestart.sessionId, run.claudeSessionId);
    assert.equal(app.runs.events(run.id).filter((e) => e.type === "init").length, 2);
    const log = readFileSync(run.logPath, "utf8");
    assert.match(log, /^#restart mcp__claude_ai_Figma /m);
    assert.equal(log.match(/"subtype":"init"/g).length, 2);
    assert.equal(run.costUsd, 0.0123, "only the second process's result counts");
    rmSync(path.join(app.project, "fake-claude-spawns"));

    // Still missing after the restart: the second process is kept and the run is flagged as before.
    const again = await app.runs.startRun({ prompt: "mcp-missing", projectPath: app.project, agentId: "figma" });
    const flagged = await app.runs.waitForRun(again.id, 10_000);
    assert.equal(flagged.status, "completed");
    assert.equal(spawns(), 2, "one restart, never a loop");
    assert.deepEqual(flagged.mcp.allowListedMissing, ["mcp__claude_ai_Figma"]);
    assert.deepEqual(flagged.reviewReasons, ["mcp_missing"]);
    assert.equal(app.runs.events(flagged.id).filter((e) => e.type === "note").length, 2);
    rmSync(path.join(app.project, "fake-claude-spawns"));

    // Without inherit_mcp nothing could mount anyway: no restart.
    const strict = await app.runs.startRun({ prompt: "mcp-missing", projectPath: app.project, agentId: "strict" });
    const plain = await app.runs.waitForRun(strict.id, 10_000);
    assert.equal(plain.status, "completed");
    assert.equal(spawns(), 1);
    assert.deepEqual(plain.mcp.allowListedMissing, ["mcp__claude_ai_Figma"]);
  } finally {
    await app.cleanup();
  }
});

test("a cancel during the restart wins: no second process", async () => {
  const app = makeApp({
    agents: {
      figma: `---\npermission_mode: dontAsk\ninherit_mcp: true\nallowed_tools: ["mcp__claude_ai_Figma"]\n---\nUse Figma.\n`,
    },
  });
  try {
    const started = await app.runs.startRun({ prompt: "mcp-missing-once", projectPath: app.project, agentId: "figma" });
    // Cancel as soon as the first init is in (the restart is decided there): whichever process is
    // alive by then, the first on its way down or the second just started, the cancel is the verdict.
    while (!app.runs.events(started.id).some((e) => e.type === "init")) await new Promise((r) => setTimeout(r, 1));
    app.runs.cancelRun(started.id);
    const run = await app.runs.waitForRun(started.id, 10_000);
    assert.equal(run.status, "cancelled");
    assert.deepEqual(run.reviewReasons, []);
    assert.ok(Number(readFileSync(path.join(app.project, "fake-claude-spawns"), "utf8")) <= 2);
  } finally {
    await app.cleanup();
  }
});

test("the budget is split: main pass gets budget minus reserve, reserve defaults to 10% with a $0.50 floor and a half cap", () => {
  const claude = { defaultMaxBudgetUsd: 5 };
  assert.deepEqual(budgetPlan({}, { claude }), { total: 5, main: 4.5, reserve: 0.5 });
  assert.deepEqual(budgetPlan({ maxBudgetUsd: 20 }, { claude }), { total: 20, main: 18, reserve: 2 });
  assert.deepEqual(
    budgetPlan({ maxBudgetUsd: 0.6 }, { claude }),
    { total: 0.6, main: 0.3, reserve: 0.3 },
    "the floor never takes more than half",
  );
  assert.deepEqual(budgetPlan({ maxBudgetUsd: 5, wrapUpReserveUsd: 1 }, { claude }), { total: 5, main: 4, reserve: 1 });
  assert.deepEqual(
    budgetPlan({ maxBudgetUsd: 2, wrapUpReserveUsd: 0 }, { claude }),
    { total: 2, main: 2, reserve: 0 },
    "0 disables the wrap-up",
  );
  assert.deepEqual(
    budgetPlan({ maxBudgetUsd: 2, wrapUpReserveUsd: 5 }, { claude }),
    { total: 2, main: 1, reserve: 1 },
    "an oversized reserve is capped",
  );
});

test("a budget too small to split never launches the main pass at 0 and never reserves more than half (#659)", () => {
  const claude = { defaultMaxBudgetUsd: 5 };
  for (const [maxBudgetUsd, main, reserve] of [
    [0.001, 0.001, 0],
    [0.004, 0.004, 0],
    [0.01, 0.01, 0],
    [0.012, 0.012, 0],
    [0.02, 0.01, 0.01],
    [0.29, 0.15, 0.14],
  ]) {
    const plan = budgetPlan({ maxBudgetUsd }, { claude });
    assert.deepEqual(plan, { total: maxBudgetUsd, main, reserve }, `max_budget_usd ${maxBudgetUsd}`);
    assert.ok(plan.main > 0, `main > 0 for ${maxBudgetUsd}`);
    assert.ok(plan.reserve <= maxBudgetUsd / 2, `reserve <= half for ${maxBudgetUsd}`);
  }
  assert.deepEqual(
    budgetPlan({ maxBudgetUsd: 0.03, wrapUpReserveUsd: 0.02 }, { claude }),
    { total: 0.03, main: 0.02, reserve: 0.01 },
    "an explicit reserve is capped at half, rounded down",
  );
});

test("a budget-exhausted main pass is followed by a wrap-up pass on the same session, recorded on the same run", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project, model: "haiku" });
    const i = started.command.argv.indexOf("--max-budget-usd");
    assert.equal(started.command.argv[i + 1], "4.5", "the main pass is launched with budget minus reserve");
    assert.ok(started.command.argv.includes("--session-id"));

    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(run.status, "failed", "the task was not finished: the run is still a failure");
    assert.equal(run.terminationReason, "budget_exhausted");
    assert.match(
      run.error,
      /Reached maximum budget \(\$4\.5\)/,
      "the errors[] text replaces the useless 'exit code 1'",
    );
    assert.equal(
      run.resultText,
      "Stopped after step 2 of 4 (budget); progress recorded in STATUS.md.",
      "the wrap-up's final message is the run's result",
    );
    assert.equal(run.costUsd, 4.52, "main cost + wrap-up cost");
    assert.equal(run.numTurns, 4);
    assert.equal(run.toolCalls, 2);
    assert.equal(run.inputTokens, 33);
    assert.equal(run.claudeSessionId, started.claudeSessionId, "resumed, not forked");
    assert.equal(app.runs.activeCount(), 0);

    assert.equal(run.phases.length, 2);
    const [main, wrap] = run.phases;
    assert.equal(main.phase, "main");
    assert.equal(main.outcome, "failed");
    assert.equal(main.terminationReason, "budget_exhausted");
    assert.equal(main.budgetUsd, 4.5);
    assert.equal(main.costUsd, 4.5);
    assert.equal(wrap.phase, "wrap_up");
    assert.equal(wrap.outcome, "completed");
    assert.equal(wrap.budgetUsd, 0.5);
    assert.equal(wrap.costUsd, 0.02);
    assert.equal(wrap.numTurns, 1);
    assert.ok(Date.parse(wrap.startedAt) >= Date.parse(main.endedAt));

    const summary = summarizeRun(run);
    assert.deepEqual(summary.wrapUp, { outcome: "completed", costUsd: 0.02, durationMs: wrap.durationMs });
    assert.equal(summary.terminationReason, "budget_exhausted");

    const events = app.runs.events(run.id);
    assert.deepEqual(
      events.map((e) => e.type),
      ["status_change", "status_change", "init", "tool_use", "phase", "init", "tool_use", "phase", "status_change"],
      "wrap-up pass: phase started, its own init and tool calls, phase ended; then the single final status change",
    );
    const phases = events.filter((e) => e.type === "phase").map((e) => e.payload);
    assert.deepEqual(phases[0], {
      phase: "wrap_up",
      status: "started",
      budgetUsd: 0.5,
      mainCostUsd: 4.5,
      reason: "budget_exhausted",
    });
    assert.equal(phases[1].status, "ended");
    assert.equal(phases[1].outcome, "completed");
    assert.equal(phases[1].costUsd, 0.02);

    // The log holds both passes, with a marker where the resumed one begins.
    const log = readFileSync(run.logPath, "utf8").split("\n");
    const marker = log.findIndex((l) => l.startsWith(`#resume ${run.claudeSessionId} `));
    assert.ok(marker > 0, "resume marker written");
    assert.equal(log.filter((l) => l.includes('"type":"result"')).length, 2);
  } finally {
    await app.cleanup();
  }
});

test("the wrap-up pass runs claude --resume with the reserve budget and the fixed wrap-up prompt", async () => {
  const app = makeApp();
  try {
    const seen = [];
    const original = app.runs["executor"].execute.bind(app.runs["executor"]);
    app.runs["executor"].execute = (req, onEvent) => {
      seen.push(req);
      return original(req, onEvent);
    };
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project });
    await app.runs.waitForRun(started.id, 15_000);
    assert.equal(seen.length, 2);
    const wrap = seen[1];
    assert.equal(wrap.resumeSessionId, started.claudeSessionId);
    assert.equal(wrap.prompt, WRAP_UP_PROMPT);
    assert.equal(wrap.maxBudgetUsd, 0.5);
    assert.equal(wrap.cwd, app.project);
    assert.equal(wrap.permissionMode, seen[0].permissionMode);
    assert.equal(wrap.appendSystemPrompt, seen[0].appendSystemPrompt, "same envelope as the main pass");
    assert.ok(wrap.timeoutMs <= 10 * 60_000);
    assert.ok(
      wrap.timeoutMs < seen[0].timeoutMs,
      "the wrap-up only gets what is left of the run's timeout, never time on top of it",
    );
    const argv = app.runs["executor"].buildArgv(wrap);
    const r = argv.indexOf("--resume");
    assert.equal(argv[r + 1], started.claudeSessionId);
    assert.ok(!argv.includes("--session-id"), "a resumed pass never passes --session-id");
    assert.equal(argv[argv.indexOf("--max-budget-usd") + 1], "0.5");
    assert.ok(!argv.includes(WRAP_UP_PROMPT), "the wrap-up prompt goes on stdin, never argv");
  } finally {
    await app.cleanup();
  }
});

test("a wrap-up pass that exhausts the reserve too ends the run once; no third pass", async () => {
  const app = makeApp();
  process.env.FAKE_CLAUDE_RESUME = "budget";
  try {
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(run.status, "failed");
    assert.equal(run.phases.length, 2);
    assert.equal(run.phases[1].outcome, "failed");
    assert.equal(run.phases[1].terminationReason, "budget_exhausted");
    assert.equal(run.costUsd, 5, "main 4.5 + reserve 0.5: never more than max_budget_usd");
    assert.equal(
      run.resultText,
      "Budget is nearly exhausted; about to record progress.",
      "no result text in a budget stop: last assistant text",
    );
    assert.equal(app.runs.activeCount(), 0);
  } finally {
    delete process.env.FAKE_CLAUDE_RESUME;
    await app.cleanup();
  }
});

test("wrap_up_reserve_usd: 0 disables the wrap-up pass; the whole budget goes to the main pass", async () => {
  const app = makeApp();
  try {
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project, agentId: "no-reserve" });
    assert.equal(started.command.argv[started.command.argv.indexOf("--max-budget-usd") + 1], "2");
    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(run.status, "failed");
    assert.equal(run.terminationReason, "budget_exhausted");
    assert.equal(run.costUsd, 2);
    assert.deepEqual(
      run.phases.map((p) => p.phase),
      ["main"],
    );
    assert.equal(
      app.runs.events(run.id).filter((e) => e.type === "phase").length,
      0,
      "no phase events for single-pass runs",
    );
  } finally {
    await app.cleanup();
  }
});

test("a one-cent budget launches the main pass with the whole cent, not 0, and no wrap-up reserve (#659)", async () => {
  const app = makeApp({ agents: { cent: `---\nmax_budget_usd: 0.01\n---\nOne cent.\n` } });
  try {
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project, agentId: "cent" });
    assert.equal(started.command.argv[started.command.argv.indexOf("--max-budget-usd") + 1], "0.01");
    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(run.maxBudgetUsd, 0.01);
    assert.deepEqual(
      run.phases.map((p) => [p.phase, p.budgetUsd, p.reserveUsd]),
      [["main", 0.01, 0]],
    );
  } finally {
    await app.cleanup();
  }
});

test("cancelling during the wrap-up pass records the run as cancelled", async () => {
  const app = makeApp();
  process.env.FAKE_CLAUDE_RESUME = "hang";
  try {
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project });
    await new Promise((r) => setTimeout(r, 800)); // main pass done, wrap-up hanging
    assert.equal(app.runs.activeCount(), 1, "the run is still active while the wrap-up pass runs");
    app.runs.cancelRun(started.id);
    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(run.status, "cancelled");
    assert.deepEqual(
      run.phases.map((p) => [p.phase, p.outcome]),
      [
        ["main", "failed"],
        ["wrap_up", "cancelled"],
      ],
    );
    // The main pass left budget_exhausted and an exit code behind; a person cancelled, so nothing to review.
    assert.equal(run.terminationReason, "budget_exhausted");
    assert.deepEqual(run.reviewReasons, []);
    assert.equal(summarizeRun(run).needsReview, false);
  } finally {
    delete process.env.FAKE_CLAUDE_RESUME;
    await app.cleanup();
  }
});

test("a cancel that races the budget stop prevents the wrap-up pass", async () => {
  const app = makeApp();
  try {
    let calls = 0;
    const executor = app.runs["executor"];
    const original = executor.execute.bind(executor);
    executor.execute = (req, onEvent) => {
      calls++;
      const h = original(req, onEvent);
      // The child has already exited on its budget when cancel_run arrives: terminate() is a no-op.
      const done = h.done.then((r) => {
        for (const id of app.runs["active"].keys()) app.runs.cancelRun(id);
        return r;
      });
      return { ...h, done };
    };
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(calls, 1, "no claude --resume after a cancel");
    assert.deepEqual(
      run.phases.map((p) => p.phase),
      ["main"],
    );
    assert.equal(run.terminationReason, "budget_exhausted");
    assert.ok(
      app.runs
        .events(run.id)
        .some((e) => e.type === "note" && /wrap-up pass skipped: cancel requested/.test(JSON.stringify(e))),
    );
    assert.equal(app.runs.activeCount(), 0);
  } finally {
    await app.cleanup();
  }
});

test("a wrap-up process that cannot spawn closes the run on the main pass, not as a failed wrap-up", async () => {
  const app = makeApp();
  try {
    const executor = app.runs["executor"];
    const original = executor.execute.bind(executor);
    let calls = 0;
    executor.execute = (req, onEvent) => {
      if (++calls === 2) executor.binary = path.join(app.root, "no-such-claude");
      return original(req, onEvent);
    };
    const started = await app.runs.startRun({ prompt: "budget", projectPath: app.project });
    const run = await app.runs.waitForRun(started.id, 15_000);
    assert.equal(calls, 2);
    assert.equal(run.status, "failed");
    assert.equal(run.terminationReason, "budget_exhausted");
    assert.deepEqual(
      run.phases.map((p) => p.phase),
      ["main"],
      "no wrap_up phase recorded",
    );
    const events = app.runs.events(run.id);
    assert.equal(events.filter((e) => e.type === "phase").length, 0, "no phase started event");
    assert.ok(events.some((e) => e.type === "note" && /wrap-up pass could not start/.test(JSON.stringify(e))));
    assert.equal(app.runs.activeCount(), 0);
  } finally {
    await app.cleanup();
  }
});

test("needs review: every run that ended before the agent chose to stop, from one shared rule", () => {
  const base = {
    status: "completed",
    terminationReason: "completed",
    error: null,
    exitCode: 0,
    humanIntervention: false,
    permissionDenials: 0,
    contextExhausted: false,
    mcp: { allowListedMissing: [] },
  };
  assert.deepEqual(reviewReasons(base), []);
  assert.equal(needsReview(base), false);
  assert.deepEqual(reviewReasons({ ...base, status: "failed", exitCode: 1, terminationReason: "budget_exhausted" }), [
    "budget_exhausted",
    "nonzero_exit",
  ]);
  assert.deepEqual(
    reviewReasons({ ...base, status: "failed", exitCode: null, terminationReason: "error_max_budget_usd" }),
    ["budget_exhausted"],
    "the subtype alone is enough",
  );
  assert.deepEqual(reviewReasons({ ...base, status: "timed_out", terminationReason: null, exitCode: null }), [
    "timed_out",
  ]);
  assert.deepEqual(
    reviewReasons({
      ...base,
      status: "failed",
      terminationReason: null,
      exitCode: null,
      error: "orphaned: Duskfleet restarted while this run was in progress",
    }),
    ["orphaned"],
  );
  assert.deepEqual(
    reviewReasons({
      ...base,
      status: "failed",
      terminationReason: null,
      exitCode: 3,
      error: "no result message received (exit 3)",
    }),
    ["nonzero_exit"],
  );
  assert.deepEqual(
    reviewReasons({
      ...base,
      status: "failed",
      terminationReason: null,
      exitCode: null,
      error: "spawn failed: ENOENT",
    }),
    ["failed"],
    "a failure with no finer reason is still a reason",
  );
  assert.deepEqual(
    reviewReasons({ ...base, status: "completed", exitCode: 2 }),
    ["nonzero_exit"],
    "a completed run with a non-zero exit code is suspicious",
  );
  assert.deepEqual(reviewReasons({ ...base, permissionDenials: 2, humanIntervention: true }), ["permission_denied"]);
  assert.deepEqual(reviewReasons({ ...base, contextExhausted: true }), ["context_exhausted"]);
  assert.deepEqual(reviewReasons({ ...base, mcp: { allowListedMissing: ["mcp__x"] } }), ["mcp_missing"]);
  assert.deepEqual(reviewReasons({ ...base, toolCalls: 0 }), ["empty_run"], "completed with no tool call");
  assert.deepEqual(reviewReasons({ ...base, toolCalls: 1 }), [], "one tool call is work");
  assert.deepEqual(reviewReasons({ ...base, toolCalls: null }), [], "unknown tool calls are not empty");
  assert.deepEqual(
    reviewReasons({ ...base, status: "failed", exitCode: 1, terminationReason: "api_error", toolCalls: 0 }),
    ["nonzero_exit"],
    "only a completed run can be empty",
  );
  assert.deepEqual(
    reviewReasons({ ...base, status: "cancelled", terminationReason: null, exitCode: null, toolCalls: 0 }),
    [],
  );
  assert.deepEqual(
    reviewReasons({ ...base, status: "cancelled", terminationReason: null, exitCode: null }),
    [],
    "a person cancelled it: nothing to review",
  );
  assert.deepEqual(reviewReasons({ ...base, status: "running", terminationReason: null, exitCode: null }), []);
  assert.deepEqual(
    reviewReasons({ ...base, status: "failed", exitCode: 1, terminationReason: "api_error", error: "API Error" }),
    ["nonzero_exit"],
  );
});

test("a completed run with no tool call is stored as needs review (empty_run), a run with one is green", async () => {
  const app = makeApp();
  try {
    const empty = await app.runs.waitForRun(
      (await app.runs.startRun({ prompt: "empty", projectPath: app.project })).id,
      15_000,
    );
    assert.equal(empty.status, "completed");
    assert.equal(empty.toolCalls, 0);
    assert.deepEqual(empty.reviewReasons, ["empty_run"], "stored on the row at the terminal transition");
    assert.equal(summarizeRun(empty).needsReview, true);
    assert.equal(REVIEW_REASON_LABELS.empty_run, "no work done");

    const ok = await app.runs.waitForRun(
      (await app.runs.startRun({ prompt: "ok", projectPath: app.project })).id,
      15_000,
    );
    assert.equal(ok.status, "completed");
    assert.ok(ok.toolCalls > 0);
    assert.deepEqual(ok.reviewReasons, []);
  } finally {
    await app.cleanup();
  }
});

test("needs review is true for budget, timeout, crash and orphan runs, and false for a cancelled one", async () => {
  const app = makeApp();
  try {
    const budget = await app.runs.waitForRun(
      (await app.runs.startRun({ prompt: "budget", projectPath: app.project, agentId: "no-reserve" })).id,
      15_000,
    );
    assert.equal(summarizeRun(budget).needsReview, true);
    assert.deepEqual(summarizeRun(budget).reviewReasons, ["budget_exhausted", "nonzero_exit"]);
    assert.deepEqual(
      budget.reviewReasons,
      ["budget_exhausted", "nonzero_exit"],
      "stored on the row at the terminal transition",
    );
    assert.equal(
      app.db.prepare("SELECT review_reasons_json FROM runs WHERE id = ?").get(budget.id).review_reasons_json,
      '["budget_exhausted","nonzero_exit"]',
    );
    assert.equal(
      app.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE (COALESCE(review_reasons_json, '[]') <> '[]')").get().n,
      1,
      "the aggregate expression reads the same stored value",
    );

    const crash = await app.runs.waitForRun(
      (await app.runs.startRun({ prompt: "crash", projectPath: app.project })).id,
      15_000,
    );
    assert.equal(summarizeRun(crash).needsReview, true);
    assert.deepEqual(summarizeRun(crash).reviewReasons, ["nonzero_exit"]);

    const hung = await app.runs.startRun({ prompt: "hang", projectPath: app.project });
    const timedOut = await app.runs.waitForRun(hung.id, 15_000);
    assert.equal(timedOut.status, "timed_out");
    assert.deepEqual(summarizeRun(timedOut).reviewReasons, ["timed_out"]);

    const cancelledRun = await app.runs.startRun({ prompt: "hang", projectPath: app.project });
    await new Promise((r) => setTimeout(r, 200));
    app.runs.cancelRun(cancelledRun.id);
    const cancelled = await app.runs.waitForRun(cancelledRun.id, 15_000);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(summarizeRun(cancelled).needsReview, false);

    const orphanRun = await app.runs.startRun({ prompt: "hang", projectPath: app.project });
    const fresh = new RunManager(
      app.config,
      new RunRepository(app.db),
      new ClaudeCodeExecutor({ binary: fakeBinary, strictMcpConfig: true, allowBypassPermissions: false }),
    );
    fresh.recoverOrphans();
    const orphan = fresh.getRun(orphanRun.id);
    assert.deepEqual(summarizeRun(orphan).reviewReasons, ["orphaned"]);
    app.runs.cancelRun(orphanRun.id);
    await app.runs.waitForRun(orphanRun.id, 15_000);
  } finally {
    await app.cleanup();
  }
});

test("mergeResults keeps usageByModel summing to the totals across the wrap-up pass", () => {
  const u = (i, o) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: null, cacheCreationTokens: null });
  const pass = (over) => ({
    outcome: "completed",
    model: "claude-haiku-5-5",
    startedAt: "2026-10-20T10:00:00.000Z",
    endedAt: "2026-10-20T10:01:00.000Z",
    resultText: null,
    numTurns: 1,
    toolCalls: 0,
    usage: u(10, 5),
    usageByModel: { "claude-haiku-5-5": u(10, 5) },
    costUsd: 0.01,
    permissionDenials: 0,
    deniedTools: [],
    contextExhausted: false,
    subagents: [],
    ...over,
  });
  const sumOf = (map) =>
    Object.values(map).reduce((s, x) => ({ i: s.i + (x.inputTokens ?? 0), o: s.o + (x.outputTokens ?? 0) }), {
      i: 0,
      o: 0,
    });

  // Wrap-up without modelUsage: its tokens go under its own model.
  const a = mergeResults(pass({}), pass({ usage: u(3, 2), usageByModel: null }));
  assert.deepEqual(sumOf(a.usageByModel), { i: a.usage.inputTokens, o: a.usage.outputTokens });
  assert.equal(a.model, "claude-haiku-5-5");

  // Wrap-up on another model without modelUsage: both models, mixed.
  const b = mergeResults(pass({}), pass({ model: "claude-sonnet-5", usage: u(3, 2), usageByModel: null }));
  assert.deepEqual(Object.keys(b.usageByModel).sort(), ["claude-haiku-5-5", "claude-sonnet-5"]);
  assert.equal(b.model, "mixed");

  // Wrap-up whose tokens cannot be attributed: no partial map.
  const c = mergeResults(pass({}), pass({ model: null, usage: u(3, 2), usageByModel: null }));
  assert.equal(c.usageByModel, null);
  assert.equal(c.usage.inputTokens, 13);

  // Wrap-up that spent nothing measurable leaves the main map as is.
  const d = mergeResults(pass({}), pass({ model: null, usage: u(null, null), usageByModel: null }));
  assert.deepEqual(d.usageByModel, { "claude-haiku-5-5": u(10, 5) });
});

test("mergeResults: a wrap-up cancel drops the failure code, otherwise main's wins over the wrap-up's", () => {
  const quota = { code: "provider_quota", family: "limit", detail: null };
  const overloaded = { code: "transient_upstream", family: "transient", detail: null };
  const pass = (over) => ({
    outcome: "failed",
    model: "claude-haiku-5-5",
    startedAt: "2026-10-20T10:00:00.000Z",
    endedAt: "2026-10-20T10:01:00.000Z",
    resultText: null,
    numTurns: 1,
    toolCalls: 0,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: null, cacheCreationTokens: null },
    usageByModel: null,
    costUsd: 0.01,
    permissionDenials: 0,
    deniedTools: [],
    contextExhausted: false,
    failure: null,
    subagents: [],
    ...over,
  });

  const cancelled = mergeResults(pass({ failure: quota }), pass({ outcome: "cancelled" }));
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(cancelled.failure, null);

  assert.deepEqual(mergeResults(pass({ failure: quota }), pass({ failure: overloaded })).failure, quota);
  assert.deepEqual(mergeResults(pass({}), pass({ failure: overloaded })).failure, overloaded);
});

test("mergeResults: the cost is unknown when either pass's cost is unknown, never a partial sum", () => {
  const pass = (costUsd) => ({
    outcome: "completed",
    model: "claude-haiku-5-5",
    startedAt: "2026-10-20T10:00:00.000Z",
    endedAt: "2026-10-20T10:01:00.000Z",
    resultText: null,
    numTurns: 1,
    toolCalls: 0,
    usage: { inputTokens: 1, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null },
    usageByModel: null,
    costUsd,
    permissionDenials: 0,
    deniedTools: [],
    contextExhausted: false,
    failure: null,
    subagents: [],
  });

  assert.equal(mergeResults(pass(null), pass(0.4)).costUsd, null);
  assert.equal(mergeResults(pass(0.4), pass(null)).costUsd, null);
  assert.equal(mergeResults(pass(null), pass(null)).costUsd, null);
  assert.equal(mergeResults(pass(0.25), pass(0.5)).costUsd, 0.75);
  // Tokens still sum what is known.
  assert.equal(mergeResults(pass(null), pass(0.4)).usage.inputTokens, 2);
});

test("context exhaustion is detected from structured signals, not from prose", () => {
  const base = {
    isError: false,
    subtype: "success",
    terminalReason: "completed",
    stopReason: "end_turn",
    sessionId: null,
    resultText: null,
    numTurns: 1,
    durationMs: 1,
    costUsd: 0,
    usage: {},
    usageByModel: null,
    permissionDenials: 0,
    deniedTools: [],
    modelUsed: null,
    raw: null,
  };
  assert.equal(
    looksLikeContextExhaustion({
      ...base,
      resultText: "The page listing may be an open-page limitation CLAUDE.md describes; context is fine.",
    }),
    false,
  );
  assert.equal(looksLikeContextExhaustion({ ...base, terminalReason: "context_window_exceeded" }), true);
  assert.equal(
    looksLikeContextExhaustion({
      ...base,
      isError: true,
      subtype: "error_during_execution",
      resultText: "API Error: prompt is too long",
    }),
    true,
  );
  assert.equal(
    looksLikeContextExhaustion({ ...base, isError: false, resultText: "prompt is too long, said the user, jokingly" }),
    false,
  );
});
