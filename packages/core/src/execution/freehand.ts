/**
 * Freehand CLI executor (`harness: freehand`, issue #668, docs/harnesses.md).
 *
 * UNFENCED (owner decision 2026-12-21): Freehand has one `bash` tool and no allow-list, no read-only
 * mode, no sandbox and no approval prompt. A run can do anything the user who runs Duskfleet can.
 * Every field that would promise less is refused by name, create / update warn, `doctor` lists the
 * agents and every run records `FREEHAND_UNFENCED_NOTE`. A `pre_bash` hook is not offered as a
 * fence: one that refused `rm` was passed with `python3 -c "import os; os.remove(...)"` in the same
 * run (docs/security.md).
 *
 * Behaviour verified by hand on freehand 0.1.6 (the runs in issue #668, kept as fixtures in
 * `packages/mcp/test/fixtures/freehand/`), or read in its source at that tag where said:
 *
 * - `freehand -p - --json`, the prompt on stdin; `--model`, `--effort`, `--resume <id>`;
 * - everything Freehand writes lives under `$FREEHAND_HOME`. Each agent has its own
 *   (`<data>/freehand/<agent id>/`, never in the project), stable because its sessions are there.
 *   The adapter writes one file in it, `AGENTS.md`, the agent's body: Freehand puts it in the first
 *   message of a session (source), so a resume does not send it again. `config.json` (provider,
 *   endpoint) and `auth.json` (login) in it are the user's and never touched;
 * - Freehand picks the session id (`session` event); its usage counters are cumulative over the
 *   session, so a resumed run subtracts what the session had used before (`.state/meta.json`, source);
 * - it exits 0 on some stops that are not a finished task (`stopped_max_turns`, `context_full`,
 *   source): the `result` status decides the outcome, not the exit code;
 * - it does not handle SIGTERM and runs each command in a session of its own, so ending it leaves the
 *   command running: cancel and timeout end the whole process tree (process-tree.ts), and shutdown
 *   does so synchronously (`endNow`), because Duskfleet exits right after it.
 *
 * No hard budget: `max_cost_usd` in the settings file is dropped for a new session, so
 * `max_budget_usd` is refused and the run timeout is the only stop.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { classifyFailure } from "../observability/failure.js";
import type { RecordedCommand } from "../observability/run.js";
import { logger } from "../util/log.js";
import { withAccountEnv } from "./account-env.js";
import { childEnv } from "./child-env.js";
import { agentDirName } from "./cursor.js";
import {
  createFreehandState,
  type FreehandCounters,
  type FreehandStreamState,
  freehandUsage,
  ingestFreehandLine,
  isFreehandSessionNotFound,
} from "./freehand-jsonl.js";
import { FREEHAND_CAPABILITIES, FREEHAND_HARNESS, LINK_FIELD } from "./harness.js";
import { FREEHAND_FAILURES } from "./harness-failures.js";
import { CappedLogWriter, DEFAULT_MAX_LOG_BYTES } from "./log-caps.js";
import {
  mergeTargets,
  reapTree,
  signalTree,
  snapshotTree,
  snapshotTreeSync,
  type TreeTargets,
} from "./process-tree.js";
import { effectivePath } from "./search-path.js";
import { releaseStdioAfterExit } from "./stdio-release.js";
import type {
  ExecutionEvent,
  ExecutionHandle,
  ExecutionRequest,
  ExecutionResult,
  Executor,
  PrepareResult,
} from "./types.js";
import { spawnPlan } from "./win-cmd.js";

const log = logger("execution");

export interface FreehandExecutorOptions {
  /** `freehand.binary` from duskfleet.yaml; null = `freehand` on PATH. */
  binary: string | null;
  /** Where the per-agent homes live: `<dataDir>/freehand`. */
  homeRoot: string;
  /** `claude.env_passthrough`, for `freehand --version` (a run gets its own list in the request). */
  envPassthrough?: string[];
  /** How long the process group may outlive the `result` line before it is ended. Default 5 s. */
  resultGraceMs?: number;
  /** Time between SIGTERM and SIGKILL when the run is ended. Default 5 s. */
  killGraceMs?: number;
  /** A run with no stdout line for this long is ended `timed_out`. Default 30 min. */
  inactivityMs?: number;
}

/** The note every Freehand run records at start. */
export const FREEHAND_UNFENCED_NOTE =
  "unfenced run (harness freehand): no allow-list, no read-only mode, no sandbox; every command acts with the files, network and credentials of the user who runs Duskfleet";

/** Freehand cuts a longer `AGENTS.md` (source, `context_block`): such a body is refused, never sent in part. */
export const FREEHAND_MAX_BODY_CHARS = 40_000;

const KILL_GRACE_MS = 5_000;
const RESULT_GRACE_MS = 5_000;
/** Backstop only: a run ends on its own `result` line. */
const INACTIVITY_MS = 30 * 60_000;
const OWN_PROCESS_GROUP = process.platform !== "win32";

/** `$FREEHAND_HOME` of one agent under `homeRoot` (`<dataDir>/freehand`). */
export function freehandHome(homeRoot: string, agentId: string | undefined): string {
  return path.join(homeRoot, agentDirName(agentId));
}

const sessionDir = (home: string, id: string): string => path.join(home, "sessions", id);

/** Whether `home` holds session `id`. */
export function freehandSessionExists(home: string, id: string): boolean {
  const oneFolder = !["", ".", ".."].includes(id) && path.basename(id) === id;
  return oneFolder && existsSync(sessionDir(home, id));
}

/** The session's own counters (`.state/meta.json`); null when they cannot be read. */
function readCounters(home: string, id: string): FreehandCounters | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(sessionDir(home, id), ".state", "meta.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as FreehandCounters) : null;
  } catch {
    return null;
  }
}

/** Writes the agent's body as `<home>/AGENTS.md`; no body = no file. Unchanged = not touched. */
export function writeFreehandInstructions(home: string, body: string | undefined): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, "AGENTS.md");
  const text = body?.trim();
  if (!text) {
    rmSync(file, { force: true });
    return;
  }
  const next = `${text}\n`;
  if (existsSync(file) && readFileSync(file, "utf8") === next) return;
  // Renamed over the old file: a run of the same agent starting now reads one or the other, never half.
  const tmp = path.join(home, `.AGENTS.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, next, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export class FreehandExecutor implements Executor {
  readonly name = "freehand-cli";
  readonly harness = FREEHAND_HARNESS;
  readonly capabilities = FREEHAND_CAPABILITIES;
  readonly binary: string;

  /** Throws when no binary is found; `resolveFreehandBinary` tells beforehand. */
  constructor(private readonly options: FreehandExecutorOptions) {
    const binary = resolveFreehandBinary(options.binary);
    if (!binary) throw new Error(freehandNotFound(options.binary));
    this.binary = binary;
  }

  /** The capability check refuses these fields first; a request built elsewhere must not slip through. */
  prepare(request: ExecutionRequest): PrepareResult {
    if (request.allowedTools?.length) throw new Error("allowed_tools is not supported by harness freehand");
    if (request.disallowedTools?.length) throw new Error("disallowed_tools is not supported by harness freehand");
    if (request.addDirs?.length) throw new Error("add_dirs is not supported by harness freehand");
    if (request.inheritMcp) throw new Error("inherit_mcp is not supported by harness freehand");
    if (request.claudeAgent) throw new Error(`${LINK_FIELD} is not supported by harness freehand`);
    if (request.sandbox) throw new Error("sandbox is not supported by harness freehand");
    if (request.network) throw new Error("codex_network is not supported by harness freehand");
    const length = [...(request.appendSystemPrompt?.trim() ?? "")].length;
    if (length > FREEHAND_MAX_BODY_CHARS)
      throw new Error(
        `system_prompt has ${length} characters; harness freehand reads the first ${FREEHAND_MAX_BODY_CHARS} only: shorten it`,
      );
    return { notes: [FREEHAND_UNFENCED_NOTE] };
  }

  /** `$FREEHAND_HOME` of one agent. */
  home(agentId: string | undefined): string {
    return freehandHome(this.options.homeRoot, agentId);
  }

  version(): Promise<string> {
    const plan = spawnPlan(this.binary, ["--version"]);
    return new Promise((resolve, reject) => {
      execFile(
        plan.file,
        plan.args,
        {
          timeout: 15_000,
          env: childEnv(this.options.envPassthrough),
          windowsVerbatimArguments: plan.windowsVerbatimArguments,
        },
        (err, stdout) => {
          if (err) reject(err);
          else resolve(stdout.trim());
        },
      );
    });
  }

  /** argv for one run; the prompt goes on stdin. */
  buildArgv(req: ExecutionRequest): string[] {
    if (!FREEHAND_CAPABILITIES.permissionModes.includes(req.permissionMode))
      throw new Error(`permission_mode ${req.permissionMode} is not supported by harness freehand`);
    const argv = req.resumeSessionId ? ["--resume", req.resumeSessionId] : [];
    argv.push("-p", "-", "--json");
    if (req.model) argv.push("--model", req.model);
    if (req.effort) argv.push("--effort", req.effort);
    return argv;
  }

  execute(req: ExecutionRequest, onEvent?: (event: ExecutionEvent) => void): ExecutionHandle {
    const emit = (e: ExecutionEvent) => {
      try {
        onEvent?.(e);
      } catch (err) {
        log.warn("event handler threw", { err: String(err) });
      }
    };
    const startedAt = new Date();
    const argv = this.buildArgv(req);
    const command: RecordedCommand = { binary: this.binary, argv, cwd: req.cwd };
    const state = createFreehandState();
    const home = this.home(req.agentId);
    const resumeId = req.resumeSessionId;
    const base = { startedAt, state, home, resumeId, sessionId: resumeId ?? req.sessionId, model: req.model ?? null };

    const notStarted = (error: string, sessionNotFound: boolean): ExecutionHandle => {
      const result = finalResult({
        ...base,
        before: null,
        outcome: "failed",
        error,
        endedAt: new Date(),
        exitCode: null,
        signal: null,
        sessionNotFound,
      });
      return { command, pid: null, cancel: () => {}, done: Promise.resolve(result) };
    };

    if (resumeId && !freehandSessionExists(home, resumeId))
      return notStarted(`freehand session ${resumeId} not found in ${home}`, true);
    const before = resumeId ? readCounters(home, resumeId) : null;
    if (!resumeId) {
      try {
        writeFreehandInstructions(home, req.appendSystemPrompt);
      } catch (err) {
        return notStarted(`could not write the agent's instructions in ${home}: ${String(err)}`, false);
      }
    }

    let outcome: ExecutionResult["outcome"] | null = null; // set by cancel / timeout
    let inactive = false;
    let closed = false;
    let killTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let resultTimer: NodeJS.Timeout | null = null;
    let inactivityTimer: NodeJS.Timeout | null = null;
    let graceKilled = false;
    /** What the run had started when it was ended; null = never ended by us. */
    let tree: TreeTargets | null = null;
    /** Settles once the tree was read and signalled. */
    let ending: Promise<void> | null = null;
    let stderrTail = "";
    let spawnError: string | null = null;
    let child: ChildProcess;

    try {
      const plan = spawnPlan(this.binary, argv);
      child = spawn(plan.file, plan.args, {
        cwd: req.cwd,
        // An account on Freehand is its default login only (no `home`, no `env`): nothing to change today.
        env: { ...withAccountEnv(childEnv(req.envPassthrough), req.accountEnv), FREEHAND_HOME: home },
        stdio: ["pipe", "pipe", "pipe"], // stdin carries the prompt, never argv
        shell: false,
        windowsVerbatimArguments: plan.windowsVerbatimArguments,
        detached: OWN_PROCESS_GROUP,
      });
    } catch (err) {
      return notStarted(`spawn failed: ${String(err)}`, false);
    }
    let logStream: CappedLogWriter | null = null;
    if (req.logPath) {
      logStream = new CappedLogWriter(req.logPath, req.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES, (err) =>
        log.warn("log file write failed", { path: req.logPath, err: err.message }),
      );
    }

    const killGraceMs = this.options.killGraceMs ?? KILL_GRACE_MS;
    const signal = (sig: NodeJS.Signals) => {
      if (tree) signalTree(tree, sig);
      else child.kill(sig);
    };
    const endTree = async () => {
      const pid = child.pid;
      if (OWN_PROCESS_GROUP && pid) {
        // Stopped while its descendants are read, so it cannot start a command nobody would end.
        tree = { groups: [pid], pids: [] };
        signal("SIGSTOP");
        try {
          tree = await snapshotTree(pid);
        } catch (err) {
          log.warn("could not list the run's processes; ending its process group only", { pid, err: String(err) });
        }
      }
      signal("SIGTERM");
      if (tree) signal("SIGCONT");
      if (closed) return; // reapTree ends what is left
      killTimer = setTimeout(() => {
        if (closed) return;
        signal("SIGKILL");
        releaseStdioAfterExit(child); // a descendant outside the tree may hold the pipes (#542)
      }, killGraceMs);
    };
    const terminate = (reason: ExecutionResult["outcome"]) => {
      if (outcome || closed) return;
      outcome = reason;
      log.info(`terminating run (${reason})`, { pid: child.pid });
      ending ??= endTree();
    };
    /**
     * Shutdown: this process exits next, so there is no grace and nothing may wait. Runs after a
     * cancel too: `endTree` may still be waiting for `ps`, or a command may be in its grace.
     */
    const endNow = () => {
      if (!closed) {
        outcome ??= "cancelled";
        const pid = child.pid;
        if (OWN_PROCESS_GROUP && pid) {
          tree = mergeTargets(tree ?? { groups: [], pids: [] }, { groups: [pid], pids: [] });
          signal("SIGSTOP");
          try {
            tree = mergeTargets(tree, snapshotTreeSync(pid));
          } catch (err) {
            log.warn("could not list the run's processes; ending the known ones only", { pid, err: String(err) });
          }
        }
      } else if (!tree) return; // ended on its own
      signal("SIGKILL");
    };

    child.stdin!.on("error", (err) => log.debug("stdin write failed", { pid: child.pid, err: err.message }));
    child.stdin!.end(req.prompt, "utf8");

    const resultGraceMs = this.options.resultGraceMs ?? RESULT_GRACE_MS;
    const inactivityMs = this.options.inactivityMs ?? INACTIVITY_MS;
    const graceKill = () => {
      resultTimer = null;
      if (closed || outcome || graceKilled) return;
      graceKilled = true;
      const childAlive = child.exitCode === null && child.signalCode === null;
      log.warn("process still running after its result line; ending it", { pid: child.pid });
      emit({ type: "grace_kill", pid: child.pid ?? null, afterMs: resultGraceMs, childAlive });
      ending ??= endTree();
    };
    const armInactivity = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      if (closed || state.result) return;
      inactivityTimer = setTimeout(() => {
        if (closed || outcome) return;
        inactive = true;
        terminate("timed_out");
      }, inactivityMs);
    };
    armInactivity();

    const done = new Promise<ExecutionResult>((resolve) => {
      const stdout = createInterface({ input: child.stdout!, crlfDelay: Number.POSITIVE_INFINITY });
      stdout.on("line", (line) => {
        logStream?.write(`${line}\n`);
        for (const ev of ingestFreehandLine(state, line))
          emit(ev.type === "init" ? { ...ev, model: ev.model ?? req.model ?? null } : ev);
        armInactivity();
        if (state.result && !resultTimer && !graceKilled && !closed) resultTimer = setTimeout(graceKill, resultGraceMs);
      });

      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-4000);
        logStream?.writeStderr(chunk);
        emit({ type: "stderr", text: chunk });
      });
      child.on("error", (err) => {
        spawnError = err.message;
      });

      child.on("close", (code, sig) => {
        closed = true;
        for (const t of [killTimer, resultTimer, timeoutTimer, inactivityTimer]) if (t) clearTimeout(t);
        const endedAt = new Date();
        let error: string | null = null;
        let finalOutcome: ExecutionResult["outcome"];
        const status = state.result ? String(state.result["status"] ?? "no status") : null;
        if (outcome) {
          finalOutcome = outcome;
          if (inactive) {
            const span =
              inactivityMs >= 60_000
                ? `${Math.round(inactivityMs / 60_000)} min`
                : `${Math.ceil(inactivityMs / 1000)} s`;
            error = `no output from freehand for ${span}; the run was ended`;
          }
        } else if (spawnError) {
          finalOutcome = "failed";
          error = spawnError;
        } else if (status === null) {
          finalOutcome = "failed";
          error = `no result line received (exit ${code ?? "null"}, signal ${sig ?? "none"})${tail(stderrTail)}`;
        } else if (status !== "done" && status !== "replied") {
          // Any other status is a stop, whatever the exit code: some of them exit 0.
          finalOutcome = "failed";
          const summary = state.result?.["summary"];
          error = `freehand ended with status ${status}${typeof summary === "string" && summary.trim() ? `: ${summary.trim().slice(0, 1500)}` : tail(stderrTail)}`;
        } else if (!graceKilled && code !== null && code !== 0) {
          finalOutcome = "failed";
          error = `exit code ${code}${tail(stderrTail)}`;
        } else {
          finalOutcome = "completed";
        }
        resolve(
          finalResult({
            ...base,
            before,
            outcome: finalOutcome,
            error,
            endedAt,
            exitCode: code,
            signal: sig,
            sessionNotFound: !!resumeId && isFreehandSessionNotFound(state.lines, stderrTail),
          }),
        );
      });
    }).then(async (result) => {
      // The CLI is gone; a command it had started may not be. The run ends when they all have.
      await ending;
      if (tree) {
        const left = await reapTree(tree, killGraceMs);
        if (left.length) log.warn("processes of the run survived SIGKILL", { pid: child.pid, left });
      }
      await logStream?.end(); // RunManager hashes the log when the run ends
      return { ...result, ...(logStream?.truncated ? { logTruncated: true } : {}) };
    });

    if (req.timeoutMs && req.timeoutMs > 0) timeoutTimer = setTimeout(() => terminate("timed_out"), req.timeoutMs);

    return { command, pid: child.pid ?? null, done, cancel: () => terminate("cancelled"), endNow };
  }
}

function tail(stderr: string): string {
  const t = stderr.trim();
  return t ? `\nstderr: ${t.slice(-1000)}` : "";
}

function finalResult(input: {
  outcome: ExecutionResult["outcome"];
  error: string | null;
  startedAt: Date;
  endedAt: Date;
  exitCode: number | null;
  signal: string | null;
  state: FreehandStreamState;
  home: string;
  resumeId: string | undefined;
  /** The session's counters before a resumed run. */
  before: FreehandCounters | null;
  sessionId: string;
  model: string | null;
  sessionNotFound: boolean;
}): ExecutionResult {
  const { state } = input;
  const raw = state.result;
  const status = typeof raw?.["status"] === "string" ? raw["status"] : null;
  // The session says when a model call had no known price: its total is then only a part.
  const costKnown = !state.sessionId || readCounters(input.home, state.sessionId)?.["cost_known"] !== false;
  const used = freehandUsage(raw?.["usage"], input.before, { resumed: !!input.resumeId, costKnown });
  const summary = typeof raw?.["summary"] === "string" && raw["summary"].trim() ? raw["summary"] : null;
  return {
    outcome: input.outcome,
    // Freehand picks its own session id; the caller's stands only when the stream never started.
    sessionId: state.sessionId ?? input.sessionId,
    model: input.model ?? (typeof raw?.["model"] === "string" ? raw["model"] : null),
    startedAt: input.startedAt.toISOString(),
    endedAt: input.endedAt.toISOString(),
    durationMs: input.endedAt.getTime() - input.startedAt.getTime(),
    exitCode: input.exitCode,
    signal: input.signal,
    terminationReason:
      input.outcome === "cancelled"
        ? "cancelled"
        : status
          ? `result_${status}`
          : input.exitCode !== null
            ? `exit_${input.exitCode}`
            : null,
    error: input.error,
    // The summary of a finished run is its reply; of a stop, the reason (already the error).
    resultText: input.outcome === "completed" ? (summary ?? state.lastAssistantText) : state.lastAssistantText,
    numTurns: used.modelCalls,
    toolCalls: state.toolCalls,
    usage: used.usage,
    usageByModel: null,
    costUsd: used.costUsd,
    permissionDenials: 0, // nothing in Freehand denies a command
    deniedTools: [],
    contextExhausted: status === "context_full",
    sessionNotFound: input.sessionNotFound,
    failure: classifyFailure(
      {
        outcome: input.outcome,
        error: input.outcome === "failed" ? input.error : null,
        terminalReason: status,
        subtype: null,
        stopReason: status === "stopped_refusal" ? "refusal" : null,
        endedAt: input.endedAt,
      },
      FREEHAND_FAILURES,
    ),
    rawResult: raw,
    subagents: [],
  };
}

/**
 * The `freehand` binary, first match wins: the `FREEHAND_BIN` environment variable (the tests point
 * it at fake-freehand.js so the real CLI is never launched), then `freehand.binary`, then `freehand`
 * on the effective PATH. A path that does not exist is null.
 */
export function resolveFreehandBinary(configured: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env["FREEHAND_BIN"];
  if (override) return existsSync(override) ? override : null;
  if (configured) return existsSync(configured) ? configured : null;
  const name = process.platform === "win32" ? "freehand.exe" : "freehand";
  for (const dir of effectivePath(env["PATH"]).split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function freehandNotFound(configured: string | null): string {
  if (process.env["FREEHAND_BIN"]) return `Freehand CLI not found at FREEHAND_BIN (${process.env["FREEHAND_BIN"]})`;
  return configured
    ? `Freehand CLI not found at freehand.binary (${configured})`
    : "Freehand CLI not found on PATH; set freehand.binary in duskfleet.yaml";
}
