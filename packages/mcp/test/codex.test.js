/**
 * The Codex CLI harness (issue #50). fake-codex.js replays the real runs captured in
 * fixtures/codex/ (codex-cli 0.167.1); the real CLI is never launched. Covers the argv per
 * permission mode, the persona as a TOML string, every field Codex cannot honour refused by name,
 * the environment, the parser on each fixture, and runs through RunManager (completed unpriced,
 * failed, cancelled, ended on inactivity).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "./helpers.js";
import {
  builtinHarnesses,
  ClaudeCodeExecutor,
  CODEX_CAPABILITIES,
  CODEX_FAILURES,
  CodexExecutor,
  childEnv,
  cliVersionFrom,
  createCodexState,
  HarnessRegistry,
  harnessRefusal,
  ingestCodexLine,
  isCodexSessionNotFound,
  loadConfig,
  openDatabase,
  RunManager,
  RunRepository,
  resolveCodexBinary,
  runFixHint,
  startedSessionId,
  tomlString,
} from "@duskfleet/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeClaude = path.join(here, "fake-claude.js");
const fakeCodex = path.join(here, "fake-codex.js");
const fixtures = path.join(here, "fixtures", "codex");

function setup(agents = {}, codexOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-codex-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  const record = path.join(root, "record.json");
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    [
      "data_dir: ../data",
      `allowed_project_roots: ["${root}"]`,
      "claude:",
      `  binary: "${fakeClaude}"`,
      "  default_max_budget_usd: 2",
      '  env_passthrough: ["FAKE_CODEX_*"]',
      "codex:",
      `  binary: "${fakeCodex}"`,
      "",
    ].join("\n"),
  );
  for (const [id, frontmatter] of Object.entries(agents)) {
    writeFileSync(path.join(configDir, "agents", `${id}.md`), `---\n${frontmatter}\n---\nBe "brief".\n`);
  }
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const claude = new ClaudeCodeExecutor({ binary: fakeClaude, strictMcpConfig: true, allowBypassPermissions: false });
  const codex = new CodexExecutor({ binary: config.codex.binary, ...codexOptions });
  const runs = new RunManager(config, new RunRepository(db), new HarnessRegistry([claude, codex]));
  process.env.FAKE_CODEX_RECORD = record;
  const cleanup = () => {
    delete process.env.FAKE_CODEX_RECORD;
    delete process.env.FAKE_CODEX_FORGET;
    runs.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  const recorded = () => JSON.parse(readFileSync(record, "utf8"));
  return { root, project: realpathSync(project), config, runs, codex, recorded, cleanup };
}

const base = { cwd: "/w", prompt: "p", sessionId: "11111111-2222-4333-8444-555555555555" };

test("argv: exec --json, user config and rules ignored, sandbox per mode, network off, prompt on stdin", () => {
  const codex = new CodexExecutor({ binary: fakeCodex });
  const dontAsk = codex.buildArgv({ ...base, permissionMode: "dontAsk" });
  assert.deepEqual(dontAsk, [
    "exec",
    "--json",
    "--ignore-user-config",
    "--ignore-rules",
    "-s",
    "read-only",
    "-c",
    "sandbox_workspace_write.network_access=false",
    "-",
  ]);
  const edits = codex.buildArgv({
    ...base,
    permissionMode: "acceptEdits",
    model: "gpt-5.1-codex-mini",
    effort: "low",
    appendSystemPrompt: 'Say "hi".\nUse C:\\tmp.',
  });
  const pairs = (f) => edits.flatMap((a, i) => (a === f ? [edits[i + 1]] : []));
  assert.deepEqual(pairs("-s"), ["workspace-write"]);
  assert.deepEqual(pairs("-m"), ["gpt-5.1-codex-mini"]);
  assert.deepEqual(pairs("-c"), [
    "sandbox_workspace_write.network_access=false",
    'model_reasoning_effort="low"',
    'developer_instructions="Say \\"hi\\".\\nUse C:\\\\tmp."',
  ]);
  assert.equal(edits.at(-1), "-", "the prompt comes from stdin");
  for (const argv of [dontAsk, edits]) {
    for (const never of [
      "--dangerously-bypass-approvals-and-sandbox",
      "--dangerously-bypass-hook-trust",
      "danger-full-access",
      "--skip-git-repo-check",
      "resume",
    ])
      assert.ok(!argv.includes(never), `${never} is never passed`);
    assert.ok(!argv.includes("p"), "the prompt is not in argv");
    assert.ok(!argv.some((a) => a.includes("\n")), "no raw newline in argv");
  }
  assert.throws(() => codex.buildArgv({ ...base, permissionMode: "plan" }), /permission_mode plan/);
});

test("argv for a resume: exec resume, the sandbox always as -c sandbox_mode, the thread id before -", () => {
  const codex = new CodexExecutor({ binary: fakeCodex });
  const thread = "01a1f616-dda1-7da0-adb2-81638c8f87ec";
  const readOnly = codex.buildArgv({ ...base, permissionMode: "dontAsk", resumeSessionId: thread });
  assert.deepEqual(readOnly, [
    "exec",
    "resume",
    "--json",
    "--ignore-user-config",
    "--ignore-rules",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    "sandbox_workspace_write.network_access=false",
    thread,
    "-",
  ]);
  const edits = codex.buildArgv({
    ...base,
    permissionMode: "acceptEdits",
    resumeSessionId: thread,
    model: "gpt-5.1-codex-mini",
    effort: "low",
    appendSystemPrompt: "Be brief.",
  });
  const pairs = (f) => edits.flatMap((a, i) => (a === f ? [edits[i + 1]] : []));
  assert.deepEqual(pairs("-c"), [
    'sandbox_mode="workspace-write"',
    "sandbox_workspace_write.network_access=false",
    'model_reasoning_effort="low"',
    'developer_instructions="Be brief."',
  ]);
  assert.deepEqual(edits.slice(-2), [thread, "-"]);
  for (const argv of [readOnly, edits]) {
    assert.ok(!argv.includes("-s"), "resume has no -s: the sandbox goes through -c");
    assert.ok(!argv.includes("-m"), "-m was not part of the verified resume command");
    assert.ok(!argv.includes("--dangerously-bypass-approvals-and-sandbox"));
    assert.ok(!argv.includes("danger-full-access"));
  }
  assert.throws(
    () => codex.buildArgv({ ...base, permissionMode: "plan", resumeSessionId: thread }),
    /permission_mode plan/,
    "never the resume form without a sandbox",
  );
});

test("isCodexSessionNotFound: the stderr line, only with nothing on stdout", () => {
  const line = readFileSync(path.join(fixtures, "resume-unknown.stderr"), "utf8");
  assert.equal(isCodexSessionNotFound(0, line), true);
  assert.equal(isCodexSessionNotFound(0, `Reading additional input from stdin...\n${line}`), true);
  assert.equal(isCodexSessionNotFound(1, line), false, "stdout lines mean the session ran");
  assert.equal(isCodexSessionNotFound(0, "Error: exit code 1"), false);
  assert.equal(isCodexSessionNotFound(0, `Warning: ${line}`), false);
});

test("executor: a resume keeps the thread id; an unknown thread is sessionNotFound", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "duskfleet-codex-exec-"));
  try {
    const codex = new CodexExecutor({ binary: fakeCodex });
    const thread = "01a1f617-c6d0-7c60-afd6-20cde1649506"; // the killed fixture's thread
    const resumed = await codex.execute({ ...base, cwd, permissionMode: "dontAsk", resumeSessionId: thread }).done;
    assert.equal(resumed.outcome, "completed");
    assert.equal(resumed.sessionId, thread);
    assert.equal(resumed.sessionNotFound, false);

    const unknown = "00000000-0000-7000-8000-000000000001";
    const gone = await codex.execute({ ...base, cwd, permissionMode: "dontAsk", resumeSessionId: unknown }).done;
    assert.equal(gone.outcome, "failed");
    assert.equal(gone.sessionNotFound, true);
    assert.equal(gone.sessionId, unknown);
    assert.match(gone.error, /no rollout found/);

    const fresh = await codex.execute({ ...base, cwd, permissionMode: "dontAsk", prompt: "fixture:failed-model" }).done;
    assert.equal(fresh.sessionNotFound, false, "a fresh run is never sessionNotFound");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("cliVersionFrom: the version token of the first line, else the line; null when empty", () => {
  assert.equal(cliVersionFrom("codex-cli 0.167.1\n"), "0.167.1");
  assert.equal(cliVersionFrom("2026.11.22-e9042b2\n"), "2026.11.22-e9042b2");
  assert.equal(cliVersionFrom("\n  2.1.321 (Claude Code)\nmore\n"), "2.1.321");
  assert.equal(cliVersionFrom("nightly build\n"), "nightly build");
  assert.equal(cliVersionFrom(" \n"), null);
});

test("tomlString: quotes, backslashes and control characters are escaped", () => {
  assert.equal(tomlString("plain"), '"plain"');
  assert.equal(tomlString('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(tomlString("l1\nl2\r\tx"), '"l1\\nl2\\r\\tx"');
  assert.equal(tomlString("bell\u0007del\u007f"), '"bell\\u0007del\\u007f"');
  assert.equal(tomlString("é ✓"), '"é ✓"', "non-ASCII stays as written");
});

test("every field Codex cannot honour is refused, by name", () => {
  const cases = [
    [{ allowed_tools: ["Bash(ls)"] }, "allowed_tools"],
    [{ disallowed_tools: ["Write"] }, "disallowed_tools"],
    [{ max_budget_usd: 1 }, "max_budget_usd"],
    [{ wrap_up_reserve_usd: 0 }, "wrap_up_reserve_usd"],
    [{ resume_budget_usd: 1 }, "resume_budget_usd"],
    [{ max_daily_cost_usd: 1 }, "max_daily_cost_usd"],
    [{ claude_agent: "x" }, "claude_agent"],
    [{ inherit_mcp: true }, "inherit_mcp"],
    [{ add_dirs: ["/tmp"] }, "add_dirs"],
    [{ skills: ["s"] }, "skills"],
    [{ sandbox: true }, "sandbox"],
    [{ sandbox_allowed_domains: ["x.org"] }, "sandbox_allowed_domains"],
  ];
  for (const [fields, name] of cases) {
    const why = harnessRefusal({ harness: "codex", ...fields }, builtinHarnesses);
    // claude_agent adds the remedy after a colon (#494); every other field is the bare refusal.
    if (name === "claude_agent")
      assert.match(why, /^project_agent \(claude_agent\) is not supported by harness codex: .*kind "own"/);
    else assert.equal(why, `${name} is not supported by harness codex`);
  }
  for (const mode of ["plan", "auto", "default", "bypassPermissions"]) {
    assert.match(harnessRefusal({ harness: "codex", permission_mode: mode }, builtinHarnesses), /^permission_mode /);
  }
  for (const fine of [
    { permission_mode: "dontAsk" },
    { permission_mode: "acceptEdits" },
    { effort: "high" },
    { on_failure: "resume_once" },
    {},
  ]) {
    assert.equal(harnessRefusal({ harness: "codex", ...fine }, builtinHarnesses), null);
  }
  assert.equal(CODEX_CAPABILITIES.reportsCostUsd, false);
  assert.equal(CODEX_CAPABILITIES.resumeSession, true, "resume with -c sandbox_mode (#485)");
  assert.equal(CODEX_CAPABILITIES.projectAgents, false, "nothing in the CLI loads an agent from a project");
  const codex = new CodexExecutor({ binary: fakeCodex });
  assert.throws(() => codex.prepare({ ...base, permissionMode: "dontAsk", allowedTools: ["x"] }), /allowed_tools/);
});

test("binary: CODEX_BIN, then codex.binary, then PATH; a missing path is null; never passed to a run", () => {
  const missing = path.join(here, "no-such-codex");
  assert.equal(process.env.CODEX_BIN, fakeCodex, "helpers.js points every test at the double");
  assert.equal(resolveCodexBinary(missing), fakeCodex, "CODEX_BIN wins over codex.binary");
  assert.equal(resolveCodexBinary(fakeCodex, { PATH: "" }), fakeCodex);
  assert.equal(resolveCodexBinary(missing, { PATH: "" }), null);
  assert.equal(resolveCodexBinary(null, { PATH: here, CODEX_BIN: missing }), null);
  assert.equal(childEnv(["CODEX_*"], { PATH: "/usr/bin", CODEX_BIN: fakeCodex }).CODEX_BIN, undefined);
  assert.equal(childEnv(["CODEX_*"], { PATH: "/usr/bin", CODEX_HOME: "/h" }).CODEX_HOME, "/h");
  assert.equal(childEnv([], { PATH: "/usr/bin", OPENAI_API_KEY: "x" }).OPENAI_API_KEY, undefined);
});

function parse(name) {
  const state = createCodexState();
  const events = readFileSync(path.join(fixtures, `${name}.jsonl`), "utf8")
    .split("\n")
    .flatMap((l) => ingestCodexLine(state, l));
  return { state, events };
}

test("parser: the edit fixture gives the thread id, the command, the final text and the usage", () => {
  const { state, events } = parse("edit");
  const init = events.filter((e) => e.type === "init");
  assert.equal(init.length, 1);
  assert.equal(init[0].sessionId, "01a1f616-dda1-7da0-adb2-81638c8f87ec");
  assert.equal(init[0].model, null, "the stream names no model");
  assert.equal(state.toolCalls, 1, "item.started and item.completed are one call");
  const bash = events.find((e) => e.type === "bash_result");
  assert.match(bash.command, /hello\.txt/);
  assert.equal(bash.output, "hello.\n");
  assert.equal(bash.isError, false);
  assert.equal(state.lastAssistantText, "Created `hello.txt` containing the single line `hello.`");
  assert.equal(state.turnEnd.kind, "completed");
  assert.deepEqual(state.usage, {
    inputTokens: 33451 - 27392,
    outputTokens: 73,
    cacheReadTokens: 27392,
    cacheCreationTokens: 0,
  });
});

test("parser: patch, sandbox-blocked commands, failed model, killed, unknown and broken lines", () => {
  const patch = parse("codex-home-patch");
  assert.equal(patch.state.toolCalls, 3);
  const change = patch.events.find((e) => e.type === "tool_use" && e.name === "file_change");
  assert.deepEqual(change.input, { changes: [{ path: "/work/hello.txt", kind: "update" }] });

  for (const name of ["readonly-write", "network-blocked"]) {
    const { state, events } = parse(name);
    const bash = events.find((e) => e.type === "bash_result");
    assert.equal(bash.isError, true, `${name}: a failed command`);
    assert.equal(state.turnEnd.kind, "completed", `${name}: the run itself completes`);
    assert.ok(!events.some((e) => e.type === "sandbox_violation"), `${name}: the sandbox is never guessed from text`);
  }

  const failed = parse("failed-model");
  assert.equal(failed.state.turnEnd.kind, "failed");
  assert.match(failed.state.turnEnd.error, /'no-such-model' model is not supported/);

  const killed = parse("killed");
  assert.equal(killed.state.turnEnd, null);
  assert.ok(killed.state.threadId);

  const resumed = parse("resume");
  assert.equal(resumed.state.threadId, "01a1f616-dda1-7da0-adb2-81638c8f87ec", "resume keeps the thread id");

  assert.equal(parse("stdin").state.lastAssistantText, "stdin works");

  const state = createCodexState();
  assert.deepEqual(ingestCodexLine(state, '{"type":"some.future_event"}'), []);
  assert.deepEqual(ingestCodexLine(state, '{"type":"item.completed","item":{"id":"r","type":"reasoning"}}'), []);
  assert.deepEqual(ingestCodexLine(state, "not json"), [{ type: "parse_error", line: "not json" }]);
});

test("a run through RunManager: completed, unpriced, persona and prompt delivered, thread id kept", async () => {
  const t = setup({ helper: "harness: codex\npermission_mode: acceptEdits\nmodel: gpt-5.1-codex-mini" });
  try {
    const started = await t.runs.startRun({ agentId: "helper", projectPath: t.project, prompt: "fixture:edit" });
    assert.equal(started.harness, "codex");
    assert.equal(
      startedSessionId(started, builtinHarnesses),
      null,
      "the placeholder is never shown as the session (#554)",
    );
    const run = await t.runs.waitForRun(started.id, 15_000);
    assert.equal(
      startedSessionId({ ...run, continuedFromRunId: "earlier" }, builtinHarnesses),
      run.claudeSessionId,
      "a continued session passes a known id: shown",
    );
    for (const harness of ["claude", "copilot"])
      assert.equal(startedSessionId({ ...started, harness }, builtinHarnesses), started.claudeSessionId, harness);
    assert.equal(startedSessionId({ ...started, harness: "cursor" }, builtinHarnesses), null, "cursor");
    assert.equal(run.status, "completed");
    assert.equal(run.costUsd, null);
    assert.equal(run.costStatus, "unpriced");
    assert.equal(run.toolCalls, 1);
    assert.equal(run.claudeSessionId, "01a1f616-dda1-7da0-adb2-81638c8f87ec", "Codex's thread id is the session");
    assert.equal(run.inputTokens, 33451 - 27392);
    assert.deepEqual(run.reviewReasons, []);
    assert.equal(run.modelUsed, "gpt-5.1-codex-mini", "the stream names no model: the one asked for");
    assert.equal(run.claudeCodeVersion, "0.167.1", "the stream has no version: the CLI's --version");
    const init = t.runs.events(started.id).find((e) => e.type === "init");
    assert.equal(init?.payload.model, "gpt-5.1-codex-mini", "the init event carries the model asked for");

    const rec = t.recorded();
    assert.equal(rec.prompt, "fixture:edit", "the prompt went on stdin");
    assert.ok(!rec.argv.includes("fixture:edit"));
    assert.ok(rec.argv.includes('developer_instructions="Be \\"brief\\"."'), "the agent body is the persona");
    assert.ok(rec.argv.includes("workspace-write"));
    assert.ok(!rec.env.includes("CODEX_BIN"));
  } finally {
    t.cleanup();
  }
});

test("an unknown model fails with Codex's message; a dontAsk agent runs read-only", async () => {
  const t = setup({ helper: "harness: codex\npermission_mode: dontAsk" });
  try {
    const bad = await t.runs.startRun({ agentId: "helper", projectPath: t.project, prompt: "fixture:failed-model" });
    const failed = await t.runs.waitForRun(bad.id, 15_000);
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /'no-such-model' model is not supported/);
    // #550: classified with Codex's wording, and the fix names Codex, not Claude Code.
    assert.equal(failed.errorCode, "model_not_found");
    assert.equal(runFixHint(failed), CODEX_FAILURES.fixes.model_not_found);
    assert.doesNotMatch(runFixHint(failed), /Claude/);
    const argv = t.recorded().argv;
    assert.equal(argv[argv.indexOf("-s") + 1], "read-only");
  } finally {
    t.cleanup();
  }
});

test("cancel ends the run cancelled; silence past the inactivity limit ends it timed_out", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "duskfleet-codex-exec-"));
  try {
    const codex = new CodexExecutor({ binary: fakeCodex });
    let handle = null;
    let cancelled = false;
    handle = codex.execute({ ...base, cwd, prompt: "fixture:killed", permissionMode: "dontAsk" }, () => {
      if (cancelled || !handle) return;
      cancelled = true;
      handle.cancel();
    });
    const killed = await handle.done;
    assert.equal(killed.outcome, "cancelled");
    assert.equal(killed.terminationReason, "cancelled");
    assert.equal(killed.sessionId, "01a1f617-c6d0-7c60-afd6-20cde1649506");

    // Long enough for the double to start under a loaded test run, short enough for the suite.
    const quiet = new CodexExecutor({ binary: fakeCodex, inactivityMs: 3_000 });
    const stalled = await quiet.execute({ ...base, cwd, prompt: "fixture:killed", permissionMode: "dontAsk" }).done;
    assert.equal(stalled.outcome, "timed_out");
    assert.match(stalled.error, /no output from codex/);

    const done = await quiet.execute({ ...base, cwd, prompt: "fixture:stdin", permissionMode: "dontAsk" }).done;
    assert.equal(done.outcome, "completed", "a finished turn disarms the inactivity timer");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const notes = (runs, runId) =>
  runs
    .events(runId)
    .filter((e) => e.type === "note")
    .map((e) => e.payload);

test("on_failure: resume_once resumes a timed-out run once, same thread, under the agent's sandbox", async () => {
  const t = setup(
    { reader: "harness: codex\npermission_mode: dontAsk\non_failure: resume_once" },
    { inactivityMs: 3_000 },
  );
  try {
    const started = await t.runs.startRun({ agentId: "reader", projectPath: t.project, prompt: "fixture:killed" });
    const timedOut = await t.runs.waitForRun(started.id, 15_000);
    assert.equal(timedOut.status, "timed_out");
    assert.equal(timedOut.claudeSessionId, "01a1f617-c6d0-7c60-afd6-20cde1649506");

    const retry = await t.runs.resumeRun({ runId: timedOut.id });
    const resumed = await t.runs.waitForRun(retry.id, 15_000);
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.resumedFromRunId, timedOut.id);
    assert.equal(resumed.claudeSessionId, timedOut.claudeSessionId, "the resumed run keeps the thread id");
    const argv = t.recorded().argv;
    assert.deepEqual(argv.slice(0, 2), ["exec", "resume"]);
    assert.ok(argv.includes('sandbox_mode="read-only"'), "a read-only agent's resume stays read-only");
    assert.deepEqual(argv.slice(-2), [timedOut.claudeSessionId, "-"]);
    await assert.rejects(t.runs.resumeRun({ runId: timedOut.id }), /already resumed once/);
  } finally {
    t.cleanup();
  }
});

test("a continued Codex run resumes its thread; an unknown thread starts fresh with a note", async () => {
  const t = setup({ helper: "harness: codex\npermission_mode: acceptEdits" });
  try {
    const first = await t.runs.waitForRun(
      (await t.runs.startRun({ agentId: "helper", projectPath: t.project, prompt: "fixture:edit" })).id,
      15_000,
    );
    assert.equal(first.status, "completed");

    const next = await t.runs.waitForRun(
      (await t.runs.continueRun({ runId: first.id, prompt: "what did you do earlier?" })).id,
      15_000,
    );
    assert.equal(next.status, "completed");
    assert.equal(next.continuedFromRunId, first.id);
    assert.equal(next.claudeSessionId, first.claudeSessionId);
    const argv = t.recorded().argv;
    assert.deepEqual(argv.slice(0, 2), ["exec", "resume"]);
    assert.ok(argv.includes('sandbox_mode="workspace-write"'));

    process.env.FAKE_CODEX_FORGET = "1";
    const fresh = await t.runs.waitForRun(
      (await t.runs.continueRun({ runId: first.id, prompt: "fixture:stdin" })).id,
      15_000,
    );
    assert.equal(fresh.status, "completed");
    assert.equal(fresh.continuedFromRunId, null, "not a continuation once the thread was unknown");
    assert.ok(notes(t.runs, fresh.id).some((n) => n.notContinuedFromRunId === first.id));
    const freshArgv = t.recorded().argv;
    assert.ok(!freshArgv.includes("resume"), "the fallback is a fresh exec");
    assert.equal(freshArgv[freshArgv.indexOf("-s") + 1], "workspace-write");
  } finally {
    t.cleanup();
  }
});
