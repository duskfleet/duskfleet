#!/usr/bin/env node
/**
 * Stand-in for Freehand (issue #668): replays the real runs in fixtures/freehand/ so the tests never
 * launch the real CLI. The prompt (read from stdin, `-p -`) picks what happens:
 *
 * - `fixture:<name>`: that fixture (default `run`; with `--resume`, `resume`);
 * - `status:<status>`: the `run` fixture ending with that status, exit code as the real CLI's
 *   (1 for `error` and `stopped_usage_limit`, else 0);
 * - `cost:<usd>`: the `run` fixture with that `cost_usd`; `partial-cost` also marks the session's
 *   total incomplete (`cost_known: false`);
 * - `signed-out`: one `result` event, nothing else, exit 2;
 * - `hang`: starts a command in a session of its own that ignores SIGTERM (as a stubborn `bash`
 *   child of the real CLI), writes its own pid to `<cwd>/freehand.pid` and the command's to
 *   `<cwd>/child.pid`, and waits. SIGTERM is not handled.
 *
 * Like the real CLI it keeps `$FREEHAND_HOME/sessions/<id>/.state/meta.json`, and an unknown
 * `--resume` id is exit 2 with a stderr line and no event. `FAKE_FREEHAND_RECORD=<file>` receives the
 * argv, the environment's names, `FREEHAND_HOME`, the `AGENTS.md` found there and the prompt.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "freehand");
const argv = process.argv.slice(2);

if (argv[0] === "--version") {
  process.stdout.write("freehand 0.1.6\n");
  process.exit(0);
}
if (argv[argv.indexOf("-p") + 1] !== "-" || !argv.includes("--json")) {
  process.stderr.write(`fake-freehand: expected -p - --json, got ${JSON.stringify(argv)}\n`);
  process.exit(2);
}
const at = argv.indexOf("--resume");
const resumeId = at === -1 ? null : argv[at + 1];
const home = process.env.FREEHAND_HOME;

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  prompt += c;
});
process.stdin.on("end", main);

const print = (events) => process.stdout.write(events.map((e) => `${JSON.stringify(e)}\n`).join(""));

function main() {
  const record = process.env.FAKE_FREEHAND_RECORD;
  if (record) {
    const file = path.join(home, "AGENTS.md");
    const agentsMd = existsSync(file) ? readFileSync(file, "utf8") : null;
    writeFileSync(record, JSON.stringify({ argv, env: Object.keys(process.env), home, agentsMd, prompt }));
  }
  if (resumeId && !existsSync(path.join(home, "sessions", resumeId))) {
    process.stderr.write(`No single session matches '${resumeId}' (see \`freehand sessions --all\`).\n`);
    process.exitCode = 2;
    return;
  }
  if (prompt.includes("signed-out")) {
    print([{ type: "result", status: "error", summary: "Not signed in. Run `freehand login`." }]);
    process.exitCode = 2;
    return;
  }
  const name = /fixture:([\w-]+)/.exec(prompt)?.[1] ?? (resumeId ? "resume" : "run");
  const events = readFileSync(path.join(fixtures, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const session = events[0];
  if (resumeId) session.id = resumeId;
  const stateDir = path.join(home, "sessions", session.id, ".state");
  mkdirSync(stateDir, { recursive: true });

  if (prompt.includes("hang")) {
    const command = "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)";
    const child = spawn(process.execPath, ["-e", command], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    // Announced only once the command ignores SIGTERM.
    child.stdout.once("data", () => {
      writeFileSync("freehand.pid", String(process.pid));
      writeFileSync("child.pid", String(child.pid));
      print([
        session,
        { type: "model_call", turn: 1 },
        { type: "tool_start", name: "bash", args: { command: "sleep" } },
      ]);
    });
    return;
  }

  const result = events.at(-1);
  if (result.type === "result") {
    const cost = /cost:([\d.]+)/.exec(prompt)?.[1];
    if (cost) result.usage.cost_usd = Number(cost);
    const status = /status:(\w+)/.exec(prompt)?.[1];
    if (status) Object.assign(result, { status, summary: `stopped: ${status}` });
    if (status === "stopped_usage_limit") result.summary = "Usage limit reached on your ChatGPT plan.";
    const meta = { ...result.usage, ...(prompt.includes("partial-cost") ? { cost_known: false } : {}) };
    writeFileSync(path.join(stateDir, "meta.json"), JSON.stringify(meta));
    process.exitCode = ["error", "stopped_usage_limit"].includes(result.status) ? 1 : 0;
  }
  print(events);
}
