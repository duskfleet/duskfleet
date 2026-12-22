/**
 * RunManager ties everything together: validates input, creates the Run
 * record, launches the executor, tracks live processes, and writes results.
 *
 * It is deliberately the only place that mutates run status.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { agentDefinitionHash, projectAgentDefinitionHash } from "../config/agent-files.js";
import { loadConfig, skippedAgentError } from "../config/loader.js";
import { CLAUDE_PROJECT_AGENTS, projectAgentFile } from "../config/project-agent-folder.js";
import { sameDirectory } from "../config/project-files.js";
import { prepareSkillBundle } from "../config/skills.js";
import {
  type AgentDefinition,
  DEFAULT_HARNESS,
  type DuskFleetConfig,
  EFFORT_LEVELS,
  type EffortLevel,
  type ProjectDefinition,
} from "../config/types.js";
import {
  accountEnvFor,
  accountEnvRefusal,
  assertAgentAccount,
  baseUrlGuard,
  isEndpointAccount,
  isEndpointAgent,
} from "../execution/account-env.js";
import { mergeEnvPassthrough } from "../execution/child-env.js";
import {
  assertAgentFitsHarness,
  builtinHarnesses,
  effortRefusal,
  type HarnessCapabilities,
  type HarnessLookup,
  HarnessRegistry,
  harnessOf,
} from "../execution/harness.js";
import { type LogMetadata, logMetadata } from "../execution/log-caps.js";
import { mergeSubagent, needsRepair, sameSubagent, subagentsFromLog } from "../execution/log-replay.js";
import { mcpToolPrefix } from "../execution/mcp.js";
import { type SandboxSupport, sandboxSupport } from "../execution/sandbox.js";
import { mergeUsageByModel } from "../execution/stream-json.js";
import {
  type ExecutionEvent,
  type ExecutionHandle,
  type ExecutionRequest,
  type ExecutionResult,
  type Executor,
  type McpServerInfo,
  MIXED_MODEL,
  type SubagentRecord,
  type TokenUsage,
  type UsageByModel,
} from "../execution/types.js";
import { type CheckoutSnapshot, captureRunDiff, snapshotCheckout } from "../git/diff.js";
import {
  extractArtifacts,
  isPrCreateCommand,
  type PrCreateResult,
  type RunArtifact,
} from "../observability/artifacts.js";
import { costStatusOf } from "../observability/billing.js";
import {
  compareProjectAgent,
  continueRefusal,
  isBudgetExhausted,
  isResumable,
  isTerminal,
  LAST_EVENT_WRITE_MS,
  normalizeRunTitle,
  orphanedError,
  type ProjectAgentChange,
  type Run,
  type RunAgent,
  type RunKind,
  type RunPhase,
  type RunStatus,
  type RunSummary,
  reviewReasons,
} from "../observability/run.js";
import { parseHolder, processIdentity, scheduleProjectId } from "../scheduler/crud.js";
import { DEFAULT_GATE_BUDGET_USD } from "../scheduler/types.js";
import type { ColourRepository } from "../storage/colours.js";
import type { ListRunsFilter, RunPatch, RunRepository } from "../storage/runs.js";
import { logger } from "../util/log.js";
import {
  type Budget,
  BudgetError,
  type BudgetInput,
  type BudgetStatus,
  budgetLabel,
  budgetPauseReason,
  budgetRefusal,
  budgetStatuses,
  budgetStatusOf,
  type UnknownCostRun,
  unknownCostRuns,
  unknownCostRunsSince,
  validateBudgetInput,
} from "./budget.js";
import { BusyError } from "./busy.js";
import { DailyCapError, type DailyUsage, dailyCapReason, utcDayStart } from "./daily-cap.js";
import { validateProjectPath } from "./project-validation.js";
import { assertTransition } from "./run-state.js";
import { allowListedMcpMissing, summarizeToolInput } from "./tool-summary.js";

const log = logger("orchestration");

export interface StartRunInput {
  prompt: string;
  projectPath?: string;
  projectId?: string;
  agentId?: string;
  model?: string;
  /**
   * Overrides the agent's `effort:` for this run only (issue #497): one of EFFORT_LEVELS, refused
   * by field name on a harness without the `effort` capability. Stored as `runs.effort`.
   */
  effort?: EffortLevel;
  /** Set by the scheduler. */
  scheduleId?: string;
  /** Internal: continue the session of an earlier run instead of starting a new one (see resumeRun). */
  resume?: {
    fromRun: Run;
    budgetUsd: number;
    /** The field the budget came from when it was set explicitly (refused on a harness without hardBudgetUsd). */
    budgetField?: string;
  };
  /**
   * Internal: continue the session of `fromRun` (see continueRun) with this prompt. Only when the
   * agent, project path and agent hash all match the original run; otherwise a fresh session plus a note.
   */
  continueFrom?: Run;
  /** `gate` for a schedule's gate agent (no wrap-up reserve, cost counted apart). Default `run`. */
  kind?: RunKind;
  /**
   * Overrides the agent's max_budget_usd (gate runs; a gate without one gets DEFAULT_GATE_BUDGET_USD
   * on a harness that stops at a budget). Refused on a harness without hardBudgetUsd.
   */
  maxBudgetUsd?: number;
  /**
   * What the run is for (run_agent `title`, `run --title`, a schedule's title): trimmed, empty =
   * none, at most RUN_TITLE_MAX characters (`normalizeRunTitle`, checked before anything starts).
   */
  title?: string | null;
}

export interface ResumeRunInput {
  /** The run whose session to continue; it must have ended budget_exhausted or timed_out and not been resumed before. */
  runId: string;
  scheduleId?: string;
  /** Budget of the resumed run; defaults to the agent's resume_budget_usd, else its max_budget_usd. */
  budgetUsd?: number;
}

export interface ContinueRunInput {
  /** The run whose Claude session to continue (`continueRefusal` says which ones can be). */
  runId: string;
  /** The new task, sent into the continued session. */
  prompt: string;
  /** Default: the original run's agent. A different agent fails the match check: fresh session plus a note. */
  agentId?: string;
  /** Default: the original run's project. A different directory fails the match check. */
  projectId?: string;
  projectPath?: string;
  /** Default: the agent's model. */
  model?: string;
  /** Default: the agent's `effort:`. */
  effort?: EffortLevel;
  scheduleId?: string;
  /** The new run's title (see StartRunInput.title); not inherited from the original run. */
  title?: string | null;
}

/** What a resumed run is told. The session already holds the task and everything done so far. */
export function resumePrompt(reason: string): string {
  return (
    `Your previous session ended early (${reason}) before the task was finished. Continue from where you stopped: ` +
    "first check what was already done so you do not redo or undo it, then finish the task and record the outcome " +
    "where your instructions say. If it cannot be finished, record exactly where you stopped and why, then stop."
  );
}

export interface RunManagerOptions {
  /** Owner recorded on every run, `role@host:pid` (processIdentity); defaults to role `unknown`. */
  owner?: string;
  /** Whether Claude Code's sandbox can run on this host (`sandboxSupport`); tests replace it. */
  sandboxSupport?: () => SandboxSupport;
}

interface ActiveRun {
  handle: ExecutionHandle;
  /** The adapter of the agent's harness; a wrap-up pass or a fresh-session fallback goes through it too. */
  executor: Executor;
  /** The harness reports dollars; when false every pass's cost is stored as unknown (null), whatever the adapter returned. */
  reportsCostUsd: boolean;
  agentId: string;
  projectPath: string;
  /** The agent promised not to edit the project checkout: ignored by the per-project guard. */
  isolated: boolean;
  /** Allow-listed MCP entries, to compare with what actually mounted. */
  allowedTools: string[];
  mounted: McpServerInfo[];
  usedServers: Set<string>;
  /** The request of the main pass; the wrap-up pass is derived from it. */
  request: ExecutionRequest;
  /** Which process is running right now. */
  phase: RunPhase["phase"];
  /** Finished processes of this run, in order. */
  phases: RunPhase[];
  /** Dollars kept back for the wrap-up pass (0 = none). */
  reserveUsd: number;
  /** Result of the main pass while the wrap-up pass runs. */
  mainResult: ExecutionResult | null;
  /** cancel_run or shutdown() was called: never start a wrap-up pass after that, even if the main pass ended on its budget first. */
  cancelRequested: boolean;
  /** When the main pass was launched; the wrap-up pass only gets what is left of the run's timeout. */
  startedAtMs: number;
  /** The project checkout before the spawn (HEAD, dirty paths, worktrees); null when it is not a git checkout (no diff event then). */
  gitBase: CheckoutSnapshot | null;
  /** When `last_event_at` was last written (0 = never); throttled to LAST_EVENT_WRITE_MS. */
  lastEventWriteMs: number;
  /** Why the row could not be marked `running` after the spawn (the child was then stopped); null when it was. */
  startError: string | null;
  /** Results of the main session's `gh pr create` Bash calls (both passes): the run's PR artifacts. */
  prCreateResults: PrCreateResult[];
  /** Tool use ids of main-session `gh pr create` calls still waiting for their tool_result. */
  pendingPrCreates: Set<string>;
  /** The run whose session the main pass resumes (a continuation); cleared once it fell back to a fresh session. */
  continuedFromRunId: string | null;
}

/** What the wrap-up pass is told. It must not start new work; it must leave a trace of where the run stopped. */
export const WRAP_UP_PROMPT =
  "Your budget is exhausted. Do not start new work or call subagents. Record exactly where you stopped and why, " +
  "in the place your instructions say (ticket comment, PR comment, or final message), then stop.";

/**
 * The wrap-up pass is short by design: at most this, and never more than what is left of
 * the run's own timeout (the run as a whole never outlasts `timeout_minutes`).
 */
const WRAP_UP_TIMEOUT_MS = 10 * 60_000;
/** The longest delay `setTimeout` holds; Node turns a longer one into 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * How a run's budget is split: the main pass gets `main`, the wrap-up pass (only after
 * a budget exhaustion) gets `reserve`. Default reserve: 10% of the budget, at least $0.50,
 * never more than half of it. An explicit `wrap_up_reserve_usd` is capped the same way; 0 disables.
 */
export function budgetPlan(
  agent: Pick<AgentDefinition, "maxBudgetUsd" | "wrapUpReserveUsd">,
  config: Pick<DuskFleetConfig, "claude">,
): { total: number; main: number; reserve: number } {
  const total = agent.maxBudgetUsd ?? config.claude.defaultMaxBudgetUsd;
  const wanted = agent.wrapUpReserveUsd ?? Math.max(0.5, total * 0.1);
  const reserve = wanted <= 0 ? 0 : round(Math.min(wanted, total / 2));
  return { total, main: round(total - reserve), reserve };
}

/**
 * The per-run dollar cap and wrap-up reserve an agent shows (list_agents, the dashboard), or null for
 * both when its harness cannot stop a run at a budget (#559) or it runs on an endpoint account (#667):
 * a cap nothing enforces is never shown. An unknown harness is left to `harnessRefusal`; it shows the
 * plan, as a Claude agent does.
 */
export function agentBudget(
  agent: Pick<AgentDefinition, "maxBudgetUsd" | "wrapUpReserveUsd" | "harness" | "account">,
  config: Pick<DuskFleetConfig, "claude" | "accounts">,
  harnesses: HarnessLookup = builtinHarnesses,
): { maxBudgetUsd: number | null; wrapUpReserveUsd: number | null } {
  const name = harnessOf(agent);
  const caps = harnesses(name) ?? builtinHarnesses(name);
  if ((caps && !caps.hardBudgetUsd) || isEndpointAgent(agent, config.accounts))
    return { maxBudgetUsd: null, wrapUpReserveUsd: null };
  const plan = budgetPlan(agent, config);
  return { maxBudgetUsd: plan.total, wrapUpReserveUsd: plan.reserve };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Event payload for a subagent start/end: enough to read the timeline without the row. */
function summarizeSubagent(s: SubagentRecord) {
  return {
    subagentType: s.subagentType,
    description: s.description,
    parentAgentId: s.parentAgentId,
    status: s.status,
    model: s.model,
    toolCalls: s.toolCalls,
    durationMs: s.durationMs,
  };
}

/** A stored `runs.effort` as an EffortLevel; anything else (NULL, an unknown value) = none. */
function storedEffort(value: string | null | undefined): EffortLevel | undefined {
  return value && (EFFORT_LEVELS as readonly string[]).includes(value) ? (value as EffortLevel) : undefined;
}

/** A path separator, a leading ~ or a drive letter: anything else given as a project path is a project id. */
function looksLikePath(value: string): boolean {
  return /[\\/]/.test(value) || value.startsWith("~") || /^[A-Za-z]:/.test(value);
}

export class RunManager {
  private readonly active = new Map<string, ActiveRun>();

  private _config: DuskFleetConfig;
  private _configReloadError: string | null = null;

  /** This process as `role@host:pid`, recorded as the owner of every run it starts. */
  readonly owner: string;

  /** Asked before every run of a `sandbox: true` agent: a host without the sandbox refuses it. */
  private readonly sandboxSupport: () => SandboxSupport;

  /** The executors this manager can spawn, by harness name (one adapter per agent CLI). */
  readonly harnesses: HarnessRegistry;

  /** The default harness's executor (Claude Code); kept for callers from before the registry. */
  get executor(): Executor | undefined {
    return this.harnesses.get(DEFAULT_HARNESS);
  }

  /**
   * `executors`: one executor (taken as its own harness, `claude` when it names none), a list of
   * them, or a ready registry. Each run goes through the executor of its agent's harness.
   */
  constructor(
    config: DuskFleetConfig,
    private readonly runs: RunRepository,
    executors: Executor | readonly Executor[] | HarnessRegistry,
    options: RunManagerOptions = {},
  ) {
    // A test that never starts a run may pass no executor at all: an empty registry then.
    this.harnesses = executors instanceof HarnessRegistry ? executors : new HarnessRegistry(executors ?? []);
    this._config = config;
    this.syncEventCap();
    this.owner = options.owner ?? processIdentity();
    this.sandboxSupport = options.sandboxSupport ?? (() => sandboxSupport());
  }

  /** claude.max_event_bytes follows the config (a test may build the manager without a repository). */
  private syncEventCap(): void {
    if (this.runs) this.runs.maxEventBytes = this._config.claude.maxEventBytes;
  }

  /** Current configuration. Call reloadConfig() first when freshness matters. */
  get config(): DuskFleetConfig {
    return this._config;
  }

  /**
   * Re-read config/ from disk so edits to agents, projects and duskfleet.yaml
   * apply without restarting the host process (Claude Desktop keeps the MCP
   * server alive for hours). On a parse error the previous config is kept and
   * the error is logged; a broken file must not take running agents down.
   * The error stays in `configReloadError` until a reload succeeds, so a check that must fail
   * closed (command gates) does not trust the kept, possibly stale, config.
   */
  reloadConfig(): DuskFleetConfig {
    try {
      this._config = loadConfig(this._config.configDir);
      this.syncEventCap();
      this._configReloadError = null;
    } catch (err) {
      this._configReloadError = err instanceof Error ? err.message : String(err);
      log.warn("config reload failed; keeping previous config", { err: this._configReloadError });
    }
    return this._config;
  }

  /** The error of the last reloadConfig() when it failed (the config in memory is stale), else null. */
  get configReloadError(): string | null {
    return this._configReloadError;
  }

  /** How the given runs ended (status, review reasons, cost), in one query: what a schedule row shows. */
  summaries(ids: string[]): RunSummary[] {
    return this.runs.summaries(ids);
  }

  /**
   * Mark `running` and `pending` runs whose owning process is gone as failed. Called at
   * startup and by the scheduler lease holder. Several Duskfleet processes share the
   * database (serve, one MCP server per host session, CLI), so a run owned by a live
   * process, or by another host, is left alone. A `pending` row of a dead owner is a run
   * whose process died between the insert and the spawn: it never started, nothing else
   * would ever end it.
   */
  recoverOrphans(): number {
    return this.recoverOrphanRuns().length;
  }

  /** `recoverOrphans`, returning the rows it failed as they were before (status `running` or `pending`). */
  recoverOrphanRuns(): Run[] {
    const orphans = [...this.runs.listByStatus("running"), ...this.runs.listByStatus("pending")].filter((run) =>
      this.ownerIsGone(run),
    );
    const recovered: Run[] = [];
    for (const run of orphans) {
      assertTransition(run.status, "failed");
      // Compare-and-set: a starting process and the lease holder may sweep the same row.
      const patch = {
        status: "failed" as const,
        endedAt: new Date().toISOString(),
        error: orphanedError(run.owner),
      };
      // Not through transition(): the write must stay a compare-and-set, so the reasons are computed here.
      const won = this.runs.updateIfStatus(run.id, run.status, {
        ...patch,
        reviewReasons: reviewReasons({ ...run, ...patch }),
        costStatus: costStatusOf(run),
      });
      if (!won) continue;
      this.runs.addEvent(run.id, "status_change", { from: run.status, to: "failed" });
      recovered.push(run);
    }
    if (recovered.length) {
      const pending = recovered.filter((run) => run.status === "pending").length;
      log.warn(
        `marked ${recovered.length} orphaned run(s) as failed${pending ? ` (${pending} still pending: never started)` : ""}`,
      );
    }
    return recovered;
  }

  /**
   * Gone = no owner recorded and older than any run may live (see `legacyRunIsOver`), an
   * owner on this host without a usable pid or whose pid is not alive, or this very
   * process without the run in memory (only after pid reuse).
   */
  private ownerIsGone(run: Run): boolean {
    if (run.owner === null) return this.legacyRunIsOver(run);
    const owner = parseHolder(run.owner);
    const self = parseHolder(this.owner);
    if (owner.host !== self.host) return false;
    // pid 0 / negative would signal a process group and always "succeed".
    if (owner.pid === null || !Number.isInteger(owner.pid) || owner.pid <= 0) return true;
    if (owner.pid === self.pid) return !this.active.has(run.id);
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (err) {
      // EPERM: alive, owned by another user. Only ESRCH proves it is gone.
      return (err as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  /**
   * A row without owner comes from a build before run ownership, either from before the
   * upgrade or from a process still running that old build (a `serve` not restarted after
   * `npm run build`), whose run may be alive. It is over only once it started longer ago
   * than the longest configured timeout plus a minute: the executor kills a run at its
   * timeout, so nothing that old can still be running.
   */
  private legacyRunIsOver(run: Run): boolean {
    const started = Date.parse(run.startedAt ?? run.createdAt);
    if (Number.isNaN(started)) return true;
    let longest = this.config.claude.defaultTimeoutMinutes;
    for (const agent of this.config.agents.values()) longest = Math.max(longest, agent.timeoutMinutes ?? 0);
    return Date.now() - started > (longest + 1) * 60_000;
  }

  activeCount(): number {
    return this.active.size;
  }

  getRun(id: string): Run | null {
    return this.runs.get(id);
  }

  /** Run ids starting with `prefix`, newest first, at most two: one = the run, two = ambiguous. */
  runIdsWithPrefix(prefix: string): string[] {
    return this.runs.idsWithPrefix(prefix, 2);
  }

  listRuns(filter: ListRunsFilter): Run[] {
    return this.runs.list(filter);
  }

  events(runId: string) {
    return this.runs.events(runId);
  }

  /** What the run changed in its git checkout (the `diff` event), or null. A pure read. */
  diff(runId: string) {
    return this.runs.diff(runId);
  }

  /** What the run produced (`run_artifacts`: today the PRs it opened). A pure read. */
  artifacts(runId: string): RunArtifact[] {
    return this.runs.listArtifacts(runId);
  }

  /** Subagent invocations recorded for a run (see RunAgent). A pure read. */
  agents(runId: string): RunAgent[] {
    return this.runs.agents(runId);
  }

  /**
   * One-shot backfill (CLI `repair-subagents`): subagent rows of finished runs that miss type,
   * brief, report or duration, still hold the raw hand-back frame, or were never closed, are
   * completed from the run's jsonl log with the current parser. Only terminal runs (status read
   * from the DB, so a run another process is still writing is never touched); a row is written
   * only when the merge changes it and the stored row is unchanged since it was read, so
   * re-running settles. A row still open after reading the log belongs to a run that ended
   * without closing it (orphan, crash) and becomes `interrupted`; with no log, it is left alone.
   */
  async repairSubagents(): Promise<{ runsChecked: number; rowsRepaired: number }> {
    let runsChecked = 0;
    let rowsRepaired = 0;
    for (const runId of this.runs.finishedRunIdsWithAgents()) {
      const run = this.runs.get(runId);
      if (!run || !isTerminal(run.status)) continue;
      const rows = this.runs.agents(runId).filter(needsRepair);
      if (!rows.length) continue;
      runsChecked += 1;
      const records = await subagentsFromLog(run.logPath);
      const fromLog = new Map((records ?? []).map((s) => [s.agentId, s]));
      // The replay awaited: re-read, and update only rows nobody wrote in the meantime.
      const current = new Map(this.runs.agents(runId).map((r) => [r.agentId, r]));
      for (const row of rows) {
        const now = current.get(row.agentId);
        if (!now || !sameSubagent(now, row)) continue;
        const { runId: _r, definitionHash, ...stored } = row;
        const merged = mergeSubagent(stored, fromLog.get(row.agentId));
        // Still open after reading the log: the run ended without closing it. With no log read
        // (missing or empty) nothing says so, and the row is left as it is.
        if (merged.status === "running" && records !== null) merged.status = "interrupted";
        // Closed, but the log gave no end time (no timestamp on the closing line): the run's end bounds it.
        if (merged.status !== "running") merged.endedAt ??= run.endedAt ?? new Date().toISOString();
        if (sameSubagent(stored, merged)) continue;
        this.runs.upsertAgent(runId, merged, definitionHash);
        rowsRepaired += 1;
      }
    }
    return { runsChecked, rowsRepaired };
  }

  /** The run that resumed `runId` (on_failure: resume_once), if any. */
  resumedBy(runId: string): Run | null {
    return this.runs.resumedBy(runId);
  }

  /** id → id of the resuming run, for the ids that have one (list views). */
  resumedByMany(ids: string[]): Map<string, string> {
    return this.runs.resumedByMany(ids);
  }

  /** Add a note to a run's timeline (the scheduler explains a fresh start after a refused resume). */
  note(runId: string, message: string): void {
    this.runs.addEvent(runId, "note", { message });
  }

  /**
   * Creates and launches a run. Returns as soon as the process has been
   * spawned; completion is observed via getRun()/waitForRun().
   */
  async startRun(input: StartRunInput): Promise<Run> {
    this.reloadConfig();
    const { agent, projectPath, projectId, project } = this.resolveTarget(input);
    const prompt = input.prompt?.trim();
    if (!prompt) throw new Error("prompt is empty");
    const title = normalizeRunTitle(input.title);
    // One run path, one adapter per harness: an unknown harness, or a field the harness cannot
    // honour, is refused here (no row, no spawn), as it was at create time.
    const harness = harnessOf(agent);
    assertAgentFitsHarness(agent, this.harnesses.lookup, project);
    // The named account (issue #481): unknown, of another harness, or one the harness cannot honour = refused.
    assertAgentAccount(agent, this.config.accounts, this.harnesses.lookup);
    const account = agent.account ?? null;
    // An account whose `env` credential is not set would run on the default login (#646): refused.
    const accountDef = account ? this.config.accounts?.get(account) : undefined;
    const missingCredential = accountDef ? accountEnvRefusal(accountDef) : null;
    if (missingCredential) throw new Error(`agent "${agent.id}": ${missingCredential}`);
    // An effort for this run only is refused like the agent's own effort: never dropped.
    const effortError = effortRefusal(
      input.effort,
      input.kind === "gate" ? "gate.agent.effort" : "effort",
      agent,
      this.harnesses.lookup,
    );
    if (effortError) throw new Error(effortError);
    const executor = this.harnesses.get(harness) as Executor;
    // An endpoint account (issue #667) runs on a local model server: nobody pays, so the run gets no
    // dollar cap, no wrap-up reserve and no reported cost, whatever the harness could do elsewhere.
    const endpoint = isEndpointAccount(accountDef) ? accountDef : null;
    const harnessCaps = this.harnesses.capabilities(harness) as HarnessCapabilities;
    const caps: HarnessCapabilities = endpoint
      ? { ...harnessCaps, hardBudgetUsd: false, reportsCostUsd: false }
      : harnessCaps;
    if (endpoint && (agent.inheritMcp || project?.inheritMcp))
      throw new Error(
        `agent "${agent.id}": inherit_mcp${agent.inheritMcp ? "" : ` (set by project ${project?.id})`} is not supported on endpoint account "${endpoint.id}" (${endpoint.baseUrl}): Claude Code disables the claude.ai connectors when an auth token is set`,
      );
    if (endpoint && !(input.model?.trim() || agent.model?.trim()))
      throw new Error(
        `agent "${agent.id}": model is required on endpoint account "${endpoint.id}" (${endpoint.baseUrl}): a local model server has no default model`,
      );
    if (input.resume && !caps.resumeSession)
      throw new Error(`agent "${agent.id}": resuming a session is not supported by harness ${harness}`);
    // A session belongs to the harness that created it: never hand it to another one.
    const resumeHarness = input.resume ? (input.resume.fromRun.harness ?? DEFAULT_HARNESS) : null;
    if (resumeHarness && resumeHarness !== harness)
      throw new Error(
        `run ${input.resume?.fromRun.id} cannot be resumed: it ran on harness ${resumeHarness}, agent "${agent.id}" now uses harness ${harness}; start a new run instead`,
      );
    // A session lives in its account's login directory: never resumed under another account.
    if (input.resume && (input.resume.fromRun.account ?? null) !== account)
      throw new Error(
        `run ${input.resume.fromRun.id} cannot be resumed: it ran on ${accountLabel(input.resume.fromRun.account ?? null)}, agent "${agent.id}" now uses ${accountLabel(account)}; start a new run instead`,
      );
    // A budget given for this run only (a gate's budget_usd, a resume budget) is refused like the
    // agent's own max_budget_usd when the harness cannot stop itself at it: never dropped silently.
    if (!caps.hardBudgetUsd) {
      const field =
        input.maxBudgetUsd !== undefined
          ? input.kind === "gate"
            ? "gate.agent.budget_usd"
            : "max_budget_usd"
          : (input.resume?.budgetField ?? null);
      if (field)
        throw new Error(
          endpoint
            ? `agent "${agent.id}": ${field} is not supported on endpoint account "${endpoint.id}" (${endpoint.baseUrl}): a local run costs nothing`
            : `agent "${agent.id}": ${field} is not supported by harness ${harness} (it cannot stop a run at a dollar budget)`,
        );
    }
    if (agent.sandbox) {
      // Never run a sandboxed agent unsandboxed: no row, no spawn, a clear reason.
      const support = this.sandboxSupport();
      if (!support.available) {
        throw new Error(
          `agent "${agent.id}" sets sandbox: true, but Claude Code's sandbox is not available on this host (${support.detail}); the run was refused, not started unsandboxed`,
        );
      }
    }

    const busy = this.capacityError(agent, projectPath);
    if (busy) throw new BusyError(busy);
    const capped = this.dailyCapError(agent);
    if (capped) throw new DailyCapError(capped);
    const overBudget = this.budgetError(agent, projectId, projectPath);
    if (overBudget) throw new BudgetError(overBudget);

    const runId = randomUUID();
    const resume = input.resume ?? null;
    if (resume && input.continueFrom) throw new Error("resume and continueFrom are mutually exclusive");
    // Where the harness reads a link's project agent (`.claude/agents`, `.github/agents`): the adapter says.
    const agentFolder = caps.projectAgentFolder ?? CLAUDE_PROJECT_AGENTS;
    const agentHash = agentDefinitionHash(agent, projectPath, agentFolder);
    // A continuation resumes the earlier session only when it is the same agent, in the same
    // directory, with the same definition; anything else starts a fresh session (noted below).
    const continueFrom = input.continueFrom ?? null;
    const notContinued = continueFrom
      ? caps.resumeSession
        ? (continueRefusal(continueFrom) ?? continueMismatch(continueFrom, agent.id, projectPath, agentHash, account))
        : `harness ${harness} cannot continue a session`
      : null;
    const continued = continueFrom && !notContinued ? continueFrom : null;
    // A resumed run continues the earlier run's session under its own run id and log.
    const sessionId = resume?.fromRun.claudeSessionId ?? continued?.claudeSessionId ?? randomUUID();
    // An empty or blank model is not an override (#604): `??` would keep `""`, the executor would
    // drop the falsy value and the child would run on the CLI default instead of the agent's model.
    const requestedModel = input.model?.trim() || null;
    const model = requestedModel ?? agent.model;
    const timeoutMinutes = agent.timeoutMinutes ?? this.config.claude.defaultTimeoutMinutes;
    const kind: RunKind = input.kind ?? "run";
    const runBudgetUsd =
      input.maxBudgetUsd ?? (kind === "gate" && caps.hardBudgetUsd ? DEFAULT_GATE_BUDGET_USD : undefined);
    const budgetAgent = resume
      ? { ...agent, maxBudgetUsd: resume.budgetUsd }
      : runBudgetUsd !== undefined
        ? { ...agent, maxBudgetUsd: runBudgetUsd }
        : agent;
    // A gate is a quick yes/no: no reserve, no wrap-up pass. Neither for a harness that does not stop
    // itself at a budget: it never ends budget_exhausted, so nothing would ever use the reserve.
    const noReserve = kind === "gate" || !caps.hardBudgetUsd;
    const budget = budgetPlan(noReserve ? { ...budgetAgent, wrapUpReserveUsd: 0 } : budgetAgent, this.config);
    const logPath = path.join(this.config.dataDir, "logs", `${runId}.jsonl`);

    const request: ExecutionRequest = {
      cwd: projectPath,
      prompt,
      sessionId,
      permissionMode: agent.permissionMode,
      agentId: agent.id,
      timeoutMs: timeoutMinutes * 60_000,
      logPath,
      maxLogBytes: this.config.claude.maxLogBytes,
    };
    if (caps.hardBudgetUsd) request.maxBudgetUsd = budget.main;
    if (resume || continued) request.resumeSessionId = sessionId;
    if (model) request.model = model;
    if (agent.allowedTools) request.allowedTools = agent.allowedTools;
    if (agent.disallowedTools) request.disallowedTools = agent.disallowedTools;
    const effort = input.effort ?? agent.effort;
    if (effort) request.effort = effort;
    if (agent.systemPrompt) request.appendSystemPrompt = agent.systemPrompt;
    if (agent.inheritMcp || project?.inheritMcp) request.inheritMcp = true;
    if (agent.claudeAgent) request.claudeAgent = agent.claudeAgent;
    const addDirs = [...new Set([...(project?.addDirs ?? []), ...(agent.addDirs ?? [])])];
    // Declared skills: a content-addressed bundle under data/skill-bundles/, one more --add-dir.
    // A skill deleted since the agent was written is skipped with a note, never a refused run.
    const skillNotes: string[] = [];
    const bundle = agent.skills?.length ? prepareSkillBundle(this.config, agent.skills) : null;
    if (agent.skills?.length) {
      const missing = bundle ? bundle.missing : [...new Set(agent.skills)].sort();
      if (missing.length)
        skillNotes.push(
          `skill${missing.length > 1 ? "s" : ""} ${missing.join(", ")} not found in data/skills or config/skills; the run starts without ${missing.length > 1 ? "them" : "it"}`,
        );
    }
    if (bundle) addDirs.push(bundle.dir);
    if (addDirs.length) request.addDirs = addDirs;
    // An account's `env` names reach this run only, through the same allow-list path (issue #481).
    const listed = mergeEnvPassthrough(this.config.claude.envPassthrough, agent.envPassthrough);
    const accountEnv = accountDef ? accountEnvFor(accountDef, caps, listed) : undefined;
    const envPassthrough = mergeEnvPassthrough(listed, accountEnv?.passthrough);
    if (envPassthrough.length) request.envPassthrough = envPassthrough;
    // No account: an inherited base URL never redirects the run unless a passthrough list names it (#667).
    const runEnv = accountEnv ?? baseUrlGuard(caps, envPassthrough);
    if (runEnv) request.accountEnv = runEnv;
    if (endpoint) request.endpoint = { account: endpoint.id, baseUrl: endpoint.baseUrl };
    if (agent.sandbox) {
      request.sandbox = { allowedDomains: agent.sandboxAllowedDomains ?? [] };
      if (agent.sandboxWeakerNetworkIsolation) request.sandbox.weakerNetworkIsolation = true;
    }
    // Codex's network opt-in (#488); the harness check above refused it anywhere it cannot be honoured.
    if (agent.codexNetwork) request.network = true;
    // The adapter's own pre-flight (Claude: the link's project agent, MCP servers, shadowed skills).
    if (executor.prepare) {
      try {
        const prepared = executor.prepare(request, { skills: bundle ? bundle.skills.map((s) => s.name) : [] });
        skillNotes.push(...prepared.notes);
      } catch (err) {
        throw new Error(`agent "${agent.id}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The persona of a link on its own (it lives in the project, a pull can change it): no harness
    // named here, the request's claudeAgent says whether there is one.
    const projectAgentHash = request.claudeAgent
      ? projectAgentDefinitionHash(projectPath, request.claudeAgent, agentFolder)
      : null;

    // Record the run (with the exact command) *before* launching it.
    const run: Run = {
      id: runId,
      agentId: agent.id,
      projectPath,
      projectId,
      prompt,
      title,
      modelRequested: requestedModel,
      modelUsed: null,
      // What the execution request carries, so a resumed or continued run records what it passed.
      effort: request.effort ?? null,
      status: "pending",
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      durationMs: null,
      claudeSessionId: sessionId,
      permissionMode: agent.permissionMode,
      command: { binary: executor.binary, argv: [], cwd: projectPath },
      exitCode: null,
      terminationReason: null,
      error: null,
      resultText: null,
      numTurns: null,
      toolCalls: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      usageByModel: null,
      costUsd: null,
      permissionDenials: null,
      deniedTools: [],
      mcp: { mounted: [], used: [], allowListedMissing: [] },
      humanIntervention: false,
      contextExhausted: false,
      errorCode: null,
      errorFamily: null,
      errorDetail: null,
      retries: resume ? resume.fromRun.retries + 1 : 0,
      logPath,
      rawResultJson: null,
      scheduleId: input.scheduleId ?? null,
      owner: this.owner,
      phases: [],
      reviewReasons: [],
      resumedFromRunId: resume?.fromRun.id ?? null,
      kind,
      // An endpoint run is billed to nobody from the start: budgets never count it at a stand-in (#667).
      billingType: endpoint ? "local" : null,
      // The whole cap this run may spend (main pass plus reserve): a budget's stand-in while its cost is unknown.
      // None on an endpoint run (#667): there is no dollar cap and nothing to stand in for.
      maxBudgetUsd: endpoint ? null : budget.total,
      agentHash,
      projectAgentHash,
      claudeCodeVersion: null,
      lastEventAt: null,
      continuedFromRunId: continued?.id ?? null,
      skillsBundle: bundle?.id ?? null,
      harness,
      account,
    };

    // Insert first so that events emitted by the executor always find the row. For a resume the
    // insert is also the claim: resumed_from_run_id is unique (migration 8), so when two processes
    // race to resume the same run (a tick and run_schedule_now), the second insert fails here.
    try {
      this.runs.insert(run);
    } catch (err) {
      if (resume && /UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
        const other = this.runs.resumedBy(resume.fromRun.id);
        throw new Error(
          `run ${resume.fromRun.id} was already resumed once by run ${other?.id ?? "(unknown)"}; a second failure is final`,
        );
      }
      throw err;
    }
    this.runs.addEvent(runId, "status_change", { from: null, to: "pending" });
    if (bundle)
      this.runs.addEvent(runId, "note", {
        message: `skills ${bundle.skills.map((s) => s.name).join(", ")} available from bundle ${bundle.id}`,
        skillsBundle: bundle.id,
      });
    for (const message of skillNotes) this.runs.addEvent(runId, "note", { message });
    // A notice, never a block: the persona file changed since the schedule's previous run.
    const personaChange = this.projectAgentChange(run);
    if (personaChange?.changed)
      this.runs.addEvent(runId, "note", {
        message: `project agent file ${projectAgentFile(agentFolder, request.claudeAgent)} changed since the previous run of this schedule (${personaChange.previousRunId}): ${personaChange.previousHash} -> ${personaChange.hash}`,
        projectAgentChange: personaChange,
      });
    if (resume) {
      this.runs.addEvent(runId, "note", {
        message: `resumes run ${resume.fromRun.id} (${resume.fromRun.status}, ${resume.fromRun.terminationReason ?? "no termination reason"}) with a ${budget.total} USD budget`,
        resumedFromRunId: resume.fromRun.id,
      });
    }
    if (continued) {
      this.runs.addEvent(runId, "note", {
        message: `continues the session of run ${continued.id} (${continued.status})`,
        continuedFromRunId: continued.id,
      });
    } else if (continueFrom) {
      this.runs.addEvent(runId, "note", {
        message: `started a fresh session: the session of run ${continueFrom.id} is not continued (${notContinued})`,
        notContinuedFromRunId: continueFrom.id,
      });
    }

    // What the checkout looked like before the agent touched it; the diff event compares with it.
    // A snapshot that throws must not cost the run: no diff event then, as for a non-repository.
    let gitBase: CheckoutSnapshot | null = null;
    try {
      gitBase = snapshotCheckout(projectPath);
    } catch (err) {
      log.warn("git snapshot failed", { runId, err: err instanceof Error ? err.message : String(err) });
    }
    let handle: ExecutionHandle;
    try {
      handle = executor.execute(request, (event) => this.onEvent(runId, event));
    } catch (err) {
      // e.g. bypassPermissions requested while disabled, or binary missing
      const message = err instanceof Error ? err.message : String(err);
      // Nothing was launched, so the cost is known: 0. Budgets count every other run without a
      // cost at a stand-in (storage/budgets.ts unknownCostSince), started_at or not.
      this.transition(run, "failed", { endedAt: new Date().toISOString(), error: message, costUsd: 0 });
      if (resume) {
        // Nothing ran: give the claim back so the one retry is not used up by a spawn failure.
        this.runs.releaseResumeClaim(runId);
        this.runs.addEvent(runId, "note", {
          message: `resume of run ${resume.fromRun.id} did not start; the retry is still available`,
        });
      }
      throw err;
    }
    if (resume)
      this.runs.addEvent(resume.fromRun.id, "note", { message: `resumed by run ${runId}`, resumedByRunId: runId });
    if (continued)
      this.runs.addEvent(continued.id, "note", { message: `continued by run ${runId}`, continuedByRunId: runId });

    this.active.set(runId, {
      handle,
      executor,
      reportsCostUsd: caps.reportsCostUsd,
      agentId: agent.id,
      projectPath,
      isolated: agent.isolated === true,
      allowedTools: agent.allowedTools ?? [],
      mounted: [],
      usedServers: new Set(),
      request,
      phase: "main",
      phases: [],
      reserveUsd: budget.reserve,
      mainResult: null,
      cancelRequested: false,
      startedAtMs: Date.now(),
      gitBase,
      lastEventWriteMs: 0,
      startError: null,
      prCreateResults: [],
      pendingPrCreates: new Set(),
      continuedFromRunId: continued?.id ?? null,
    });
    // Listen for the end before anything else can throw: a child nobody listens to runs to its
    // result and leaves the row open forever, invisible to the orphan sweep (its owner is alive).
    void handle.done.then((result) => this.onPhaseFinished(runId, result));
    try {
      this.transition(run, "running", {
        startedAt: new Date().toISOString(),
        command: handle.command,
        billingType: endpoint ? "local" : (handle.billingType ?? null),
      });
    } catch (err) {
      // The child is up but the row could not be marked running (a locked database, typically).
      // Stop the child: the completion path closes the row (pending -> failed, with this reason)
      // and the caller learns the run did not start.
      const message = err instanceof Error ? err.message : String(err);
      const active = this.active.get(runId);
      if (active) {
        active.startError = message;
        active.cancelRequested = true;
      }
      handle.cancel();
      log.error("run spawned but could not be marked running; stopping it", { runId, pid: handle.pid, err: message });
      throw err;
    }
    log.info("run started", {
      runId,
      agent: agent.id,
      cwd: projectPath,
      pid: handle.pid,
      model: model ?? "(default)",
      // A harness that cannot stop at a budget gets none (#559): no cap is printed that nothing enforces.
      budgetUsd: caps.hardBudgetUsd ? budget.main : null,
      reserveUsd: caps.hardBudgetUsd ? budget.reserve : null,
    });

    return this.runs.get(runId)!;
  }

  /**
   * Start a run that continues the session of a run that ended `budget_exhausted` or
   * `timed_out` (`on_failure: resume_once`). Same agent, project and envelope; the prompt
   * says to pick up where it stopped. Refused when the run cannot be resumed or already was:
   * a resume is tried once, a second failure is final.
   */
  async resumeRun(input: ResumeRunInput): Promise<Run> {
    const fromRun = this.runs.get(input.runId);
    if (!fromRun) throw new Error(`run not found: ${input.runId}`);
    if (!isResumable(fromRun)) {
      throw new Error(
        `run ${fromRun.id} cannot be resumed: it is ${fromRun.status}${fromRun.terminationReason ? ` (${fromRun.terminationReason})` : ""}; only budget_exhausted and timed_out runs with a session are`,
      );
    }
    if (fromRun.resumedFromRunId) {
      throw new Error(
        `run ${fromRun.id} is itself a resume of run ${fromRun.resumedFromRunId}; a resume is tried once, a second failure is final`,
      );
    }
    const already = this.runs.resumedBy(fromRun.id);
    if (already)
      throw new Error(
        `run ${fromRun.id} was already resumed once by run ${already.id} (${already.status}); a second failure is final`,
      );
    this.reloadConfig();
    const agent = this.resolveAgent(fromRun.agentId);
    const budgetUsd =
      input.budgetUsd ?? agent.resumeBudgetUsd ?? agent.maxBudgetUsd ?? this.config.claude.defaultMaxBudgetUsd;
    // Named when set explicitly: startRun refuses it on a harness that cannot stop at a budget.
    const budgetField =
      input.budgetUsd !== undefined
        ? "budget_usd (resume budget)"
        : agent.resumeBudgetUsd !== undefined
          ? "resume_budget_usd"
          : undefined;
    const resume: NonNullable<StartRunInput["resume"]> = { fromRun, budgetUsd };
    if (budgetField) resume.budgetField = budgetField;
    const reason = fromRun.status === "timed_out" ? "timed out" : "budget exhausted";
    // The original run's project: by id when it had one (the registry path may be a symlink of the resolved one).
    const startInput: StartRunInput = fromRun.projectId
      ? {
          prompt: resumePrompt(reason),
          agentId: fromRun.agentId,
          projectId: fromRun.projectId,
          resume,
        }
      : {
          prompt: resumePrompt(reason),
          agentId: fromRun.agentId,
          projectPath: fromRun.projectPath,
          resume,
        };
    if (fromRun.modelRequested) startInput.model = fromRun.modelRequested;
    // The retry continues the same task with the effort the original run was started with.
    const effort = storedEffort(fromRun.effort);
    if (effort) startInput.effort = effort;
    if (input.scheduleId) startInput.scheduleId = input.scheduleId;
    // The retry of the same task keeps the original run's title.
    if (fromRun.title) startInput.title = fromRun.title;
    return this.startRun(startInput);
  }

  /**
   * Start a run that continues the Claude session of an ended run (`run_agent { resume_run_id }`)
   * with a new prompt. Refused for a run that cannot be continued (`continueRefusal`: not ended,
   * cancelled, context exhausted, no session). Defaults to the original run's agent, project and
   * requested model; when agent, project path or agent hash differ from the original run the
   * session is not resumed: a fresh session plus a note. Not a retry: `retries` stays 0 and
   * `on_failure: resume_once` is untouched.
   */
  async continueRun(input: ContinueRunInput): Promise<Run> {
    const fromRun = this.runs.get(input.runId);
    if (!fromRun) throw new Error(`run not found: ${input.runId}`);
    const refusal = continueRefusal(fromRun);
    if (refusal) throw new Error(`cannot continue: ${refusal}`);
    const start: StartRunInput = {
      prompt: input.prompt,
      agentId: input.agentId ?? fromRun.agentId,
      continueFrom: fromRun,
    };
    if (input.projectId) start.projectId = input.projectId;
    else if (input.projectPath) start.projectPath = input.projectPath;
    // The original run's project: by id when it had one (the registry path may be a symlink of the resolved one).
    else if (fromRun.projectId) start.projectId = fromRun.projectId;
    else start.projectPath = fromRun.projectPath;
    const model = input.model?.trim() || fromRun.modelRequested;
    if (model) start.model = model;
    // A new task: the effort given for it, else the agent's (runs.effort cannot tell an override
    // from the agent's own value, so the original run's is not carried over).
    if (input.effort) start.effort = input.effort;
    if (input.scheduleId) start.scheduleId = input.scheduleId;
    if (input.title != null) start.title = input.title;
    return this.startRun(start);
  }

  /** The schedule's most recent ended run (not a gate), whatever its outcome: what `continue: true` continues. */
  lastEndedRunOfSchedule(scheduleId: string): Run | null {
    return this.runs.lastEndedRunOfSchedule(scheduleId);
  }

  /** The runs that continued `runId`'s session, oldest first. */
  continuedBy(runId: string): Run[] {
    return this.runs.continuedBy(runId);
  }

  /**
   * A scheduled link run's project agent file against the schedule's previous run (issue #463),
   * or null when there is nothing to compare. A pure read; what `get_run` and `run-info` show.
   */
  projectAgentChange(run: Run): ProjectAgentChange | null {
    if (!run.scheduleId || run.kind === "gate" || !run.projectAgentHash) return null;
    return compareProjectAgent(run.projectAgentHash, this.runs.previousRunOfSchedule(run.scheduleId, run));
  }

  cancelRun(id: string): Run {
    const run = this.runs.get(id);
    if (!run) throw new Error(`run not found: ${id}`);
    if (isTerminal(run.status)) return run;
    const active = this.active.get(id);
    if (active) {
      active.cancelRequested = true;
      active.handle.cancel(); // completion path will record `cancelled`
      this.runs.addEvent(id, "note", { message: "cancel requested" });
      return run;
    }
    // Another live Duskfleet process owns the claude child; writing `cancelled` here would
    // leave it running. It has to be cancelled through that process.
    if (!this.ownerIsGone(run)) {
      throw new Error(
        `run ${id} is owned by ${run.owner ?? "(unrecorded: an older Duskfleet build)"}, another live Duskfleet process; cancel it from there (or stop that process).`,
      );
    }
    // Not active and its owner is gone (orphan) – close it out directly
    this.transition(run, "cancelled", { endedAt: new Date().toISOString() });
    return this.runs.get(id)!;
  }

  /** Resolve when the run reaches a terminal state or the timeout elapses. */
  async waitForRun(id: string, timeoutMs: number): Promise<Run> {
    const deadline = Date.now() + timeoutMs;
    // A run can span more than one process (wrap-up pass): keep waiting while a new handle replaces the finished one.
    for (;;) {
      const handle = this.active.get(id)?.handle;
      const remaining = deadline - Date.now();
      if (!handle || remaining <= 0) break;
      let timer: NodeJS.Timeout | undefined;
      const finished = await Promise.race([
        handle.done.then(() => true),
        new Promise<boolean>((r) => {
          // Node clamps a delay above 2^31 - 1 ms to 1 ms: wait in slices, the loop re-checks the deadline.
          timer = setTimeout(() => r(false), Math.min(remaining, MAX_TIMER_MS));
        }),
      ]);
      clearTimeout(timer);
      // Give the completion handler a tick to write the final state (or start the next phase).
      await new Promise((r) => setImmediate(r));
      if (!finished) {
        if (deadline - Date.now() > 0) continue;
        break;
      }
      if (this.active.get(id)?.handle === handle) break;
    }
    return this.runs.get(id)!;
  }

  /** Terminate all live processes. Used on shutdown. */
  shutdown(): void {
    for (const [id, a] of this.active) {
      log.warn("shutdown: cancelling active run", { runId: id });
      a.cancelRequested = true;
      a.handle.cancel();
    }
  }

  /**
   * Why a run of this agent on this project would be refused right now (the WIP guards), or
   * null. Lets the scheduler skip a busy tick before it spends anything on a gate.
   */
  busyReason(input: { agentId: string; projectId?: string | null }): string | null {
    this.reloadConfig();
    const target: StartRunInput = { prompt: "", agentId: input.agentId };
    if (input.projectId) target.projectId = input.projectId;
    // Same resolution as startRun; an invalid target throws here rather than passing silently.
    const { agent, projectPath } = this.resolveTarget(target);
    return this.capacityError(agent, projectPath);
  }

  /**
   * Why a run of this agent would be refused by its daily caps right now, or null. Lets the
   * scheduler skip a capped tick before it spends anything on a gate.
   */
  dailyCapReason(agentId: string): string | null {
    this.reloadConfig();
    return this.dailyCapError(this.resolveAgent(agentId));
  }

  /**
   * Why a run of this agent (on this project) would be refused by a hard-stop budget right now,
   * or null. Lets the scheduler skip a tick before it spends anything on a gate. Like startRun,
   * a refusal pauses the schedules of the spent scope.
   */
  budgetReason(input: { agentId: string; projectId?: string | null }): string | null {
    this.reloadConfig();
    const target: StartRunInput = { prompt: "", agentId: input.agentId };
    if (input.projectId) target.projectId = input.projectId;
    const { agent, projectId, projectPath } = this.resolveTarget(target);
    return this.budgetError(agent, projectId, projectPath);
  }

  /**
   * The reset time (ISO) of the account's usage limit when it is still ahead of `now`, else null:
   * the `retryNotBefore` of the last `provider_quota` run on this host (the subscription is
   * per machine login; another host's runs say nothing about this one), unless a run on this host
   * completed after it: the limit lifted early (plan change, a manual run that went through).
   * Lets the scheduler skip a tick (`skipped_quota`) instead of starting a run that fails in seconds.
   * `harness` has no default on purpose (#615): each agent CLI has its own account limit, and a
   * caller that forgot it would silently check Claude Code's only (#590). `account` (the agent's
   * `account:`, null = the default login) has none either (#645): a named account has its own limit,
   * so only its runs, failed or completed, say anything about it.
   */
  quotaResetAt(now: Date, harness: string, account: string | null): string | null {
    const last = this.runs.lastQuotaSignalOnHost(parseHolder(this.owner).host, harness, account);
    if (last?.errorCode !== "provider_quota") return null;
    const at = last.errorDetail?.retryNotBefore;
    if (!at) return null;
    const t = Date.parse(at);
    return Number.isFinite(t) && t > now.getTime() ? at : null;
  }

  /** The agent mark's stored colours (issue #638): what storage/colours.ts reads and writes. */
  get colours(): ColourRepository {
    return this.runs.colours;
  }

  /** Every budget with this month's spend and its state (ok / warn / over). A pure read. */
  budgetStatuses(now: Date = new Date()): BudgetStatus[] {
    return budgetStatuses(this.runs.budgets, this.config, now);
  }

  /**
   * The unpriced runs of this month per budget (ended without a cost, each with its stand-in), for
   * the budgets that have some: what `doctor` lists so a budget blocked by them is explainable.
   */
  unpricedRunsByBudget(now: Date = new Date()): Array<{ budget: BudgetStatus; runs: UnknownCostRun[] }> {
    this.reloadConfig();
    const out: Array<{ budget: BudgetStatus; runs: UnknownCostRun[] }> = [];
    for (const budget of budgetStatuses(this.runs.budgets, this.config, now)) {
      const runs = unknownCostRuns(this.runs.budgets, this.config, budget, now).filter((r) => r.kind === "unpriced");
      if (runs.length) out.push({ budget, runs });
    }
    return out;
  }

  /** Create the budget of a scope or replace the one it has (validated first: unknown agent / project, amount, warn_percent). */
  setBudget(input: BudgetInput): BudgetStatus {
    this.reloadConfig();
    const budget = this.runs.budgets.upsert(validateBudgetInput(this.config, input));
    log.info("budget set", { scope: budgetLabel(budget), amountUsd: budget.amountUsd, hardStop: budget.hardStop });
    return budgetStatusOf(this.runs.budgets, this.config, budget);
  }

  /** Delete a budget by id. Schedules it paused stay paused: resume them by hand. */
  deleteBudget(id: string): boolean {
    return this.runs.budgets.delete(id);
  }

  /**
   * The project directory a run of this agent would use, resolved exactly as startRun does
   * (schedule gates run their command there).
   */
  projectPathFor(input: { agentId: string; projectId?: string | null }): string {
    this.reloadConfig();
    const target: StartRunInput = { prompt: "", agentId: input.agentId };
    if (input.projectId) target.projectId = input.projectId;
    return this.resolveTarget(target).projectPath;
  }

  // ---- internals -----------------------------------------------------------

  /** Agent and project of a run: an agent bound to a project runs there by default and nowhere else. */
  private resolveTarget(input: StartRunInput): {
    agent: AgentDefinition;
    projectPath: string;
    projectId: string | null;
    project: ProjectDefinition | null;
  } {
    const agent = this.resolveAgent(input.agentId);
    const effectiveInput: StartRunInput =
      agent.project && !input.projectId && !input.projectPath ? { ...input, projectId: agent.project } : input;
    const { projectPath, projectId, project } = this.resolveProject(effectiveInput);
    if (agent.project && projectId !== agent.project) {
      throw new Error(
        `agent "${agent.id}" belongs to project "${agent.project}" and cannot run on ${projectId ? `"${projectId}"` : projectPath}. ` +
          `Omit the project to use the agent's own, or pick an agent without a project binding.`,
      );
    }
    return { agent, projectPath, projectId, project };
  }

  /** The WIP guards: why a run of `agent` in `projectPath` is refused right now, or null. */
  private capacityError(agent: AgentDefinition, projectPath: string): string | null {
    // Count this process's runs plus the live runs of other Duskfleet processes on the same
    // database: every guard, the global cap included, sees the same set. A `pending` row of a
    // live owner counts too: it is a run between its insert and its spawn (the git snapshot alone
    // may take seconds), about to run in that checkout (#539).
    const busy: Array<[string, { projectPath: string; agentId: string; isolated: boolean }]> = [
      ...this.active.entries(),
    ];
    for (const r of [...this.runs.listByStatus("running"), ...this.runs.listByStatus("pending")]) {
      if (!this.active.has(r.id) && !this.ownerIsGone(r)) {
        busy.push([r.id, { ...r, isolated: this.config.agents.get(r.agentId)?.isolated === true }]);
      }
    }
    if (busy.length >= this.config.maxConcurrentRuns) {
      return `max_concurrent_runs (${this.config.maxConcurrentRuns}) reached; wait for a run to finish`;
    }
    // Isolated agents never edit the checkout: they neither count against nor wait for the
    // per-project limit. Only non-isolated runs compete for a working copy.
    if (!agent.isolated) {
      const sameProject = busy.filter(([, a]) => a.projectPath === projectPath && !a.isolated);
      if (sameProject.length >= this.config.maxConcurrentPerProject) {
        const [id, a] = sameProject[0]!;
        return (
          `project busy: run ${id} (agent ${a.agentId}) is still running in ${projectPath}. ` +
          `max_concurrent_per_project is ${this.config.maxConcurrentPerProject}; wait, cancel_run, or raise it ` +
          `(an agent that never edits the checkout can set isolated: true).`
        );
      }
    }
    const agentLimit = agent.maxConcurrent ?? this.config.maxConcurrentPerAgent;
    const sameAgent = busy.filter(([, a]) => a.agentId === agent.id).map(([id]) => id);
    if (sameAgent.length >= agentLimit) {
      const limitSource = agent.maxConcurrent !== undefined ? "its max_concurrent" : "max_concurrent_per_agent";
      return (
        `agent busy: agent ${agent.id} already has ${sameAgent.length} of ${agentLimit} runs (${sameAgent.join(", ")}). ` +
        `${limitSource} is ${agentLimit}; wait, cancel_run, or raise it.`
      );
    }
    return null;
  }

  /**
   * The daily caps (max_daily_runs, max_daily_cost_usd, UTC day): why one more run is refused, or
   * null. The cost cap counts today's runs of unknown cost at the cap they started with, the same
   * stand-in as the monthly budgets (unknownCostRunsSince): unknown costs fail closed.
   */
  private dailyCapError(agent: AgentDefinition): string | null {
    if (agent.maxDailyRuns === undefined && agent.maxDailyCostUsd === undefined) return null;
    const since = utcDayStart(new Date());
    const used: DailyUsage = this.runs.agentUsageSince(agent.id, since);
    if (agent.maxDailyCostUsd !== undefined) {
      const unknown = unknownCostRunsSince(
        this.runs.budgets,
        this.config,
        { scope: "agent", scopeId: agent.id },
        since,
      );
      used.unknownRuns = unknown.length;
      used.standInUsd = unknown.reduce((sum, r) => sum + r.standInUsd, 0);
    }
    return dailyCapReason(agent, used);
  }

  /**
   * The budgets that cover a run of `agent` on this project (global, the agent's, the
   * project's): why one more run is refused (the first spent hard-stop budget), or null. A
   * refusal pauses every enabled schedule of that scope, unless the budget is over only by the
   * stand-ins of runs still going (`overByRunning`); a budget past warn_percent is logged. A run on
   * an endpoint account costs nothing (#667): no budget refuses it.
   */
  private budgetError(agent: AgentDefinition, projectId: string | null, projectPath: string): string | null {
    if (isEndpointAgent(agent, this.config.accounts)) return null;
    const budgets = this.runs.budgets.list();
    if (!budgets.length) return null;
    const now = new Date();
    for (const b of budgets) {
      // projectPath is a realpath (validateProjectPath); the registry entry may go through a symlink.
      const scoped = b.scope === "project" ? this.config.projects.get(b.scopeId ?? "") : undefined;
      const covers =
        b.scope === "global" ||
        (b.scope === "agent" && b.scopeId === agent.id) ||
        (b.scope === "project" &&
          (b.scopeId === projectId || (scoped !== undefined && sameDirectory(scoped.path, projectPath))));
      if (!covers) continue;
      const status = budgetStatusOf(this.runs.budgets, this.config, b, now);
      if (status.state === "over" && b.hardStop) {
        // Over only by the stand-ins of runs still going: refuse, but nothing to pause (it settles when they end).
        const paused = status.overByRunning ? [] : this.pauseSchedulesOf(b);
        log.warn("budget spent; run refused", {
          budget: budgetLabel(b),
          spentUsd: status.spentUsd,
          countedUsd: status.countedUsd,
          unpricedRuns: status.unpricedRuns,
          runningRuns: status.runningRuns,
          paused,
        });
        return budgetRefusal(status, paused, now);
      }
      if (status.state !== "ok") {
        log.warn("budget past its warn threshold", {
          budget: budgetLabel(b),
          percent: status.percent,
          hardStop: b.hardStop,
        });
      }
    }
    return null;
  }

  /** Pause the enabled schedules a budget covers, those of endpoint agents (free, #667) aside; returns their names. */
  private pauseSchedulesOf(b: Budget): string[] {
    const hit = this.runs.budgets.enabledSchedules().filter((s) => {
      if (isEndpointAgent(this.config.agents.get(s.agentId), this.config.accounts)) return false;
      if (b.scope === "global") return true;
      if (b.scope === "agent") return s.agentId === b.scopeId;
      return scheduleProjectId(s, this.config.agents.get(s.agentId)) === b.scopeId;
    });
    this.runs.budgets.pauseSchedules(
      hit.map((s) => s.id),
      budgetPauseReason(b),
    );
    return hit.map((s) => s.name);
  }

  /**
   * A process of the run ended. The main pass that ran out of budget is followed by one
   * wrap-up pass on the same session (reserve budget, WRAP_UP_PROMPT); everything else
   * closes the run. The run's status is always the main pass's outcome, except that a
   * wrap-up pass cancelled by the user records the run as cancelled.
   */
  private onPhaseFinished(runId: string, reported: ExecutionResult): void {
    const active = this.active.get(runId);
    // A harness without reportsCostUsd never sets a cost: a 0 from its adapter would read as a
    // free, reported run and bypass the unpriced budget path. Applies to every pass (and the merge).
    const result = active && !active.reportsCostUsd ? { ...reported, costUsd: null } : reported;
    if (!active) {
      this.onFinished(runId, result, [phaseOf("main", result, null)]);
      return;
    }
    if (
      active.phase === "main" &&
      active.continuedFromRunId &&
      result.sessionNotFound &&
      !active.cancelRequested &&
      !isTerminal(this.runs.get(runId)?.status ?? "failed") &&
      this.startFreshSession(runId, active)
    ) {
      return;
    }
    const budgetUsd = active.phase === "main" ? (active.request.maxBudgetUsd ?? null) : active.reserveUsd;
    const phase = phaseOf(active.phase, result, budgetUsd);
    if (active.phase === "main") phase.reserveUsd = active.reserveUsd;
    active.phases.push(phase);
    const runOpen = !isTerminal(this.runs.get(runId)?.status ?? "failed");
    if (
      active.phase === "main" &&
      result.outcome === "failed" &&
      isBudgetExhausted(result.terminationReason) &&
      active.reserveUsd > 0 &&
      runOpen
    ) {
      // A cancel that raced the budget stop (the child had already exited) must still win.
      if (active.cancelRequested)
        this.runs.addEvent(runId, "note", { message: "wrap-up pass skipped: cancel requested" });
      else if (this.startWrapUp(runId, active, result)) return;
    }
    if (active.phase === "wrap_up" && active.mainResult) {
      this.runs.addEvent(runId, "phase", {
        phase: "wrap_up",
        status: "ended",
        outcome: result.outcome,
        costUsd: result.costUsd,
        durationMs: result.durationMs,
        numTurns: result.numTurns,
      });
      this.onFinished(runId, mergeResults(active.mainResult, result), active.phases);
      return;
    }
    this.onFinished(runId, result, active.phases);
  }

  /**
   * A continuation whose session Claude Code does not know (`sessionNotFound`: it stopped before
   * any model call, cost 0) falls back to a fresh session with the same prompt and envelope, once,
   * and says so in a note. The failed attempt is not a phase of the run. Returns false when nothing
   * could be started (the run then closes on the failed attempt).
   */
  private startFreshSession(runId: string, active: ActiveRun): boolean {
    const fromRunId = active.continuedFromRunId;
    const unknown = active.request.resumeSessionId;
    active.continuedFromRunId = null;
    const { resumeSessionId: _resumed, ...rest } = active.request;
    const request: ExecutionRequest = { ...rest, sessionId: randomUUID() };
    const couldNotStart = (reason: string) => {
      this.runs.addEvent(runId, "note", {
        message: `the session of run ${fromRunId} is unknown to Claude Code and a fresh session could not start: ${reason}`,
      });
      return false;
    };
    let handle: ExecutionHandle;
    try {
      handle = active.executor.execute(request, (event) => this.onEvent(runId, event));
    } catch (err) {
      return couldNotStart(err instanceof Error ? err.message : String(err));
    }
    if (handle.pid === null) return couldNotStart("the process did not spawn (no pid)");
    active.handle = handle;
    active.request = request;
    this.runs.update(runId, { claudeSessionId: request.sessionId, continuedFromRunId: null, command: handle.command });
    this.runs.addEvent(runId, "note", {
      message: `session ${unknown} of run ${fromRunId} is unknown to Claude Code (No conversation found): started a fresh session ${request.sessionId} with the same prompt`,
      notContinuedFromRunId: fromRunId,
    });
    log.warn("continued session unknown; fresh session started", { runId, fromRunId, pid: handle.pid });
    void handle.done.then((result) => this.onPhaseFinished(runId, result));
    return true;
  }

  /** Resume the session with the reserve budget. Returns false when nothing could be started (the run then closes on the main result). */
  private startWrapUp(runId: string, active: ActiveRun, main: ExecutionResult): boolean {
    const runTimeoutMs = active.request.timeoutMs;
    const leftMs =
      runTimeoutMs && runTimeoutMs > 0 ? runTimeoutMs - (Date.now() - active.startedAtMs) : WRAP_UP_TIMEOUT_MS;
    if (leftMs <= 0) {
      this.runs.addEvent(runId, "note", { message: "wrap-up pass skipped: the run's timeout is used up" });
      return false;
    }
    const request: ExecutionRequest = {
      ...active.request,
      prompt: WRAP_UP_PROMPT,
      resumeSessionId: main.sessionId || active.request.sessionId,
      maxBudgetUsd: active.reserveUsd,
      timeoutMs: Math.min(leftMs, WRAP_UP_TIMEOUT_MS),
    };
    const couldNotStart = (reason: string) => {
      this.runs.addEvent(runId, "note", { message: `wrap-up pass could not start: ${reason}` });
      return false;
    };
    let handle: ExecutionHandle;
    try {
      handle = active.executor.execute(request, (event) => this.onEvent(runId, event));
    } catch (err) {
      // Executors may throw before spawning (startRun handles the same case).
      return couldNotStart(err instanceof Error ? err.message : String(err));
    }
    // ClaudeCodeExecutor does not throw on a spawn failure: it returns a handle without a pid
    // whose `done` resolves failed. That is not a wrap-up pass that ran; close on the main result.
    if (handle.pid === null) return couldNotStart("the process did not spawn (no pid)");
    this.runs.addEvent(runId, "phase", {
      phase: "wrap_up",
      status: "started",
      budgetUsd: active.reserveUsd,
      mainCostUsd: main.costUsd,
      reason: main.terminationReason,
    });
    active.handle = handle;
    active.phase = "wrap_up";
    active.mainResult = main;
    log.info("wrap-up pass started", {
      runId,
      pid: handle.pid,
      budgetUsd: active.reserveUsd,
      mainCostUsd: main.costUsd,
    });
    void handle.done.then((result) => this.onPhaseFinished(runId, result));
    return true;
  }

  private onFinished(runId: string, result: ExecutionResult, phases: RunPhase[]): void {
    const active = this.active.get(runId);
    this.active.delete(runId);
    try {
      const mcp = this.summarizeMcp(active);
      if (mcp.allowListedMissing.length) {
        this.runs.addEvent(runId, "note", {
          message: `allow-listed MCP servers never mounted in this run: ${mcp.allowListedMissing.join(", ")} (mounted: ${mcp.mounted.map((m) => mcpToolPrefix(m.name)).join(", ")})`,
        });
      }
      // Subagents still open when the process ended (cancel, timeout, crash) never handed back.
      for (const s of result.subagents) {
        if (s.endedAt !== null) continue;
        s.status = "interrupted";
        s.endedAt = result.endedAt;
        s.durationMs = Math.max(0, Date.parse(result.endedAt) - Date.parse(s.startedAt));
        this.runs.upsertAgent(runId, s, null);
        this.runs.addEvent(runId, "subagent_end", summarizeSubagent(s), s.agentId);
      }
      const current = this.runs.get(runId);
      if (!current) return;
      if (isTerminal(current.status)) {
        // Already closed out (e.g. marked orphaned after a pid reuse). Keep the first verdict.
        this.runs.addEvent(runId, "note", {
          message: `process exited after run was already ${current.status}`,
          outcome: result.outcome,
        });
        return;
      }
      if (active?.gitBase) this.recordDiff(runId, active.projectPath, active.gitBase);
      if (active) this.recordArtifacts(runId, active, result.resultText);
      // A run whose start failed after the spawn (see startRun) ends failed with that reason
      // whatever the child did: it was stopped by Duskfleet, not cancelled by anyone. Keyed on
      // startError, not on the row: the lock can hit after the row was already stored running.
      const neverRan = active?.startError != null;
      const outcome: RunStatus = neverRan ? "failed" : result.outcome;
      const error = neverRan
        ? `run could not be marked running after the spawn (${active?.startError ?? "unknown reason"}); the process was stopped${result.error ? `: ${result.error}` : ""}`
        : result.error;
      // The log as written: every pass has ended and closed its writer by now (`done` settles after `end()`).
      const logMeta = this.readLogMetadata(runId, current.logPath);
      this.transition(current, outcome, {
        endedAt: result.endedAt,
        durationMs: result.durationMs,
        modelUsed: result.model,
        claudeSessionId: result.sessionId,
        exitCode: result.exitCode,
        terminationReason: result.terminationReason,
        error,
        resultText: result.resultText,
        numTurns: result.numTurns,
        toolCalls: result.toolCalls,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cacheReadTokens: result.usage.cacheReadTokens,
        cacheCreationTokens: result.usage.cacheCreationTokens,
        usageByModel: result.usageByModel,
        costUsd: result.costUsd,
        permissionDenials: result.permissionDenials,
        deniedTools: result.deniedTools,
        sandboxViolations: result.sandboxViolations ?? 0,
        mcp,
        humanIntervention: result.permissionDenials > 0,
        contextExhausted: result.contextExhausted,
        errorCode: result.failure?.code ?? null,
        errorFamily: result.failure?.family ?? null,
        errorDetail: result.failure?.detail ?? null,
        rawResultJson: result.rawResult === null ? null : JSON.stringify(result.rawResult),
        phases,
        logBytes: logMeta?.bytes ?? null,
        logSha256: logMeta?.sha256 ?? null,
        logTruncated: logMeta ? result.logTruncated === true : null,
        // A harness whose stream names no version (#556): the adapter's own `--version`, never over the init's.
        ...(result.cliVersion && !current.claudeCodeVersion ? { claudeCodeVersion: result.cliVersion } : {}),
      });
      if (neverRan && current.resumedFromRunId) {
        // Nothing ran: give the claim back so the one retry is not used up (as for a spawn failure).
        this.runs.releaseResumeClaim(runId);
        this.runs.addEvent(runId, "note", {
          message: `resume of run ${current.resumedFromRunId} did not start; the retry is still available`,
        });
      }
      log.info("run finished", {
        runId,
        status: outcome,
        durationMs: result.durationMs,
        costUsd: result.costUsd,
        phases: phases.length,
      });
    } catch (err) {
      log.error("failed to record run completion", { runId, err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Size and SHA-256 of the run's log (log-caps.ts); null without a file. A read failure is a note, never a lost result. */
  private readLogMetadata(runId: string, logPath: string | null): LogMetadata | null {
    try {
      return logMetadata(logPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("log metadata could not be read", { runId, err: message });
      this.runs.addEvent(runId, "note", { message: `log size and hash could not be read: ${message}` });
      return null;
    }
  }

  /**
   * The `run_artifacts` rows (observability/artifacts.ts): PR URLs printed by the main session's
   * `gh pr create` calls, then those of the final text when the rule allows it. Written before the
   * final status, like the diff; a failure is a note, never a lost result.
   */
  private recordArtifacts(runId: string, active: ActiveRun, resultText: string | null): void {
    try {
      const findings = extractArtifacts({
        prCreateResults: active.prCreateResults,
        unansweredPrCreates: active.pendingPrCreates.size,
        resultText,
      });
      if (findings.length) this.runs.addArtifacts(runId, findings);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("artifact recording failed", { runId, err: message });
      this.runs.addEvent(runId, "note", { message: `run artifacts could not be recorded: ${message}` });
    }
  }

  /**
   * The `diff` event: what the run changed since `base`, the patch next to the JSONL log.
   * Written before the final status so a reader that sees the run ended also sees its diff.
   * A git failure is a note, never a reason to lose the run's result.
   */
  private recordDiff(runId: string, projectPath: string, before: CheckoutSnapshot): void {
    try {
      const patchPath = path.join(this.config.dataDir, "logs", `${runId}.diff`);
      const diff = captureRunDiff(projectPath, before.base, patchPath, undefined, before);
      if (diff) this.runs.addEvent(runId, "diff", diff);
      else this.runs.addEvent(runId, "note", { message: "git diff of the run could not be read" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("diff capture failed", { runId, err: message });
      this.runs.addEvent(runId, "note", { message: `git diff of the run could not be recorded: ${message}` });
    }
  }

  /**
   * What MCP looked like in this run. "Missing" = an allow-listed mcp__ entry whose
   * server prefix matches neither a mounted server nor a server actually called.
   * Only an init line that lists the mounted servers is evidence of what mounted: the list
   * is empty while connectors are still connecting, and Claude Code 2.1.306 reports
   * `mcp_servers: []` for connectors it loads as deferred tools (verified 2026-10-21).
   * A server that was merely not called in that run leaves no trace, so a call on one
   * server never proves that another allow-listed server was absent.
   */
  private summarizeMcp(active: ActiveRun | undefined): import("../execution/types.js").RunMcpInfo {
    if (!active) return { mounted: [], used: [], allowListedMissing: [] };
    const used = [...active.usedServers].sort();
    return {
      mounted: active.mounted,
      used,
      allowListedMissing: allowListedMcpMissing(active.allowedTools, active.mounted, used),
    };
  }

  private resolveAgent(agentId: string | undefined): AgentDefinition {
    const id = agentId ?? this.config.defaultAgent;
    const known =
      this.config.agents.size > 0
        ? [...this.config.agents.keys()].join(", ")
        : `(none: no agent file in ${path.join(this.config.configDir, "agents")} or ${this.config.userAgentsDir}; create one with "agents create <id>")`;
    if (!id) {
      throw new Error(`no agent given and no default_agent in duskfleet.yaml. Known agents: ${known}`);
    }
    const agent = this.config.agents.get(id);
    if (!agent) {
      throw new Error(skippedAgentError(this.config, id) ?? `unknown agent "${id}". Known agents: ${known}`);
    }
    return agent;
  }

  private resolveProject(input: StartRunInput): {
    projectPath: string;
    projectId: string | null;
    project: ProjectDefinition | null;
  } {
    if (input.projectId && input.projectPath) {
      throw new Error("project_path and project_id are mutually exclusive");
    }
    // A project_path that is a registered id, or does not look like a path at all, is read as an id:
    // `my-app` works everywhere (MCP, CLI, scheduler) and a typo gets "unknown project", not "must be absolute".
    const projectIdOrNull =
      input.projectId ??
      (input.projectPath && (this.config.projects.has(input.projectPath) || !looksLikePath(input.projectPath))
        ? input.projectPath
        : null);
    if (projectIdOrNull) {
      const project = this.config.projects.get(projectIdOrNull);
      if (!project) {
        throw new Error(
          `unknown project "${projectIdOrNull}". Known projects: ${[...this.config.projects.keys()].join(", ")}`,
        );
      }
      return { projectPath: validateProjectPath(project.path, this.config), projectId: project.id, project };
    }
    if (input.projectPath) {
      const projectPath = validateProjectPath(input.projectPath, this.config);
      // A registered project reached by path still gets its settings.
      // projectPath is a realpath; a registry entry may go through a symlink (/tmp on macOS).
      const project = [...this.config.projects.values()].find((p) => sameDirectory(p.path, projectPath)) ?? null;
      return { projectPath, projectId: project?.id ?? null, project };
    }
    throw new Error("either project_path or project_id is required");
  }

  private transition(run: Run, to: RunStatus, patch: Parameters<RunRepository["update"]>[1] = {}): void {
    assertTransition(run.status, to);
    const next = { ...patch, status: to };
    // The one place the needs-review rule runs: on the run as it will be stored, once terminal.
    if (isTerminal(to)) {
      const ended = { ...run, ...defined(patch), status: to };
      next.reviewReasons = reviewReasons(ended);
      // How the cost is known, settled with the run (budgets count an unpriced one at a stand-in).
      next.costStatus = costStatusOf(ended);
    }
    this.runs.update(run.id, next);
    this.runs.addEvent(run.id, "status_change", { from: run.status, to });
    run.status = to;
  }

  /** Any output counts as a sign of life for the silent-run badge (`Run.lastEventAt`). */
  private touchLastEvent(runId: string): void {
    const a = this.active.get(runId);
    const now = Date.now();
    if (a && now - a.lastEventWriteMs < LAST_EVENT_WRITE_MS) return;
    if (a) a.lastEventWriteMs = now;
    this.runs.update(runId, { lastEventAt: new Date(now).toISOString() });
  }

  private onEvent(runId: string, event: ExecutionEvent): void {
    this.touchLastEvent(runId);
    switch (event.type) {
      case "init": {
        const patch: RunPatch = { modelUsed: event.model };
        if (event.sessionId) patch.claudeSessionId = event.sessionId;
        if (event.cliVersion) patch.claudeCodeVersion = event.cliVersion;
        this.runs.update(runId, patch);
        const a = this.active.get(runId);
        if (a) a.mounted = event.mcpServers;
        this.runs.addEvent(runId, "init", {
          model: event.model,
          cliVersion: event.cliVersion,
          tools: event.tools.length,
          mcpServers: event.mcpServers.map((s) => `${s.name} (${s.status})`),
        });
        break;
      }
      case "tool_use": {
        const m = /^(mcp__[^_].*?)__/.exec(event.name);
        if (m) this.active.get(runId)?.usedServers.add(m[1]!);
        const command =
          typeof event.input === "object" && event.input !== null
            ? (event.input as { command?: unknown }).command
            : undefined;
        // Only the main session's calls count, as for the run's model and last text.
        if (event.name === "Bash" && event.agentId === null && event.id && typeof command === "string") {
          if (isPrCreateCommand(command)) this.active.get(runId)?.pendingPrCreates.add(event.id);
        }
        this.runs.addEvent(
          runId,
          "tool_use",
          { name: event.name, summary: summarizeToolInput(event.name, event.input) },
          event.agentId,
        );
        break;
      }
      case "bash_result": {
        const active = this.active.get(runId);
        if (!active || event.agentId !== null || !isPrCreateCommand(event.command)) break;
        active.pendingPrCreates.delete(event.toolUseId);
        active.prCreateResults.push({ output: event.output, isError: event.isError });
        break;
      }
      case "subagent_start": {
        const s = event.subagent;
        const projectPath = this.active.get(runId)?.projectPath;
        const hash = projectPath ? projectAgentDefinitionHash(projectPath, s.subagentType) : null;
        this.runs.upsertAgent(runId, s, hash);
        this.runs.addEvent(runId, "subagent_start", summarizeSubagent(s), s.agentId);
        break;
      }
      case "subagent_end": {
        const s = event.subagent;
        this.runs.upsertAgent(runId, s, null);
        this.runs.addEvent(runId, "subagent_end", summarizeSubagent(s), s.agentId);
        break;
      }
      case "parse_error":
        this.runs.addEvent(runId, "error", { parseError: event.line });
        break;
      case "sandbox_violation":
        this.runs.addEvent(
          runId,
          "note",
          {
            message: `sandbox blocked a command${event.violations.length ? `: ${event.violations.join("; ")}` : ""}`,
            sandboxViolation: { toolUseId: event.toolUseId, violations: event.violations },
          },
          event.agentId,
        );
        break;
      case "grace_kill":
        this.runs.addEvent(runId, "note", {
          message: `${event.childAlive ? "process" : "a descendant of the process"} still running ${event.afterMs / 1000} s after the result line: SIGTERM sent to its process group`,
          graceKill: { pid: event.pid, afterMs: event.afterMs, childAlive: event.childAlive },
        });
        break;
      case "mcp_restart":
        this.runs.addEvent(runId, "note", {
          message: `init reported no server for ${event.missing.join(", ")} (mounted: ${event.mounted.join(", ") || "none"}): process restarted once with a new session (pid ${event.pid ?? "?"})`,
          mcpRestart: { missing: event.missing, mounted: event.mounted, pid: event.pid, sessionId: event.sessionId },
        });
        break;
      default:
        break; // assistant_text and stderr go to the log file only
    }
  }
}

/**
 * Why a continuation of `from` must start a fresh session: a different agent, project directory or
 * agent definition (hash) than the original run. Null when all three match.
 */
export function continueMismatch(
  from: Pick<Run, "agentId" | "projectPath" | "agentHash" | "account">,
  agentId: string,
  projectPath: string,
  agentHash: string | null,
  account: string | null = null,
): string | null {
  const diffs: string[] = [];
  if (from.agentId !== agentId) diffs.push(`agent ${from.agentId}, now ${agentId}`);
  if (from.projectPath !== projectPath) diffs.push(`project path ${from.projectPath}, now ${projectPath}`);
  // The session lives in the account's login directory (issue #481): another account cannot see it.
  if ((from.account ?? null) !== account)
    diffs.push(`${accountLabel(from.account ?? null)}, now ${accountLabel(account)}`);
  if (from.agentHash === null) diffs.push("the original run recorded no agent hash");
  else if (from.agentHash !== agentHash) diffs.push("the agent definition changed since");
  return diffs.length ? diffs.join("; ") : null;
}

/** How messages name a run's account: `account x`, or the default login. */
function accountLabel(account: string | null): string {
  return account ? `account ${account}` : "the default login";
}

function phaseOf(phase: RunPhase["phase"], r: ExecutionResult, budgetUsd: number | null): RunPhase {
  return {
    phase,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    durationMs: r.durationMs,
    outcome: r.outcome,
    terminationReason: r.terminationReason,
    budgetUsd,
    costUsd: r.costUsd,
    numTurns: r.numTurns,
    toolCalls: r.toolCalls,
  };
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

/**
 * The run as one record: the main pass decides status, error and termination reason;
 * cost, turns, tool calls, tokens and denials are summed; the final text is the wrap-up's
 * (that is where the agent said where it stopped), falling back to the main pass's.
 */
/** A patch without its `undefined` entries, so spreading it over a run never erases a stored value. */
function defined<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * One pass's per-model usage, so the merged map always sums to the merged totals: the
 * pass's own map when it has one, nothing when it spent no tokens, its totals under its
 * model when that model is known, otherwise "unknown" (undefined).
 */
function passUsageByModel(r: ExecutionResult): UsageByModel | null | undefined {
  if (r.usageByModel) return r.usageByModel;
  if (Object.values(r.usage).every((v) => v === null)) return null;
  if (r.model && r.model !== MIXED_MODEL) return { [r.model]: r.usage };
  return undefined;
}

export function mergeResults(main: ExecutionResult, wrapUp: ExecutionResult): ExecutionResult {
  const usage: TokenUsage = {
    inputTokens: addNullable(main.usage.inputTokens, wrapUp.usage.inputTokens),
    outputTokens: addNullable(main.usage.outputTokens, wrapUp.usage.outputTokens),
    cacheReadTokens: addNullable(main.usage.cacheReadTokens, wrapUp.usage.cacheReadTokens),
    cacheCreationTokens: addNullable(main.usage.cacheCreationTokens, wrapUp.usage.cacheCreationTokens),
  };
  // A pass whose tokens cannot be attributed to a model drops the map: a partial map
  // would no longer sum to the totals above.
  const mainByModel = passUsageByModel(main);
  const wrapUpByModel = passUsageByModel(wrapUp);
  const usageByModel =
    mainByModel === undefined || wrapUpByModel === undefined ? null : mergeUsageByModel(mainByModel, wrapUpByModel);
  return {
    ...main,
    outcome: wrapUp.outcome === "cancelled" ? "cancelled" : main.outcome,
    model: usageByModel && Object.keys(usageByModel).length > 1 ? MIXED_MODEL : (main.model ?? wrapUp.model),
    endedAt: wrapUp.endedAt,
    durationMs: Math.max(0, Date.parse(wrapUp.endedAt) - Date.parse(main.startedAt)),
    resultText: wrapUp.resultText ?? main.resultText,
    numTurns: addNullable(main.numTurns, wrapUp.numTurns),
    toolCalls: main.toolCalls + wrapUp.toolCalls,
    usage,
    usageByModel,
    // Unknown if either pass is unknown: a partial sum would be classed "reported" and
    // undercount the run in a budget, which must fail closed (#58).
    costUsd: main.costUsd === null || wrapUp.costUsd === null ? null : main.costUsd + wrapUp.costUsd,
    permissionDenials: main.permissionDenials + wrapUp.permissionDenials,
    deniedTools: [...main.deniedTools, ...wrapUp.deniedTools],
    sandboxViolations: (main.sandboxViolations ?? 0) + (wrapUp.sandboxViolations ?? 0),
    contextExhausted: main.contextExhausted || wrapUp.contextExhausted,
    // A run cancelled during its wrap-up is stored as cancelled: no failure code, as for any cancel.
    failure: wrapUp.outcome === "cancelled" ? null : (main.failure ?? wrapUp.failure),
    subagents: [...main.subagents, ...wrapUp.subagents],
    // Both passes append to the same file: it is truncated once either stopped at the cap.
    logTruncated: main.logTruncated === true || wrapUp.logTruncated === true,
  };
}
