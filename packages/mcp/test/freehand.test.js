/**
 * The Freehand harness (issue #668), unfenced by owner decision. fake-freehand.js replays the real
 * runs captured in fixtures/freehand/ (0.1.6); the real CLI is never launched. Covers the fields
 * refused by name, the warning / doctor line / run note that say it has no fence, the argv and the
 * per-agent home, the parser, usage of a resumed session, costs (never a reported zero), the
 * statuses that exit 0 without a finished task, and that cancel and timeout leave no command behind.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  builtinHarnesses,
  ClaudeCodeExecutor,
  childEnv,
  createFreehandState,
  FREEHAND_CAPABILITIES,
  FREEHAND_FAILURES,
  FREEHAND_MAX_BODY_CHARS,
  FREEHAND_UNFENCED_GRANT,
  FREEHAND_UNFENCED_NOTE,
  FreehandExecutor,
  freehandHome,
  freehandSessionExists,
  freehandUsage,
  HarnessRegistry,
  harnessGrantWarnings,
  harnessRefusal,
  ingestFreehandLine,
  isFreehandSessionNotFound,
  loadConfig,
  openDatabase,
  parseProcessTable,
  RunManager,
  RunRepository,
  resolveFreehandBinary,
  runFixHint,
  SHIPPED_HARNESSES,
  snapshotTree,
  treeTargets,
  writeFreehandInstructions,
} from "@duskfleet/core";
import { harnessReport } from "../dist/harness-report.js";
import { renderDoctor } from "../dist/render/index.js";
import { testEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeClaude = path.join(here, "fake-claude.js");
const fakeFreehand = path.join(here, "fake-freehand.js");
const fixture = (name) => readFileSync(path.join(here, "fixtures", "freehand", `${name}.jsonl`), "utf8");
const SESSION = "20261221-123602-c1a71c";
const posixOnly = { skip: process.platform === "win32" ? "process groups are POSIX" : false };

function setup(agents = {}, options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-freehand-"));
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
      '  env_passthrough: ["FAKE_FREEHAND_*"]',
      "freehand:",
      `  binary: "${fakeFreehand}"`,
      "",
    ].join("\n"),
  );
  for (const [id, frontmatter] of Object.entries(agents)) {
    writeFileSync(path.join(configDir, "agents", `${id}.md`), `---\n${frontmatter}\n---\nBe brief.\n`);
  }
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const claude = new ClaudeCodeExecutor({ binary: fakeClaude, strictMcpConfig: true, allowBypassPermissions: false });
  const homeRoot = path.join(config.dataDir, "freehand");
  const freehand = new FreehandExecutor({ binary: config.freehand.binary, homeRoot, ...options });
  const harnesses = new HarnessRegistry([claude, freehand]);
  const runs = new RunManager(config, new RunRepository(db), harnesses);
  process.env.FAKE_FREEHAND_RECORD = record;
  const cleanup = () => {
    delete process.env.FAKE_FREEHAND_RECORD;
    runs.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  const recorded = () => JSON.parse(readFileSync(record, "utf8"));
  const run = async (prompt, agentId = "helper") =>
    runs.waitForRun((await runs.startRun({ agentId, projectPath: project, prompt })).id, 15_000);
  return { root, project: realpathSync(project), config, homeRoot, runs, harnesses, recorded, run, cleanup };
}

const HELPER = { helper: "harness: freehand\npermission_mode: acceptEdits" };
const notes = (runs, runId) =>
  runs
    .events(runId)
    .filter((e) => e.type === "note")
    .map((e) => e.payload);
const base = { cwd: "/w", prompt: "p", sessionId: "11111111-2222-4333-8444-555555555555" };

test("every field that would promise a fence, or that Freehand lacks, is refused by name", () => {
  const spec = (extra) => ({ harness: "freehand", permission_mode: "acceptEdits", ...extra });
  assert.equal(harnessRefusal(spec({ effort: "high", on_failure: "resume_once" }), builtinHarnesses), null);
  assert.equal(harnessRefusal(spec({ max_daily_cost_usd: 1 }), builtinHarnesses), null, "it reports dollars");
  for (const [field, value] of [
    ["allowed_tools", ["Read"]],
    ["disallowed_tools", ["Write"]],
    ["max_budget_usd", 1],
    ["resume_budget_usd", 1],
    ["inherit_mcp", true],
    ["claude_agent", "x"],
    ["add_dirs", ["/a"]],
    ["skills", ["x"]],
    ["sandbox", true],
    ["codex_network", true],
  ])
    assert.match(
      harnessRefusal(spec({ [field]: value }), builtinHarnesses) ?? "accepted",
      new RegExp(`${field}.* is not supported by harness freehand`),
      field,
    );
  for (const mode of ["dontAsk", "plan", "default", "bypassPermissions"])
    assert.match(
      harnessRefusal(spec({ permission_mode: mode }), builtinHarnesses),
      new RegExp(`permission_mode ${mode} is not supported by harness freehand \\(accepted: acceptEdits\\)`),
    );
  assert.ok(SHIPPED_HARNESSES.includes("freehand"));
  assert.equal(builtinHarnesses("freehand"), FREEHAND_CAPABILITIES);
});

test("no fence is said out loud: the create / update warning, doctor's line, and never on another harness", async () => {
  assert.deepEqual(harnessGrantWarnings({ harness: "freehand" }), [FREEHAND_UNFENCED_GRANT]);
  assert.match(FREEHAND_UNFENCED_GRANT, /can do anything the user who runs Duskfleet can/);
  for (const harness of [undefined, "codex", "cursor", "copilot"])
    assert.deepEqual(harnessGrantWarnings({ harness }), [], String(harness));

  const t = setup({ ...HELPER, other: "permission_mode: dontAsk" });
  try {
    const report = await harnessReport({ harnesses: t.harnesses, config: t.config }, { version: "2.1.0", error: null });
    assert.deepEqual(report.unfenced, ["helper"]);
    const lines = renderDoctor(
      {
        node: "v24",
        claudeBinary: fakeClaude,
        claudeVersion: "2.1.0",
        path: "/usr/bin",
        pathDefaulted: false,
        error: null,
        configDir: "/c",
        configSource: "repo",
        configLookup: { env: null, repo: "/c", user: "/u" },
        dataDir: "/d",
        dataSource: "config",
        agents: ["helper", "other"],
        scheduler: {
          enabled: true,
          ticking: true,
          holder: null,
          service: { supported: false, detail: "n/a" },
          keepAwake: null,
          advice: null,
          duplicateSchedules: [],
        },
        unpricedRuns: [],
        orphans: { recovered: [], advice: null },
        harnesses: report,
      },
      { color: false, width: 120, now: new Date() },
    );
    const at = lines.findIndex((l) => l.includes("harnesses"));
    assert.match(lines[at], /^✓ harnesses/, "a grant to keep in view, not a problem");
    assert.match(lines.slice(at + 1).join("\n"), /unfenced \(harness freehand\): helper: no allow-list/);
  } finally {
    t.cleanup();
  }
});

test("argv: -p - --json, model, effort, resume first; the prompt and any other mode never", () => {
  const freehand = new FreehandExecutor({ binary: fakeFreehand, homeRoot: "/unused" });
  assert.deepEqual(freehand.buildArgv({ ...base, permissionMode: "acceptEdits" }), ["-p", "-", "--json"]);
  assert.deepEqual(
    freehand.buildArgv({
      ...base,
      permissionMode: "acceptEdits",
      model: "gpt-x",
      effort: "high",
      resumeSessionId: "s1",
    }),
    ["--resume", "s1", "-p", "-", "--json", "--model", "gpt-x", "--effort", "high"],
  );
  assert.throws(() => freehand.buildArgv({ ...base, permissionMode: "dontAsk" }), /permission_mode dontAsk/);
  const long = "x".repeat(FREEHAND_MAX_BODY_CHARS + 1);
  assert.throws(
    () => freehand.prepare({ ...base, permissionMode: "acceptEdits", appendSystemPrompt: long }),
    /system_prompt has 40001 characters/,
    "Freehand would cut it without a word",
  );
});

test("the binary: FREEHAND_BIN, then freehand.binary, then PATH; never handed to a run", () => {
  assert.equal(resolveFreehandBinary("/nope", { FREEHAND_BIN: fakeFreehand }), fakeFreehand);
  assert.equal(resolveFreehandBinary(null, { FREEHAND_BIN: "/nope" }), null);
  assert.equal(resolveFreehandBinary(fakeFreehand, {}), fakeFreehand);
  assert.equal(resolveFreehandBinary("/nope", {}), null);
  assert.ok(!("FREEHAND_BIN" in childEnv(["FREEHAND_*"], { FREEHAND_BIN: "x", PATH: "/bin" })));
});

test("the agent's body is its home's AGENTS.md, replaced and removed with it; the rest of the home is untouched", () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-freehand-home-"));
  try {
    const home = freehandHome(root, "my-agent");
    assert.equal(home, path.join(root, "my-agent"));
    assert.equal(path.dirname(freehandHome(root, "../../x")), root, "an id never leaves the root");
    writeFreehandInstructions(home, "One.\n");
    writeFileSync(path.join(home, "config.json"), "{}");
    writeFreehandInstructions(home, "Two.");
    assert.equal(readFileSync(path.join(home, "AGENTS.md"), "utf8"), "Two.\n");
    writeFreehandInstructions(home, undefined);
    assert.ok(!existsSync(path.join(home, "AGENTS.md")));
    assert.equal(readFileSync(path.join(home, "config.json"), "utf8"), "{}", "the user's settings stay");
    mkdirSync(path.join(home, "sessions", "s1"), { recursive: true });
    assert.equal(freehandSessionExists(home, "s1"), true);
    for (const id of ["s2", "", "..", "../sessions/s1"]) assert.equal(freehandSessionExists(home, id), false, id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const parse = (text) => {
  const state = createFreehandState();
  const events = text.split("\n").flatMap((line) => ingestFreehandLine(state, line));
  return { state, events };
};

test("parser: the captured runs", () => {
  const run = parse(fixture("run"));
  assert.deepEqual(
    run.events.map((e) => e.type),
    ["init", "tool_use", "bash_result"],
  );
  assert.equal(run.events[0].sessionId, SESSION);
  assert.equal(run.events[0].cliVersion, "0.1.6");
  assert.deepEqual(run.events[1].input, { command: "cat <project>/a.txt" });
  assert.equal(run.events[2].toolUseId, run.events[1].id);
  assert.equal(run.events[2].isError, false);
  assert.equal(run.state.toolCalls, 1);
  assert.equal(run.state.result.status, "done");

  const hook = parse(fixture("hook-blocked"));
  const results = hook.events.filter((e) => e.type === "bash_result");
  assert.deepEqual(
    results.map((e) => e.isError),
    [true, false],
    "the hook's refusal, then a command that ran",
  );
  assert.equal(hook.state.result, null, "a cut stream has no result");
});

test("parser: text deltas are joined per model call, a retry drops the half-streamed one, unknown lines are ignored", () => {
  const { state, events } = parse(
    [
      '{"type":"text","delta":"Looking"}',
      '{"type":"text","delta":" now."}',
      '{"type":"tool_start","name":"bash","args":{"command":"false"}}',
      '{"type":"tool_end","name":"bash","result":"\\n[exit 1, 0.1s]"}',
      '{"type":"text","delta":"Do"}',
      '{"type":"retry","reason":"x"}',
      '{"type":"text","delta":"Done."}',
      '{"type":"from_the_future","x":1}',
      '{"type":"result","status":"done","summary":"Done."}',
      "not json",
    ].join("\n"),
  );
  assert.deepEqual(
    events.filter((e) => e.type === "assistant_text").map((e) => e.text),
    ["Looking now.", "Done."],
  );
  assert.equal(events.find((e) => e.type === "bash_result").isError, true);
  assert.equal(state.lastAssistantText, "Done.");
  assert.deepEqual(events.at(-1), { type: "parse_error", line: "not json" });
  assert.equal(isFreehandSessionNotFound(0, "No single session matches 'x' (see `freehand sessions --all`).\n"), true);
  assert.equal(isFreehandSessionNotFound(1, "No single session matches 'x'"), false);
});

test("usage: cached tokens apart, a resume counts only its own part, a cost of zero or a partial one is unknown", () => {
  const first = parse(fixture("run")).state.result.usage;
  const total = parse(fixture("resume")).state.result.usage;
  const fresh = { resumed: false, costKnown: true };
  const resumed = { resumed: true, costKnown: true };
  assert.deepEqual(freehandUsage(first, null, fresh), {
    usage: { inputTokens: 937, outputTokens: 158, cacheReadTokens: 816, cacheCreationTokens: 0 },
    modelCalls: 2,
    costUsd: null,
  });
  assert.deepEqual(freehandUsage(total, first, resumed), {
    usage: { inputTokens: 76, outputTokens: 42, cacheReadTokens: 927, cacheCreationTokens: 0 },
    modelCalls: 1,
    costUsd: null,
  });
  const unknown = freehandUsage({ ...total, cost_usd: 3 }, null, resumed);
  assert.equal(unknown.usage.outputTokens, null, "no counters from before: unknown, never the whole session's");
  assert.equal(unknown.costUsd, null);

  assert.equal(freehandUsage({ cost_usd: 0.25 }, null, fresh).costUsd, 0.25);
  assert.equal(freehandUsage({ cost_usd: 0.3 }, { cost_usd: 0.1 }, resumed).costUsd, 0.2);
  assert.equal(freehandUsage({ cost_usd: 0.25 }, null, { resumed: false, costKnown: false }).costUsd, null);
  assert.equal(freehandUsage(undefined, null, fresh).costUsd, null);
});

test("a run through RunManager: completed, unfenced note, own home, body in AGENTS.md, a zero cost is unpriced", async () => {
  const t = setup(HELPER);
  try {
    const run = await t.run("read a.txt");
    assert.equal(run.status, "completed");
    assert.equal(run.harness, "freehand");
    assert.equal(run.resultText, "alpha");
    assert.equal(run.claudeSessionId, SESSION, "Freehand's session id is the session");
    assert.equal(run.claudeCodeVersion, "0.1.6");
    assert.equal(run.modelUsed, "qwen3.5");
    assert.equal(run.toolCalls, 1);
    assert.equal(run.costUsd, null, "cost_usd 0.0 = a model without a known price");
    assert.equal(run.costStatus, "unpriced");
    assert.ok(notes(t.runs, run.id).some((n) => n.message === FREEHAND_UNFENCED_NOTE));

    const rec = t.recorded();
    assert.equal(rec.prompt, "read a.txt", "the task alone, on stdin");
    assert.equal(rec.agentsMd, "Be brief.\n");
    assert.equal(rec.home, path.join(t.homeRoot, "helper"));
    assert.ok(!rec.home.startsWith(t.project), "never in the project");
    assert.ok(!rec.env.includes("FREEHAND_BIN"));

    const priced = await t.run("cost:0.25");
    assert.equal(priced.costUsd, 0.25);
    assert.equal(priced.costStatus, "reported");
    const partial = await t.run("cost:0.25 partial-cost");
    assert.equal(partial.costUsd, null, "some model call had no price: the total is only a part");
  } finally {
    t.cleanup();
  }
});

test("a status other than done / replied fails the run, whatever the exit code", async () => {
  const t = setup(HELPER);
  try {
    const turns = await t.run("status:stopped_max_turns");
    assert.equal(turns.exitCode, 0);
    assert.equal(turns.status, "failed");
    assert.equal(turns.errorCode, "max_turns_exhausted");
    const full = await t.run("status:context_full");
    assert.equal(full.status, "failed");
    assert.equal(full.contextExhausted, true);
    assert.equal((await t.run("status:stopped_refusal")).errorCode, "refusal");
    assert.equal((await t.run("status:stopped_usage_limit")).errorCode, "provider_quota");

    const down = await t.run("fixture:unreachable");
    assert.equal(down.status, "failed");
    assert.match(down.error, /^freehand ended with status error: No answer from localhost/);
    const cut = await t.run("fixture:hook-blocked");
    assert.match(cut.error, /no result line received \(exit 0/);

    const signedOut = await t.run("signed-out");
    assert.equal(signedOut.errorCode, "auth_required");
    assert.equal(runFixHint(signedOut), FREEHAND_FAILURES.fixes.auth_required);
    assert.match(runFixHint(signedOut), /FREEHAND_HOME=/, "the login goes in the agent's own home");
  } finally {
    t.cleanup();
  }
});

test("a continued run resumes the session and counts only its own tokens; an unknown session starts fresh", async () => {
  const t = setup(HELPER);
  try {
    const first = await t.run("read a.txt");
    const go = async (prompt) => t.runs.waitForRun((await t.runs.continueRun({ runId: first.id, prompt })).id, 15_000);
    const next = await go("and again?");
    assert.equal(next.status, "completed");
    assert.equal(next.continuedFromRunId, first.id);
    assert.equal(next.claudeSessionId, SESSION);
    assert.equal(next.outputTokens, 42, "200 for the session, 158 of them the first run's");
    assert.deepEqual(t.recorded().argv.slice(0, 2), ["--resume", SESSION]);

    rmSync(path.join(t.homeRoot, "helper", "sessions"), { recursive: true, force: true });
    const fresh = await go("read a.txt");
    assert.equal(fresh.status, "completed");
    assert.equal(fresh.continuedFromRunId, null);
    assert.ok(notes(t.runs, fresh.id).some((n) => n.notContinuedFromRunId === first.id));
    assert.ok(!t.recorded().argv.includes("--resume"));
  } finally {
    t.cleanup();
  }
});

test("the process tree: groups led by a descendant are ended whole, one in a foreign group alone", () => {
  const rows = parseProcessTable("  10 1 10\n 11 10 10\n 12 10 12\n 13 12 12\n 14 13 99\n 20 1 20\n 21 20 20\nPID x\n");
  assert.equal(rows.length, 7);
  assert.deepEqual(treeTargets(10, rows), { groups: [10, 12], pids: [14] });
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test(
  "cancel and timeout leave no command behind, one in its own session that ignores SIGTERM included",
  posixOnly,
  async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "duskfleet-freehand-exec-"));
    const homeRoot = path.join(cwd, "homes");
    const pidFile = path.join(cwd, "child.pid");
    const request = { ...base, cwd, prompt: "hang", permissionMode: "acceptEdits", agentId: "a" };
    let pid = 0;
    try {
      const freehand = new FreehandExecutor({ binary: fakeFreehand, homeRoot, killGraceMs: 300 });
      let commandUp;
      const up = new Promise((resolve) => {
        commandUp = resolve;
      });
      const handle = freehand.execute(request, (e) => e.type === "tool_use" && commandUp());
      await up;
      pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(alive(pid), "the command runs");
      assert.ok((await snapshotTree(handle.pid)).groups.includes(pid), "found as a group of the run's tree");
      handle.cancel();
      const cancelled = await handle.done;
      assert.equal(cancelled.outcome, "cancelled");
      assert.equal(cancelled.sessionId, SESSION);
      assert.equal(alive(pid), false, "gone when the run has ended");

      rmSync(pidFile);
      const quiet = new FreehandExecutor({ binary: fakeFreehand, homeRoot, killGraceMs: 300, inactivityMs: 8_000 });
      const stalled = await quiet.execute(request).done;
      pid = Number(readFileSync(pidFile, "utf8"));
      assert.equal(stalled.outcome, "timed_out");
      assert.match(stalled.error, /no output from freehand/);
      assert.equal(alive(pid), false);
    } finally {
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test(
  "a Duskfleet process that closes and exits at once leaves neither Freehand nor its command, mid-cancel included",
  posixOnly,
  async () => {
    // What server-main.ts and `serve` do on shutdown: app.close(), then process.exit in the same tick.
    const code = `
      import { existsSync } from "node:fs";
      import { bootstrap } from ${JSON.stringify(new URL("../dist/bootstrap.js", import.meta.url).href)};
      const [project, cancelFirst] = process.argv.slice(1);
      const app = await bootstrap(import.meta.url);
      const run = await app.runs.startRun({ agentId: "helper", projectPath: project, prompt: "hang" });
      while (!existsSync(project + "/child.pid")) await new Promise((r) => setTimeout(r, 20));
      if (cancelFirst === "yes") app.runs.cancelRun(run.id);
      app.close();
      process.exit(0);
    `;
    for (const cancelFirst of ["no", "yes"]) {
      const t = setup(HELPER);
      const pids = [];
      try {
        const { status, stderr } = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", code, t.project, cancelFirst],
          {
            encoding: "utf8",
            timeout: 60_000,
            env: testEnv({ DUSKFLEET_CONFIG: path.join(t.root, "config") }),
          },
        );
        for (const name of ["freehand.pid", "child.pid"]) {
          const file = path.join(t.project, name);
          if (existsSync(file)) pids.push(Number(readFileSync(file, "utf8")));
        }
        assert.equal(status, 0, stderr);
        assert.equal(pids.length, 2, "both were running");
        // Already sent SIGKILL: only the time the system takes to reap them.
        for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(pids.map(alive), [false, false], `cancel first: ${cancelFirst}`);
      } finally {
        for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
        t.cleanup();
      }
    }
  },
);
