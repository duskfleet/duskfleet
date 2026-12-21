/**
 * CLI: `run --project` accepts a registered project id as well as an absolute path.
 * The id-vs-path decision is core's (RunManager.resolveProject), so MCP's project_path behaves the same.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, openDatabase, RunRepository, ScheduleRepository } from "@duskfleet/core";
import { serviceUnitPath } from "../dist/service.js";
import { testEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");
const cliEntry = path.join(here, "..", "dist", "cli.js");
/** Start of an ANSI escape sequence (colour). */
const ESC = "\u001b[";

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-cli-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  // JSON strings are valid YAML: paths with quotes, `: `, `#` or backslashes stay intact.
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\ndefault_agent: coder\nclaude:\n  binary: ${JSON.stringify(fakeBinary)}\n  default_timeout_minutes: 0.05\n  env_passthrough: ["FAKE_CLAUDE_*"]\n`,
  );
  writeFileSync(
    path.join(configDir, "projects.yaml"),
    `projects:\n  demo:\n    path: ${JSON.stringify(realpathSync(project))}\n`,
  ); // resolved: core matches path-launched runs to projects by exact path
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\npermission_mode: acceptEdits\n---\nBe brief.\n`);
  return { root, configDir, project: realpathSync(project) };
}

function cli(configDir, args, extraEnv = {}, cwd = undefined) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn", ...extraEnv }),
    encoding: "utf8",
    cwd,
  });
}

test("cli run --project accepts a registered id or a path; unknown ids and both flags fail clearly", () => {
  const { root, configDir, project } = makeRoot();
  try {
    const byId = cli(configDir, ["run", "--project", "demo", "--json", "--", "hello"]);
    assert.equal(byId.status, 0, byId.stderr);
    const run = JSON.parse(byId.stdout);
    assert.equal(run.projectId, "demo");
    assert.equal(run.projectPath, project);

    const byPath = cli(configDir, ["run", "--project", project, "--json", "--", "hello"]);
    assert.equal(byPath.status, 0, byPath.stderr);
    assert.equal(JSON.parse(byPath.stdout).projectId, "demo", "a registered path still resolves to its id");

    const unknown = cli(configDir, ["run", "--project", "nope", "--", "hello"]);
    assert.notEqual(unknown.status, 0);
    assert.match(
      unknown.stderr,
      /unknown project "nope"\. Known projects: demo/,
      "a value that is not path-like is an id",
    );

    const both = cli(configDir, ["run", "--project", "demo", "--project-id", "demo", "--", "hello"]);
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /mutually exclusive/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli run --no-wait is a usage error naming schedules run-now, and starts no run (#541)", () => {
  const { root, configDir, project } = makeRoot();
  try {
    for (const flag of ["--no-wait", "--no-wait=true"]) {
      const res = cli(configDir, ["run", flag, "--project", project, "--", "hello"]);
      assert.equal(res.status, 2, res.stderr);
      assert.match(res.stderr, /--no-wait was removed/);
      assert.match(res.stderr, /schedules run-now <id or name>/);
      assert.doesNotMatch(res.stderr, / started \(session /, "no run is started");
    }
    assert.equal(existsSync(path.join(root, "data", "logs")), false, "no run log was written");

    // After `--` it is prompt text, not the removed flag.
    const inPrompt = cli(configDir, ["run", "--project", project, "--json", "--", "explain", "--no-wait"]);
    assert.equal(inPrompt.status, 0, inPrompt.stderr);
    assert.equal(JSON.parse(inPrompt.stdout).status, "completed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli run --project resolves a relative path from the shell directory and records the absolute path (#353)", () => {
  const { root, configDir } = makeRoot();
  try {
    const scratch = path.join(root, "scratch");
    mkdirSync(scratch);
    const real = realpathSync(scratch);

    const dot = cli(configDir, ["run", "--project", ".", "--json", "--", "hello"], {}, scratch);
    assert.equal(dot.status, 0, dot.stderr);
    const run = JSON.parse(dot.stdout);
    assert.equal(run.projectPath, real, "`.` is the shell directory, stored absolute");
    assert.equal(run.projectId, null);

    const dotSlash = cli(configDir, ["run", "--project", "./scratch", "--json", "--", "hello"], {}, root);
    assert.equal(dotSlash.status, 0, dotSlash.stderr);
    assert.equal(JSON.parse(dotSlash.stdout).projectPath, real);

    const bare = cli(configDir, ["run", "--project", "scratch", "--json", "--", "hello"], {}, root);
    assert.equal(bare.status, 0, bare.stderr);
    assert.equal(JSON.parse(bare.stdout).projectPath, real, "a bare name that is a directory here is a path");

    const registered = cli(configDir, ["run", "--project", "../project", "--json", "--", "hello"], {}, scratch);
    assert.equal(registered.status, 0, registered.stderr);
    assert.equal(
      JSON.parse(registered.stdout).projectId,
      "demo",
      "a relative path to a registered project gets its id",
    );

    const missing = cli(configDir, ["run", "--project", "./nowhere", "--", "hello"], {}, root);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /not an existing directory: .*nowhere/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli run: human result on stdout by default; --json the trimmed record with cause and fix on stderr, --full the whole one", () => {
  const { root, configDir, project } = makeRoot();
  try {
    // Human: header, cause / fix / more, log path, all on stdout; no JSON, no escape codes in a pipe.
    const human = cli(configDir, ["run", "--project", project, "--", "auth"]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /^run \S+ ✗ failed · /, human.stdout);
    assert.match(human.stdout, /^cause: Claude is not logged in: .*Please run \/login/m);
    assert.match(human.stdout, /^fix: Claude Code is not authenticated/m);
    assert.match(human.stdout, /^more: duskfleet run-info \S+$/m);
    assert.match(human.stdout, /^log: .+\.jsonl$/m);
    assert.ok(!human.stdout.includes(ESC), "no escape codes in a pipe");
    assert.throws(() => JSON.parse(human.stdout));
    assert.match(human.stderr, /^run \S+ started/m, "the started and log lines stay on stderr");
    assert.match(
      human.stderr,
      /^run \S+ started \(session [0-9a-f-]{36}\)$/m,
      "Claude Code takes our session id: shown",
    );
    assert.doesNotMatch(human.stderr, /^cause:/m, "the block is not printed twice");

    // Logged out: fake-claude's "auth" prompt fails with "Invalid API key · Please run /login".
    const auth = cli(configDir, ["run", "--project", project, "--json", "--", "auth"]);
    assert.equal(auth.status, 1);
    const lines = auth.stderr.split("\n");
    const top = lines.slice(0, 5).join("\n");
    assert.match(top, /^run \S+ failed/m, auth.stderr);
    assert.match(top, /^cause: Claude is not logged in: .*Please run \/login/m);
    assert.match(top, /^fix: Claude Code is not authenticated: run "claude" in a terminal and log in/m);
    assert.match(auth.stderr, /^more: duskfleet run-info \S+/m);
    const trimmed = JSON.parse(auth.stdout);
    assert.equal(trimmed.errorCode, "auth_required", "scripts still get the record");
    assert.equal(trimmed.status, "failed");
    assert.equal("argv" in trimmed.command, false, "no spawned command line (system prompt) on stdout");
    assert.equal("rawResultJson" in trimmed, false);
    assert.equal(trimmed.command.cwd, project);

    for (const flags of [["--json", "--full"], ["--full"]]) {
      const full = JSON.parse(cli(configDir, ["run", "--project", project, ...flags, "--", "auth"]).stdout);
      assert.ok(Array.isArray(full.command.argv) && full.command.argv.includes("--append-system-prompt"));
      assert.equal(typeof full.rawResultJson, "string", `${flags.join(" ")} prints the full record`);
    }

    // A review reason without an error code gets the reason's fix.
    const budget = cli(configDir, ["run", "--project", project, "--json", "--", "budget"]);
    assert.equal(budget.status, 1);
    assert.match(budget.stderr, /\(budget exhausted/);
    assert.match(budget.stderr, /^fix: raise the agent's max_budget_usd/m);

    // A clean run, human: the header and the log path only.
    const okHuman = cli(configDir, ["run", "--project", project, "--", "ok"]);
    assert.equal(okHuman.status, 0, okHuman.stderr);
    assert.match(okHuman.stdout, /^run \S+ (✓ completed|! needs review)/);
    assert.doesNotMatch(okHuman.stdout, /^(cause|fix|more):/m);

    // A clean run, --json: no block, same trimmed shape.
    const ok = cli(configDir, ["run", "--project", project, "--json", "--", "ok"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stderr, /^(cause|fix|more):/m);
    const okRun = JSON.parse(ok.stdout);
    assert.equal(okRun.status, "completed");
    assert.equal("argv" in okRun.command, false);
    assert.equal("rawResultJson" in okRun, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli runs and run-info: a human view by default, plain in a pipe and under NO_COLOR, --json the JSON as before", () => {
  const { root, configDir, project } = makeRoot();
  /** The CLI with FORCE_COLOR / NO_COLOR exactly as given (an inherited FORCE_COLOR would colour a pipe). */
  const plainCli = (args, colorEnv = {}) => {
    const env = testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" });
    delete env.FORCE_COLOR;
    delete env.NO_COLOR;
    return spawnSync(process.execPath, [cliEntry, ...args], { env: { ...env, ...colorEnv }, encoding: "utf8" });
  };
  try {
    const empty = plainCli(["runs"]);
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.stdout, /^no runs yet/);

    const ran = cli(configDir, ["run", "--project", project, "--json", "--", "ok"]);
    assert.equal(ran.status, 0, ran.stderr);
    const id = JSON.parse(ran.stdout).id;

    const human = plainCli(["runs"]);
    assert.equal(human.status, 0, human.stderr);
    assert.throws(() => JSON.parse(human.stdout), "the default is not JSON");
    assert.match(human.stdout, /^ID +STATUS +AGENT +PROJECT +MODEL +AGE +DURATION +COST +TOOLS$/m);
    assert.match(human.stdout, /✓ completed|! needs review/);
    assert.match(human.stdout, new RegExp(`^${id.slice(0, 8)} `, "m"), "the short id");
    const tail = human.stdout.trimEnd().split("\n").slice(-3);
    assert.match(tail[0], /^total \$\d+\.\d\d/, "the cost total in the footer");
    assert.equal(tail[1], "1 run · newest first");
    assert.match(tail[2], /^json: add --json/, "the json line last");
    assert.ok(!human.stdout.includes(ESC), "a pipe gets no escape codes");
    assert.equal(human.stderr, "", "the total is not repeated on stderr");

    const json = plainCli(["runs", "--json"]);
    const listed = JSON.parse(json.stdout);
    assert.deepEqual(
      listed.map((r) => r.id),
      [id],
    );
    assert.match(json.stderr, /over 1 run/, "with --json the total stays on stderr");

    assert.ok(!plainCli(["runs"], { NO_COLOR: "1" }).stdout.includes(ESC), "NO_COLOR: no escape codes");
    assert.ok(plainCli(["runs"], { FORCE_COLOR: "1" }).stdout.includes(ESC), "FORCE_COLOR colours a pipe");

    const narrow = plainCli(["runs"], { COLUMNS: "80" });
    assert.match(
      narrow.stdout,
      /^ID +STATUS +AGENT +MODEL +AGE +DURATION +COST$/m,
      "80 columns: TOOLS and PROJECT dropped",
    );
    for (const line of narrow.stdout.trimEnd().split("\n").slice(0, 2)) {
      assert.ok(line.length <= 80, `fits COLUMNS=80: ${JSON.stringify(line)}`);
    }

    const info = plainCli(["run-info", id]);
    assert.equal(info.status, 0, info.stderr);
    assert.match(info.stdout, new RegExp(`^run ${id} {2}(✓ completed|! needs review)\n`));
    assert.match(info.stdout, /^Run ─+$/m);
    assert.match(info.stdout, /^ {2}agent +\S+ \((own|link), (builtin|user)\)$/m, "the agent's kind and source");
    assert.match(info.stdout, /^Usage ─+$/m);
    assert.match(info.stdout.trimEnd().split("\n").at(-1), /^json: add --json · log: /);
    assert.equal(JSON.parse(plainCli(["run-info", id, "--json"]).stdout).id, id);
    assert.match(plainCli(["run-info", id, "--events"]).stdout, /^Events ─+$/m);
    // The short id lists show names the run too.
    const short = plainCli(["run-info", id.slice(0, 8)]);
    assert.equal(short.status, 0, short.stderr);
    assert.match(short.stdout, new RegExp(`^run ${id} `));
    assert.equal(plainCli(["run-info", "zzzzzzzz"]).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor lists the stuck pending and running rows of a dead owner its startup sweep failed", () => {
  const { root, configDir, project } = makeRoot();
  try {
    const first = cli(configDir, ["run", "--project", project, "--json", "--", "hello"]);
    assert.equal(first.status, 0, first.stderr);
    const second = cli(configDir, ["run", "--project", project, "--json", "--", "hello"]);
    assert.equal(second.status, 0, second.stderr);
    const pendingId = JSON.parse(first.stdout).id;
    const runningId = JSON.parse(second.stdout).id;
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const owner = `mcp@${hostname()}:${dead}`;
    const db = openDatabase(loadConfig(configDir).dataDir);
    const stuck = db.prepare(
      "UPDATE runs SET status = ?, started_at = NULL, ended_at = NULL, error = NULL, owner = ? WHERE id = ?",
    );
    stuck.run("pending", owner, pendingId);
    stuck.run("running", owner, runningId);
    db.close();

    const doctor = cli(configDir, ["doctor", "--json"]);
    assert.equal(doctor.status, 0, doctor.stderr);
    const { orphans } = JSON.parse(doctor.stdout);
    assert.deepEqual(
      orphans.recovered.map((r) => [r.id, r.was, r.owner]).sort(),
      [
        [pendingId, "pending", owner],
        [runningId, "running", owner],
      ].sort(),
    );
    assert.match(orphans.advice, /marked 2 run\(s\) failed/);

    const again = JSON.parse(cli(configDir, ["doctor", "--json"]).stdout);
    assert.deepEqual(again.orphans, { recovered: [], advice: null }, "already failed by the first doctor");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor warns about a link whose allowed_tools name a tool the project agent does not declare (#458)", () => {
  const { root, configDir, project } = makeRoot();
  try {
    const projectAgents = path.join(project, ".claude", "agents");
    mkdirSync(projectAgents, { recursive: true });
    writeFileSync(path.join(projectAgents, "designer.md"), "---\nname: designer\ntools: Read, Grep\n---\nDesign.\n");
    writeFileSync(path.join(projectAgents, "free.md"), "---\nname: free\n---\nNo tools line.\n");
    const link = (id, claudeAgent, tools) =>
      writeFileSync(
        path.join(configDir, "agents", `${id}.md`),
        `---\nclaude_agent: ${claudeAgent}\nproject: demo\nallowed_tools: ${JSON.stringify(tools)}\n---\n`,
      );
    link("figma-link", "designer", ["Read", "mcp__claude_ai_Figma"]);
    link("covered-link", "designer", ["Read(src/**)", "Grep"]);
    link("free-link", "free", ["Bash(npm test:*)", "mcp__claude_ai_Figma"]);

    const doctor = cli(configDir, ["doctor", "--json"]);
    assert.equal(doctor.status, 0, doctor.stderr);
    const { linkTools } = JSON.parse(doctor.stdout);
    assert.deepEqual(linkTools.checked.sort(), ["covered-link", "figma-link", "free-link"]);
    assert.deepEqual(
      linkTools.gaps.map((g) => [g.agentId, g.missing, g.skipped]),
      [["figma-link", ["mcp__claude_ai_Figma"], null]],
      "a covered link and one whose project agent has no tools: get no warning",
    );
    assert.equal(linkTools.gaps[0].projectAgentFile, path.join(projectAgents, "designer.md"));

    const human = cli(configDir, ["doctor"]);
    assert.match(human.stdout, /! link tools {6}3 link agent\(s\), 1 with allowed_tools/);
    assert.match(
      human.stdout,
      /agent figma-link: allowed_tools mcp__claude_ai_Figma not in the tools: of .*designer\.md/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a schema error in data/projects.yaml: doctor, doctor --json and agents name the file and key (#527)", () => {
  const { root, configDir } = makeRoot();
  try {
    mkdirSync(path.join(root, "data"), { recursive: true });
    const file = path.join(root, "data", "projects.yaml");
    writeFileSync(file, "projects:\n  demo:\n    path: 42\n");
    for (const args of [["doctor"], ["doctor", "--json"], ["agents"]]) {
      const r = cli(configDir, args);
      assert.equal(r.status, 1, args.join(" "));
      assert.equal(r.stdout, "", args.join(" "));
      assert.ok(r.stderr.startsWith(`error: invalid config file ${file}: projects.demo.path: `), r.stderr);
      assert.equal(r.stderr.trimEnd().split("\n").length, 1, `one line: ${r.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an agent file that does not load: agents and doctor name it, its runs fail with its error, the rest works", () => {
  const { root, configDir, project } = makeRoot();
  try {
    const userDir = path.join(root, "data", "agents");
    mkdirSync(userDir, { recursive: true });
    const bad = path.join(userDir, "broken.md");
    writeFileSync(bad, "---\npermission_mode: not-a-mode\n---\nbody\n");

    const listed = cli(configDir, ["agents", "--json"]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(
      JSON.parse(listed.stdout).map((a) => a.id),
      ["coder"],
      "stdout stays the array of loaded agents",
    );
    assert.ok(listed.stderr.includes(`agent "broken" skipped: invalid agent file ${bad}`), listed.stderr);
    const human = cli(configDir, ["agents"]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /^! agent "broken" skipped: .*permission_mode/m);

    const doctor = cli(configDir, ["doctor", "--json"]);
    assert.equal(doctor.status, 0, doctor.stderr);
    const report = JSON.parse(doctor.stdout);
    assert.deepEqual(report.agents, ["coder"]);
    assert.equal(report.skippedAgents.length, 1);
    assert.equal(report.skippedAgents[0].sourcePath, bad);
    assert.match(report.skippedAgents[0].error, /permission_mode/);
    const doctorHuman = cli(configDir, ["doctor"]);
    assert.equal(doctorHuman.status, 0, "a skipped file is a warning, not an error");
    assert.match(doctorHuman.stdout, /^! agents {10}1: coder · 1 skipped$/m);
    assert.match(doctorHuman.stdout, /^ {18}agent "broken" skipped: invalid agent file .*broken\.md/m);

    const refused = cli(configDir, ["run", "--project", project, "--agent", "broken", "--", "go"]);
    assert.notEqual(refused.status, 0);
    assert.ok(refused.stderr.includes(`agent "broken" is unavailable: its file ${bad} does not load`), refused.stderr);
    const fine = cli(configDir, ["run", "--project", project, "--agent", "coder", "--", "go"]);
    assert.equal(fine.status, 0, fine.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor --probe makes one haiku run outside any project, says it costs money and reports failures", () => {
  const { root, configDir } = makeRoot();
  try {
    const plain = cli(configDir, ["doctor", "--json"]);
    assert.equal(plain.status, 0, plain.stderr);
    const plainReport = JSON.parse(plain.stdout);
    assert.equal("probe" in plainReport, false, "no probe without the flag");
    assert.equal(typeof plainReport.path, "string", "doctor prints the effective PATH");
    assert.equal(typeof plainReport.pathDefaulted, "boolean");
    assert.doesNotMatch(plain.stderr, /costs/);
    const human = cli(configDir, ["doctor"]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /^doctor · \d+ warnings? · 0 errors\n/, "the default is the check list");
    assert.match(human.stdout, /^[✓!] scheduler {7}/m);
    assert.ok(!human.stdout.includes("\u001b["), "piped output has no escape codes");
    assert.doesNotMatch(human.stdout, /^. probe /m, "no probe check without the flag");

    const ok = cli(configDir, ["doctor", "--probe", "--json"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /one real Claude run on haiku \(costs a few cents/);
    const report = JSON.parse(ok.stdout);
    assert.equal(report.probe.ok, true);
    assert.equal(report.probe.outcome, "completed");
    assert.equal(report.probe.model, "haiku", "the probe always runs on haiku");
    assert.equal(report.probe.costUsd, 0.0123);
    assert.equal(report.probe.advice, null);
    assert.match(report.probe.note, /costs/);
    const runs = JSON.parse(cli(configDir, ["runs", "--json"]).stdout);
    assert.equal(runs.length, 0, "the probe is a diagnostic, not a recorded run");

    const auth = cli(configDir, ["doctor", "--probe", "--json"], { FAKE_CLAUDE_MODE: "auth" });
    assert.equal(auth.status, 1);
    const authProbe = JSON.parse(auth.stdout).probe;
    assert.equal(authProbe.ok, false);
    assert.equal(authProbe.outcome, "failed");
    assert.match(authProbe.error, /Please run \/login/);
    assert.match(authProbe.advice, /not authenticated/);

    // default_timeout_minutes is 0.05 here, below the probe's 2 minute ceiling.
    const hang = cli(configDir, ["doctor", "--probe", "--json"], { FAKE_CLAUDE_MODE: "hang" });
    assert.equal(hang.status, 1);
    const hangProbe = JSON.parse(hang.stdout).probe;
    assert.equal(hangProbe.outcome, "timed_out");
    assert.match(hangProbe.advice, /no result within 3 s: a hook or a prompt is likely blocking/);

    const noVersion = cli(configDir, ["doctor", "--probe", "--json"], { FAKE_CLAUDE_MODE: "no-version" });
    assert.equal(noVersion.status, 1);
    assert.match(noVersion.stderr, /doctor --probe skipped: claude --version failed/);
    assert.doesNotMatch(noVersion.stderr, /costs a few cents/, "nothing is spent when the probe is skipped");
    const skipped = JSON.parse(noVersion.stdout).probe;
    assert.equal(skipped.ok, false);
    assert.equal(skipped.outcome, "skipped");

    // mkdtempSync under a missing TMPDIR throws inside runProbe: doctor still prints its report.
    const thrown = cli(configDir, ["doctor", "--probe", "--json"], { TMPDIR: path.join(root, "missing-tmp") });
    assert.equal(thrown.status, 1);
    const thrownReport = JSON.parse(thrown.stdout);
    assert.equal(thrownReport.claudeVersion, "9.9.9 (fake)");
    assert.equal(thrownReport.probe.ok, false);
    assert.equal(thrownReport.probe.outcome, "error");
    assert.match(thrownReport.probe.error, /ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor --probe on Ctrl-C cancels the paid child, removes its temp dir and exits 130", async () => {
  const { root, configDir } = makeRoot();
  const probeTmp = path.join(root, "tmp");
  mkdirSync(probeTmp);
  try {
    const child = spawn(process.execPath, [cliEntry, "doctor", "--probe"], {
      env: testEnv({
        DUSKFLEET_CONFIG: configDir,
        DUSKFLEET_LOG_LEVEL: "warn",
        FAKE_CLAUDE_MODE: "hang",
        TMPDIR: probeTmp,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    await new Promise((resolve) => {
      child.stderr.on("data", (d) => {
        stderr += d;
        if (/costs a few cents/.test(stderr)) resolve();
      });
    });
    // The note is written just before the probe spawns the fake child; give it a moment to start.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(readdirSync(probeTmp).filter((f) => f.startsWith("duskfleet-probe-")).length, 1);
    // A second Ctrl-C right after the first must not kill doctor before its cleanup.
    child.kill("SIGINT");
    child.kill("SIGINT");
    const { code, signal } = await exited;
    assert.equal(signal, null, stderr);
    assert.equal(code, 130, stderr);
    assert.equal(stderr.match(/doctor --probe interrupted: cancelling the probe run/g)?.length, 1, stderr);
    assert.equal(stdout, "", "an interrupted doctor prints no report");
    assert.deepEqual(
      readdirSync(probeTmp).filter((f) => f.startsWith("duskfleet-probe-")),
      [],
      "the temp dir is removed",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli run on Ctrl-C cancels the run, waits for its agent CLI to stop and exits 130 (#611)", async () => {
  const { root, configDir } = makeRoot();
  // A minute, not makeRoot's 3 s: the signal must be what stops the run, never its timeout.
  const yamlPath = path.join(configDir, "duskfleet.yaml");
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
    child = spawn(process.execPath, [cliEntry, "run", "--project", "demo", "--json", "--", "hang"], {
      env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn", FAKE_CLAUDE_PID_FILE: pidFile }),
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
    // The fake agent CLI writes its pid once it is up: the run is live and waiting.
    // Up to 60 s: a loaded machine takes tens of seconds to start the CLI.
    for (let i = 0; i < 1200 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(pidFile), `the fake claude never started: ${stderr}`);
    childPid = Number(readFileSync(pidFile, "utf8"));
    // A second Ctrl-C must not kill the CLI before the cancel is recorded.
    child.kill("SIGINT");
    child.kill("SIGINT");
    const { code, signal } = await exited;
    assert.equal(signal, null, stderr);
    assert.equal(code, 130, stderr);
    assert.equal(stderr.match(/SIGINT: cancelling run/g)?.length, 1, stderr);
    assert.equal(alive(childPid), false, "the agent CLI is gone once run has exited");
    const run = JSON.parse(stdout);
    assert.equal(run.status, "cancelled", "a run stopped on purpose, not a failure or an orphan");

    const db = openDatabase(loadConfig(configDir).dataDir);
    try {
      const stored = new RunRepository(db).get(run.id);
      assert.equal(stored.status, "cancelled");
      assert.ok(stored.endedAt, "the run is closed");
    } finally {
      db.close();
    }
  } finally {
    // A failed assertion must not leave the CLI (and its pipes) keeping the test process alive.
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (childPid && alive(childPid)) process.kill(childPid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli schedules run-now stamps run_requested_at by id or name and spawns nothing; unknown targets fail", () => {
  const { root, configDir } = makeRoot();
  try {
    const config = loadConfig(configDir);
    const db = openDatabase(config.dataDir);
    const repo = new ScheduleRepository(db);
    const s = repo.insert({
      name: "pr review",
      agentId: "coder",
      projectId: "demo",
      prompt: "ok",
      cron: "0 9 * * *",
      timeZone: "UTC",
      enabled: false,
      nextRunAt: null,
    });
    db.close();

    const human = cli(configDir, ["schedules", "run-now", "pr review"]);
    assert.equal(human.status, 0, human.stderr);
    assert.equal(
      human.stdout,
      "✓ schedule pr review requested\n  nothing is ticking: start a scheduler with duskfleet serve\n",
      "human mode: the acknowledgement is the output",
    );
    assert.doesNotMatch(human.stderr, /requested/);

    const byName = cli(configDir, ["schedules", "run-now", "pr review", "--json"]);
    assert.equal(byName.status, 0, byName.stderr);
    assert.ok(JSON.parse(byName.stdout).runRequestedAt, "the request is stamped, even on a paused schedule");
    assert.match(
      byName.stderr,
      /nothing is ticking/,
      "a CLI process never ticks, so it tells the caller who will fire it",
    );

    const byId = cli(configDir, ["schedules", "run-now", s.id, "--json"]);
    assert.equal(byId.status, 0, byId.stderr);
    assert.equal(
      JSON.parse(byId.stdout).runRequestedAt,
      JSON.parse(byName.stdout).runRequestedAt,
      "idempotent: the first timestamp is kept",
    );

    const db2 = openDatabase(config.dataDir);
    assert.equal(new RunRepository(db2).list({}).length, 0, "run-now does not start a run itself");
    db2.close();

    const unknown = cli(configDir, ["schedules", "run-now", "nope"]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /schedule not found: nope/);

    const noTarget = cli(configDir, ["schedules", "run-now"]);
    assert.equal(noTarget.status, 2, "usage error");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli schedules run-now under a scheduler pause names the pause, never 'within 30s' (#570)", () => {
  const { root, configDir } = makeRoot();
  try {
    const config = loadConfig(configDir);
    const db = openDatabase(config.dataDir);
    const repo = new ScheduleRepository(db);
    repo.insert({
      name: "rn",
      agentId: "coder",
      projectId: "demo",
      prompt: "ok",
      cron: "0 3 1 1 *",
      timeZone: "UTC",
      enabled: true,
      nextRunAt: null,
    });
    // A live holder (what `serve` holds) and a pause_scheduler of two hours.
    assert.ok(repo.acquireLease("serve@test:1", 10 * 60_000));
    const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
    repo.setPause(until, "maintenance", "serve@test:1");
    db.close();

    const human = cli(configDir, ["schedules", "run-now", "rn"]);
    assert.equal(human.status, 0, human.stderr);
    assert.doesNotMatch(human.stdout, /within \d+s/);
    assert.match(human.stdout, new RegExp(`the scheduler is paused until ${until} \\(in [12]h\\): maintenance`));
    assert.match(human.stdout, /serve@test:1 fires it on the first tick after that/);

    const json = cli(configDir, ["schedules", "run-now", "rn", "--json"]);
    assert.equal(json.status, 0, json.stderr);
    assert.ok(JSON.parse(json.stdout).runRequestedAt);
    assert.doesNotMatch(json.stderr, /within \d+s/);
    assert.match(json.stderr, /the scheduler is paused until .*: maintenance, serve@test:1 fires it on the first tick/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A fresh clone: no config/agents directory at all, default_agent null, claude found through CLAUDE_BIN. */
function makeFreshRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-cli-fresh-"));
  const configDir = path.join(root, "config");
  mkdirSync(configDir);
  const project = path.join(root, "project");
  mkdirSync(project);
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    "data_dir: ../data\ndefault_agent: null\nclaude:\n  default_timeout_minutes: 0.05\n",
  );
  writeFileSync(path.join(configDir, "projects.yaml"), "projects: {}\n");
  return { root, configDir, project: realpathSync(project), agentsDir: path.join(root, "data", "agents") };
}

const QUICK_START_PROMPT =
  "You fix the failing test in this project. Run the tests, read the failure, change the minimum code, run them again. No git, no installs.";

test("README Quick start on a fresh clone: no agents, agents create fixer, then run --agent fixer completes", () => {
  const { root, configDir, project, agentsDir } = makeFreshRoot();
  const env = { CLAUDE_BIN: fakeBinary };
  try {
    const empty = cli(configDir, ["agents", "--json"], env);
    assert.equal(empty.status, 0, empty.stderr);
    assert.deepEqual(JSON.parse(empty.stdout), []);
    assert.match(empty.stderr, /Duskfleet ships none.*\n.*agents create <id>/);
    const emptyHuman = cli(configDir, ["agents"], env);
    assert.match(
      emptyHuman.stdout,
      /^no agents yet\n {2}duskfleet agents create <id>/,
      "human mode: the empty state on stdout",
    );
    assert.doesNotMatch(emptyHuman.stderr, /Duskfleet ships none/, "not repeated on stderr");

    const doctor = cli(configDir, ["doctor", "--json"], env);
    assert.deepEqual(JSON.parse(doctor.stdout).agents, []);

    const noAgent = cli(configDir, ["run", "--project", project, "--", "Fix the failing test"], env);
    assert.notEqual(noAgent.status, 0);
    assert.match(
      noAgent.stderr,
      /Known agents: \(none: no agent file in .+ or .+; create one with "agents create <id>"\)/,
    );

    const created = cli(
      configDir,
      ["agents", "create", "fixer", "--model", "haiku", "--json", "--", QUICK_START_PROMPT],
      env,
    );
    assert.equal(created.status, 0, created.stderr);
    const out = JSON.parse(created.stdout);
    assert.equal(out.created, true);
    assert.equal(out.agent.id, "fixer");
    assert.equal(out.agent.source, "user");
    assert.equal(out.agent.model, "haiku");
    assert.equal(out.agent.maxBudgetUsd, 0.5);
    assert.equal(out.agent.permissionMode, "dontAsk");
    assert.equal(out.agent.timeoutMinutes, 10);
    assert.ok(out.agent.allowedTools.includes("Bash(npm test:*)"));
    assert.ok(out.agent.allowedTools.includes("Edit"));
    assert.deepEqual(readdirSync(agentsDir), ["fixer.md"], "written to the user agents dir, never config/agents");
    assert.deepEqual(readdirSync(configDir).sort(), ["duskfleet.yaml", "projects.yaml"]);

    const listed = JSON.parse(cli(configDir, ["agents", "--json"], env).stdout);
    assert.deepEqual(
      listed.map((a) => a.id),
      ["fixer"],
    );
    const table = cli(configDir, ["agents"], { ...env, COLUMNS: "200" });
    assert.equal(table.status, 0, table.stderr);
    assert.ok(!table.stdout.includes(ESC), "piped output has no escape codes");
    assert.match(table.stdout.split("\n")[0], /^ID\s+KIND\s+SOURCE\s+MODEL/);
    assert.match(table.stdout.split("\n")[1], /^fixer\s+own\s+user\s+haiku\s/);

    const run = cli(
      configDir,
      ["run", "--project", project, "--agent", "fixer", "--json", "--", "Fix the failing test"],
      env,
    );
    assert.equal(run.status, 0, run.stderr);
    const r = JSON.parse(run.stdout);
    assert.equal(r.status, "completed");
    assert.equal(r.agentId, "fixer");
    assert.equal(r.command.binary, fakeBinary);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents create refuses an existing id without --force, home paths, secrets and empty prompts, leaving no file", () => {
  const { root, configDir, agentsDir } = makeFreshRoot();
  const env = { CLAUDE_BIN: fakeBinary };
  const files = () => {
    try {
      return readdirSync(agentsDir).sort();
    } catch {
      return [];
    }
  };
  try {
    const first = cli(configDir, ["agents", "create", "fixer", "--", "Be brief."], env);
    assert.equal(first.status, 0, first.stderr);

    const again = cli(configDir, ["agents", "create", "fixer", "--model", "sonnet", "--", "Be brief."], env);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /agent "fixer" already exists \(.+fixer\.md\)\. Pass --force to replace it\./);

    const forced = cli(
      configDir,
      ["agents", "create", "fixer", "--force", "--model", "sonnet", "--json", "--", "Be brief."],
      env,
    );
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(JSON.parse(forced.stdout).agent.model, "sonnet");
    assert.equal(JSON.parse(forced.stdout).overrode, "user");

    const home = ["", "Users", "alice"].join("/");
    const homePath = cli(
      configDir,
      ["agents", "create", "leaky", "--description", `notes in ${home}/x`, "--", "Hi."],
      env,
    );
    assert.notEqual(homePath.status, 0);
    assert.match(homePath.stderr, /macOS home path/);

    const secret = cli(configDir, ["agents", "create", "secret", "--", `Use sk-ant-${"a".repeat(20)} for calls.`], env);
    assert.notEqual(secret.status, 0);
    assert.match(secret.stderr, /Anthropic API key/);

    const noPrompt = cli(configDir, ["agents", "create", "mute"], env);
    assert.notEqual(noPrompt.status, 0);
    assert.match(noPrompt.stderr, /needs a system prompt/);

    const badBudget = cli(configDir, ["agents", "create", "cheap", "--budget", "lots", "--", "Hi."], env);
    assert.notEqual(badBudget.status, 0);
    assert.match(badBudget.stderr, /--budget must be a number/);

    const blankModel = cli(configDir, ["agents", "create", "blank-model", "--model", "   ", "--", "Hi."], env);
    assert.notEqual(blankModel.status, 0, blankModel.stderr);
    assert.match(blankModel.stderr, /--model/);
    assert.equal(files().includes("blank-model.md"), false, "a blank model is refused before writing");

    const bypass = cli(
      configDir,
      ["agents", "create", "wild", "--permission-mode", "bypassPermissions", "--", "Hi."],
      env,
    );
    assert.notEqual(bypass.status, 0);
    assert.match(bypass.stderr, /bypassPermissions cannot be set here/);

    const badId = cli(configDir, ["agents", "create", "Bad Id", "--", "Hi."], env);
    assert.notEqual(badId.status, 0);

    assert.deepEqual(files(), ["fixer.md"], "no file left behind by a refused create");

    // #501: helper.md declares code-helper; creating "helper" must not replace it, --force or not.
    const hand = "---\nid: code-helper\ndescription: hand-written\nmodel: haiku\n---\nHand-written body.\n";
    writeFileSync(path.join(agentsDir, "helper.md"), hand);
    for (const extra of [[], ["--force"]]) {
      const clash = cli(configDir, ["agents", "create", "helper", ...extra, "--", "A new persona."], env);
      assert.notEqual(clash.status, 0, clash.stdout);
      assert.match(clash.stderr, /helper\.md holds agent "code-helper", not "helper"/);
    }
    assert.equal(readFileSync(path.join(agentsDir, "helper.md"), "utf8"), hand, "the hand-written file is untouched");
    const ids = JSON.parse(cli(configDir, ["agents", "--json"], env).stdout).map((a) => a.id);
    assert.ok(ids.includes("code-helper"), ids.join(", "));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const harness of ["copilot", "codex", "cursor"]) {
  test(`agents create --harness ${harness} (#489): defaults that harness honours, the agent loads and runs through the fake CLI`, () => {
    const { root, configDir, project } = makeFreshRoot();
    const env = { CLAUDE_BIN: fakeBinary };
    try {
      const created = cli(
        configDir,
        ["agents", "create", "x", "--harness", harness, "--json", "--", "You fix tests."],
        env,
      );
      assert.equal(created.status, 0, created.stderr);
      const agent = JSON.parse(created.stdout).agent;
      assert.equal(agent.harness, harness);
      assert.equal(agent.maxBudgetUsd, undefined, "no dollar budget by default");
      assert.equal(agent.timeoutMinutes, 10);
      if (harness === "copilot") {
        assert.equal(agent.permissionMode, "dontAsk");
        assert.ok(agent.allowedTools.includes("read") && agent.allowedTools.includes("shell(npm test)"));
        assert.ok(!agent.allowedTools.some((t) => t.startsWith("Bash(")), "Copilot's own rules, never Claude's");
      } else if (harness === "cursor") {
        assert.equal(agent.permissionMode, "dontAsk", "Write(**) denied: reads only");
        assert.equal(agent.allowedTools, undefined, "no rule guessed, never Claude's");
      } else {
        assert.equal(agent.permissionMode, "acceptEdits", "the workspace-write sandbox");
        assert.equal(agent.allowedTools, undefined, "Codex takes no tool rules");
      }
      const run = cli(configDir, ["run", "--project", project, "--agent", "x", "--json", "--", "Fix it"], env);
      assert.equal(run.status, 0, run.stderr);
      const r = JSON.parse(run.stdout);
      assert.equal(r.status, "completed");
      assert.equal(r.harness, harness);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("agents create --harness refuses a flag the harness cannot honour by name, and an unknown harness", () => {
  const { root, configDir, agentsDir } = makeFreshRoot();
  const env = { CLAUDE_BIN: fakeBinary };
  try {
    const cases = [
      [["--harness", "codex", "--budget", "1"], /max_budget_usd is not supported by harness codex/],
      [["--harness", "codex", "--allowed-tools", "Read"], /allowed_tools is not supported by harness codex/],
      [["--harness", "codex", "--permission-mode", "plan"], /permission_mode plan is not supported by harness codex/],
      [["--harness", "copilot", "--budget", "1"], /max_budget_usd is not supported by harness copilot/],
      [
        ["--harness", "copilot", "--allowed-tools", "Bash(npm test:*)"],
        /"Bash\(npm test:\*\)" is not a Copilot tool rule/,
      ],
      [["--harness", "cursor", "--budget", "1"], /max_budget_usd is not supported by harness cursor/],
    ];
    for (const [flags, message] of cases) {
      const res = cli(configDir, ["agents", "create", "x", ...flags, "--", "Hi."], env);
      assert.notEqual(res.status, 0, flags.join(" "));
      assert.match(res.stderr, message, flags.join(" "));
    }
    const unknown = cli(configDir, ["agents", "create", "x", "--harness", "gemini", "--", "Hi."], env);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /--harness must be one of claude, copilot, codex, cursor, got "gemini"/);
    // Object prototype keys are not harnesses either (#490).
    for (const name of ["toString", "constructor", "__proto__"]) {
      const res = cli(configDir, ["agents", "create", "x", "--harness", name, "--", "Hi."], env);
      assert.equal(res.status, 2, name);
      assert.match(res.stderr, new RegExp(`--harness must be one of claude, copilot, codex, cursor, got "${name}"`));
    }
    assert.equal(existsSync(agentsDir) ? readdirSync(agentsDir).length : 0, 0, "no file left behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uninstall-service refuses an option it does not take and touches nothing (#545)", {
  skip: process.platform === "win32" ? "fake service managers are POSIX scripts" : false,
}, () => {
  const { root, configDir } = makeFreshRoot();
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const calls = path.join(root, "calls.log");
  // launchctl / systemctl / schtasks first on PATH: they only log their arguments.
  for (const name of ["launchctl", "systemctl", "schtasks"]) {
    writeFileSync(
      path.join(bin, name),
      `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(name)} + " " + process.argv.slice(2).join(" ") + "\\n");\n`,
      { mode: 0o755 },
    );
  }
  const env = { HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const unitPath = serviceUnitPath(process.platform, home);
  try {
    for (const flags of [["--print"], ["--dry-run"], ["--frobnicate"], ["now"]]) {
      mkdirSync(path.dirname(unitPath), { recursive: true });
      writeFileSync(unitPath, "unit");
      writeFileSync(calls, "");
      const res = cli(configDir, ["uninstall-service", ...flags, "--json"], env);
      assert.notEqual(res.status, 0, flags.join(" "));
      assert.match(res.stderr, /Unknown option|Unexpected argument/, flags.join(" "));
      assert.equal(readFileSync(calls, "utf8"), "", `${flags.join(" ")}: no service manager command`);
      assert.ok(existsSync(unitPath), `${flags.join(" ")}: unit file kept`);
    }
    // Control: the bare command reaches the fake service manager and removes the unit.
    const ok = cli(configDir, ["uninstall-service", "--json"], env);
    assert.equal(ok.status, 0, ok.stderr);
    assert.notEqual(readFileSync(calls, "utf8"), "");
    assert.equal(existsSync(unitPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents create names the flag of a schema refusal on one line, never the raw issue list (#509)", () => {
  const { root, configDir, agentsDir } = makeFreshRoot();
  const env = { CLAUDE_BIN: fakeBinary };
  try {
    const cases = [
      [
        ["Upper"],
        2,
        /^error: agent id must be lowercase letters, digits, - or _, starting with a letter or digit, got "Upper"$/m,
      ],
      [["x", "--budget", "0"], 1, /^error: --budget: Too small: expected number to be >0$/m],
      [["x", "--timeout", "0"], 1, /^error: --timeout: must be a number > 0 and <= \d+ /m],
      [["x", "--effort", "huge"], 1, /^error: --effort: /m],
      [
        ["x", "--permission-mode", "foo"],
        2,
        /^error: --permission-mode must be one of acceptEdits, auto, manual, dontAsk, plan, got "foo"$/m,
      ],
    ];
    for (const [args, status, message] of cases) {
      const res = cli(configDir, ["agents", "create", ...args, "--", "Hi."], env);
      assert.equal(res.status, status, `${args.join(" ")}: ${res.stderr}`);
      assert.match(res.stderr, message, args.join(" "));
      assert.doesNotMatch(res.stderr, /"code":/, args.join(" "));
      assert.doesNotMatch(res.stderr, /bypassPermissions/, args.join(" "));
    }
    assert.equal(existsSync(agentsDir) ? readdirSync(agentsDir).length : 0, 0, "no file left behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents create keeps a tool rule with a comma inside parentheses or braces whole, and refuses an unbalanced one (#534)", () => {
  const { root, configDir, agentsDir } = makeFreshRoot();
  const env = { CLAUDE_BIN: fakeBinary };
  try {
    const created = cli(
      configDir,
      [
        "agents",
        "create",
        "commas",
        "--allowed-tools",
        "Read, Bash(git log --format=%h,%s:*)",
        "--disallowed-tools",
        "Edit(src/**/*.{ts,tsx}),Bash(a,b:*)",
        "--json",
        "--",
        "You check commits.",
      ],
      env,
    );
    assert.equal(created.status, 0, created.stderr);
    const agent = JSON.parse(created.stdout).agent;
    assert.deepEqual(agent.allowedTools, ["Read", "Bash(git log --format=%h,%s:*)"]);
    assert.deepEqual(agent.disallowedTools, ["Edit(src/**/*.{ts,tsx})", "Bash(a,b:*)"]);

    const cases = [
      [
        ["--allowed-tools", "Read,Bash(git log"],
        /--allowed-tools: "Bash\(git log" has unbalanced parentheses or braces/,
      ],
      [["--disallowed-tools", "Bash(a)),Read"], /--disallowed-tools: "Bash\(a\)\)" has unbalanced/],
      [["--disallowed-tools", "Edit(src/*.{ts)}"], /--disallowed-tools: "Edit\(src\/\*\.\{ts\)\}" has unbalanced/],
    ];
    for (const [flags, message] of cases) {
      const res = cli(configDir, ["agents", "create", "broken", ...flags, "--", "Hi."], env);
      assert.notEqual(res.status, 0, flags.join(" "));
      assert.match(res.stderr, message, flags.join(" "));
    }
    assert.deepEqual(readdirSync(agentsDir), ["commas.md"], "no file left behind by a refused create");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a CLAUDE_BIN that does not exist falls through to claude.binary and never reaches the run's child", () => {
  const { root, configDir } = makeRoot();
  try {
    const res = cli(configDir, ["run", "--project", "demo", "--json", "--", "env"], {
      CLAUDE_BIN: path.join(root, "no-such-claude"),
    });
    assert.equal(res.status, 0, res.stderr);
    const run = JSON.parse(res.stdout);
    assert.equal(run.command.binary, fakeBinary);
    assert.equal(run.resultText, "CLAUDE_BIN unset");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
