#!/usr/bin/env node
/**
 * Stand-in for Codex CLI (issue #50): replays the real runs in fixtures/codex/ so the tests never
 * launch the real CLI. The prompt (read from stdin, as the adapter sends it with `-`) picks the
 * fixture: a first line `fixture:<name>` (default `edit`).
 *
 * - `failed-model` exits 1, as the real run did; every other fixture exits 0.
 * - `mcp add` / `mcp remove` / `mcp list --json` work on `FAKE_CODEX_MCP_STATE` (issue #477).
 * - `killed` prints its two lines, then waits; SIGTERM ends it with exit 143 and nothing more
 *   (the real run printed no terminal event either).
 * - `exec resume ... <thread id> -` (issue #485) replays `resume` (or the fixture the prompt
 *   names) with `thread_id` set to the id asked for, as the real CLI reports the same id. A thread
 *   no fixture started, or any thread when `FAKE_CODEX_FORGET=1`, is unknown: nothing on stdout,
 *   `resume-unknown.stderr` on stderr (the id swapped in), exit 1.
 * - `login status` prints "Logged in using ChatGPT" (verified on codex-cli 0.167.1).
 * - `FAKE_CODEX_RECORD=<file>` (passed through by the test config) receives the argv, the
 *   environment's names and the prompt.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onSigterm } from "./fake-sigterm.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "codex");
const argv = process.argv.slice(2);

// `codex mcp add <name> [--env K=V]... -- <command>...`, `mcp remove <name>`, `mcp list --json`
// (issue #477, forms checked by hand on 0.167.1). The servers live in the JSON array of
// FAKE_CODEX_MCP_STATE, in the listing's shape, never in the real ~/.codex/config.toml.
if (argv[0] === "mcp") {
  const file = process.env.FAKE_CODEX_MCP_STATE;
  const servers = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  const save = () => {
    if (!file) {
      process.stderr.write("fake-codex: FAKE_CODEX_MCP_STATE is not set\n");
      process.exit(2);
    }
    writeFileSync(file, `${JSON.stringify(servers, null, 2)}\n`);
  };
  const end = argv.indexOf("--");
  const head = end === -1 ? argv.slice(2) : argv.slice(2, end);
  const env = {};
  const names = [];
  for (let i = 0; i < head.length; i++) {
    if (head[i] === "--env") {
      const [k, ...v] = head[++i].split("=");
      env[k] = v.join("=");
    } else if (head[i] !== "--json") names.push(head[i]);
  }
  const at = servers.findIndex((s) => s.name === names[0]);
  if (argv[1] === "list" && argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(servers, null, 2)}\n`);
  } else if (argv[1] === "remove") {
    if (at === -1) {
      process.stderr.write(`Error: No MCP server named '${names[0]}' found.\n`);
      process.exit(1);
    }
    servers.splice(at, 1);
    save();
    process.stdout.write(`Removed global MCP server '${names[0]}'.\n`);
  } else if (argv[1] === "add" && end !== -1) {
    const [command, ...args] = argv.slice(end + 1);
    const transport = { type: "stdio", command, args, env: Object.keys(env).length ? env : null };
    const entry = {
      name: names[0],
      enabled: true,
      disabled_reason: null,
      transport,
      startup_timeout_sec: null,
      tool_timeout_sec: null,
      auth_status: "unsupported",
    };
    if (at === -1) servers.push(entry);
    else servers[at] = entry;
    save();
    process.stdout.write(`Added global MCP server '${names[0]}'.\n`);
  } else {
    process.stderr.write(`fake-codex: unsupported mcp call ${JSON.stringify(argv)}\n`);
    process.exit(2);
  }
  process.exit(0);
}

if (argv[0] === "--version") {
  process.stdout.write("codex-cli 0.167.1\n");
  process.exit(0);
}
// `codex login status` (duskfleet init, #489): the answer verified on codex-cli 0.167.1. No
// logged-out form is replayed: its output was never captured, so init does not interpret one.
if (argv[0] === "login" && argv[1] === "status") {
  process.stdout.write("Logged in using ChatGPT\n");
  process.exit(0);
}
if (argv[0] !== "exec" || argv.at(-1) !== "-") {
  process.stderr.write(`fake-codex: expected "exec ... -", got ${JSON.stringify(argv)}\n`);
  process.exit(2);
}
const resumeId = argv[1] === "resume" ? argv.at(-2) : null;

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  prompt += c;
});
process.stdin.on("end", main);

/** The thread ids the fixtures started: the sessions this fake "has". */
function knownThreads() {
  const ids = new Set();
  for (const f of readdirSync(fixtures).filter((n) => n.endsWith(".jsonl"))) {
    const m = /"thread_id":"([^"]+)"/.exec(readFileSync(path.join(fixtures, f), "utf8"));
    if (m) ids.add(m[1]);
  }
  return ids;
}

function main() {
  const named = /^fixture:([\w-]+)/.exec(prompt.trim())?.[1];
  const name = named ?? (resumeId ? "resume" : "edit");
  const record = process.env.FAKE_CODEX_RECORD;
  // codexHome: the login directory a named account (#481) points the run at.
  if (record)
    writeFileSync(
      record,
      JSON.stringify({ argv, env: Object.keys(process.env).sort(), codexHome: process.env.CODEX_HOME ?? null, prompt }),
    );

  if (resumeId && (process.env.FAKE_CODEX_FORGET === "1" || !knownThreads().has(resumeId))) {
    const err = readFileSync(path.join(fixtures, "resume-unknown.stderr"), "utf8");
    process.stderr.write(err.replace(/thread id \S+/, `thread id ${resumeId}`), () => process.exit(1));
    return;
  }

  let out = readFileSync(path.join(fixtures, `${name}.jsonl`), "utf8");
  if (resumeId) out = out.replace(/"thread_id":"[^"]+"/, `"thread_id":"${resumeId}"`);
  if (name === "killed") {
    // The handler first: a SIGTERM that arrives as soon as the first line is read must find it.
    onSigterm(() => process.exit(143));
    setInterval(() => {}, 1000); // wait for the signal
    process.stdout.write(out);
    return;
  }
  process.stdout.write(out, () => process.exit(name === "failed-model" ? 1 : 0));
}
