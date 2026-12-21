/**
 * The Run model: one structured record per agent execution.
 * This is what SQLite stores and what MCP tools return.
 */

import { CLAUDE_FAILURES, harnessFailures } from "../execution/harness-failures.js";
import type { DeniedTool, RunMcpInfo, SubagentRecord, UsageByModel } from "../execution/types.js";
import { type CostStatus, runCostLabel } from "./billing.js";
import { type FailureCode, type FailureDetail, type FailureFamily, failureFix, isClaudeNotFound } from "./failure.js";

export const RUN_STATUSES = ["pending", "running", "completed", "failed", "cancelled", "timed_out"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled", "timed_out"]);

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/** Exactly what was spawned. Recorded before execution starts. */
export interface RecordedCommand {
  binary: string;
  argv: string[];
  cwd: string;
}

/**
 * One Claude Code process of a run. Most runs have a single `main` phase; a run whose
 * main pass ended `budget_exhausted` gets a `wrap_up` phase (the same session resumed
 * with the reserve budget) whose cost, turns and tokens are folded into the run.
 */
export interface RunPhase {
  phase: "main" | "wrap_up";
  startedAt: string;
  endedAt: string;
  durationMs: number;
  /** Outcome of this process alone; the run's status comes from the main phase. */
  outcome: "completed" | "failed" | "cancelled" | "timed_out";
  terminationReason: string | null;
  /** The --max-budget-usd this phase was launched with. */
  budgetUsd: number | null;
  /**
   * Main phase only: the wrap-up reserve held back from the run's budget (0 when it has none).
   * budgetUsd + reserveUsd is the run's whole cap, also when the wrap-up never got recorded.
   */
  reserveUsd?: number;
  costUsd: number | null;
  numTurns: number | null;
  toolCalls: number;
}

export interface Run {
  id: string;
  agentId: string;
  projectPath: string;
  projectId: string | null;
  prompt: string;
  /**
   * What the run is for, given by the caller (`run_agent { title }`, `run --title`, a schedule's
   * `title`; migration 24), at most `RUN_TITLE_MAX` characters. Null = none: readers show
   * `runLabel(run)`, which falls back to the first prompt line.
   */
  title: string | null;
  modelRequested: string | null;
  modelUsed: string | null;
  /**
   * The effort requested for the run (migration 34): the agent's `effort:` as put on the execution
   * request. Null when none was passed (the CLI's default) and for older rows; never the effective one.
   */
  effort?: string | null;
  status: RunStatus;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  claudeSessionId: string | null;
  permissionMode: string;
  command: RecordedCommand;
  exitCode: number | null;
  terminationReason: string | null;
  error: string | null;
  resultText: string | null;
  numTurns: number | null;
  toolCalls: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  /**
   * Tokens per model id, from the result line's `modelUsage` (migration 13). The token totals
   * above are its sum, subagents included. Null when the result had no `modelUsage` (older rows,
   * runs without a result line); the totals then come from the result's `usage`.
   */
  usageByModel: UsageByModel | null;
  costUsd: number | null;
  permissionDenials: number | null;
  /** Tool calls refused by the permission system. Non-empty = the agent's allow-list is incomplete. */
  deniedTools: DeniedTool[];
  /**
   * Tool calls Claude Code's sandbox blocked (network; migration 30), main pass plus wrap-up. Set
   * at the terminal transition; null while running and for older rows. Counted for every run, not
   * only `sandbox: true` agents: a project may turn the sandbox on itself.
   */
  sandboxViolations?: number | null;
  /** MCP servers mounted / used in this run and allow-list entries that matched none of them. */
  mcp: RunMcpInfo;
  /**
   * True when the run hit at least one permission denial. Kept for compatibility;
   * in unattended runs nobody can intervene, so read it as "needs review".
   */
  humanIntervention: boolean;
  contextExhausted: boolean;
  /**
   * Why the run failed, as a code and its family (`classifyFailure`, migration 15): set by the
   * executor from structured fields and a failed run's error text, never from result prose.
   * Null when the failure is not one it knows, when the run did not fail, and for older rows.
   * `refusal` is the one code a completed run can carry.
   */
  errorCode: FailureCode | null;
  errorFamily: FailureFamily | null;
  /** Login URL (auth_required) or reset time (provider_quota), when the error message gave one. */
  errorDetail: FailureDetail | null;
  retries: number;
  logPath: string | null;
  rawResultJson: string | null;
  /** Set when the run was started by a schedule. */
  scheduleId: string | null;
  /** Process supervising the run, `role@host:pid`; null for runs recorded before ownership existed. */
  owner: string | null;
  /** The processes behind this run, in order (see RunPhase). Empty for runs recorded before migration 8. */
  phases: RunPhase[];
  /**
   * Why this run needs a human, as `RunManager` computed it with `reviewReasons()` when the
   * run reached its terminal status (`review_reasons_json`, migration 8; backfilled for
   * older rows). Empty while the run is pending or running. Readers use this field, never
   * the rule: lists, badges and aggregates (`NEEDS_REVIEW_SQL`) all read the same stored value.
   */
  reviewReasons: ReviewReason[];
  /**
   * Set when this run resumed the session of an earlier run that ended `budget_exhausted` or
   * `timed_out` (a schedule's `on_failure: resume_once`). The original run is found through
   * `RunRepository.resumedBy`.
   */
  resumedFromRunId: string | null;
  /**
   * Set when this run continued the Claude session of an earlier run (`run_agent { resume_run_id }`
   * or a schedule's `continue: true`; migration 23). Not a retry: `retries` does not go up, a run
   * may be continued many times and a continuation can be continued again. Null for a fresh
   * session, including a continuation that fell back to one (match check failed, session unknown).
   */
  continuedFromRunId: string | null;
  /** `gate` = a schedule's gate agent deciding whether there is work; its cost is counted apart. `run` otherwise. */
  kind: RunKind;
  /**
   * Who pays for `costUsd` (migration 14): `api` when the child was spawned with an
   * `ANTHROPIC_API_KEY` in its environment (billed per token), `subscription` otherwise (the
   * cost is what Claude Code reports, not billed). Null until the run spawns, and for older rows.
   */
  billingType: BillingType | null;
  /**
   * How `costUsd` is known (migration 25, `costStatusOf`): `reported` (API key), `estimated`
   * (subscription: reported, not charged) or `unpriced` (no cost). Set by `RunManager` at the
   * terminal transition, null while pending or running. Budgets count an unpriced run at a
   * stand-in amount unless the budget sets `unpriced_policy: allow`.
   */
  costStatus?: CostStatus | null;
  /**
   * The whole --max-budget-usd cap the run was started with (main pass plus wrap-up reserve;
   * migration 26): the agent's max_budget_usd, a run_agent override or a resume budget, else
   * claude.default_max_budget_usd. What a budget counts the run for while its cost is unknown.
   * Null for rows written before migration 26.
   */
  maxBudgetUsd?: number | null;
  /**
   * Eval bundle (migration 19), with `modelUsed`: what exactly ran, so runs compare like with like.
   * `agentHash` is `agentDefinitionHash` at start time (spec + project agent file of a link);
   * `claudeCodeVersion` is the `claude_code_version` of the init line, null until it arrives.
   * Both null for older rows.
   */
  agentHash: string | null;
  claudeCodeVersion: string | null;
  /**
   * The persona of a link on its own (migration 33): `projectAgentDefinitionHash` of the project
   * agent file at start time. Null for an own agent, a missing file and older rows. A scheduled fire
   * compares it with the schedule's previous run (`ProjectAgentChange`) and notes a change.
   */
  projectAgentHash?: string | null;
  /**
   * The named account that paid for the run (migration 36, issue #481): the agent's `account:`, one
   * of `accounts:` in duskfleet.yaml. Null for the harness's default login and for older rows.
   */
  account?: string | null;
  /**
   * When the run last produced output (any stream-json event; migration 20), refreshed by
   * `RunManager` at most every `LAST_EVENT_WRITE_MS`. Null before the first event and for
   * older rows. Read through `runSilence`.
   */
  lastEventAt?: string | null;
  /**
   * The raw log as written (migration 27), filled by `RunManager` when the run ends: size in bytes,
   * SHA-256 (hex) of the file, and whether the writer stopped at `claude.max_log_bytes`. Null while
   * the run is going, for older rows, and when there was no file to read.
   */
  logBytes?: number | null;
  logSha256?: string | null;
  logTruncated?: boolean | null;
  /**
   * Id of the skills bundle the run got (`data/skill-bundles/<id>`, passed with --add-dir;
   * migration 28): a content hash of the agent's `skills:` that resolved at start. Null when the
   * agent declares none, and for older rows.
   */
  skillsBundle?: string | null;
  /**
   * The agent CLI that ran (migration 31, the agent's `harness:`); `claude` for every older row.
   * `claudeSessionId` and `claudeCodeVersion` hold that harness's session id and version.
   */
  harness?: string;
}

/** Longest accepted run / schedule title, in characters (after trimming). */
export const RUN_TITLE_MAX = 120;

/**
 * A caller's title as stored: trimmed, empty = null. Throws when longer than `RUN_TITLE_MAX`.
 * Shared by run_agent, the CLI's `run --title` and schedule create/update.
 */
export function normalizeRunTitle(title: string | null | undefined): string | null {
  if (title == null) return null;
  const t = title.trim();
  if (t.length === 0) return null;
  if (t.length > RUN_TITLE_MAX) throw new Error(`title must be at most ${RUN_TITLE_MAX} characters (got ${t.length})`);
  return t;
}

/**
 * What a run is listed under, the same for every reader (MCP, CLI, dashboard): its title when set,
 * else the first non-empty line of the prompt, markdown markers stripped, cut at a word boundary
 * around `max` characters.
 */
export function runLabel(run: Pick<Run, "title" | "prompt">, max = 80): string {
  if (run.title) return run.title;
  const line = run.prompt
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return "(empty prompt)";
  const clean = line
    .replace(/^#+\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/^[-*]\s+/, "");
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

/** Minimum gap between two writes of `last_event_at` for one run (one UPDATE per event would be wasteful). */
export const LAST_EVENT_WRITE_MS = 15_000;
/** A running run with no output for this long is flagged "suspicious" (amber). */
export const SILENT_SUSPICIOUS_MS = 5 * 60_000;
/** ... and "critical" (red) after this long. Informational only: nothing kills the run. */
export const SILENT_CRITICAL_MS = 15 * 60_000;

export interface RunSilence {
  level: "suspicious" | "critical";
  /** Time since the last output (or since the start, before the first event). */
  silentMs: number;
}

/**
 * How long a running run has been silent, when that is long enough to flag; null otherwise
 * and for every run that is not running. Before the first event the start time counts.
 */
export function runSilence(
  run: Pick<Run, "status" | "startedAt" | "lastEventAt">,
  nowMs: number = Date.now(),
): RunSilence | null {
  if (run.status !== "running") return null;
  const since = run.lastEventAt ?? run.startedAt;
  if (!since) return null;
  const silentMs = nowMs - new Date(since).getTime();
  if (!(silentMs >= SILENT_SUSPICIOUS_MS)) return null;
  return { level: silentMs >= SILENT_CRITICAL_MS ? "critical" : "suspicious", silentMs };
}

export type RunKind = "run" | "gate";

/**
 * Who pays for a run: an API key (`api`), a plan (`subscription`), or nobody (`local`, an endpoint
 * account's model server, issue #667: never a cost, never counted by a cap or a budget).
 */
export type BillingType = "api" | "subscription" | "local";

/** The wrap-up phase of a run, when there was one. */
export function wrapUpPhase(run: Pick<Run, "phases">): RunPhase | null {
  return run.phases.find((p) => p.phase === "wrap_up") ?? null;
}

export interface RunEvent {
  id: number;
  runId: string;
  ts: string;
  /** `diff`: what the run changed in the project checkout (payload `RunDiff`), once, before the final status. */
  type: "status_change" | "init" | "tool_use" | "error" | "note" | "subagent_start" | "subagent_end" | "phase" | "diff";
  payload: unknown;
  /** Subagent (Claude Code task id) the event belongs to; null for the main session. */
  agentId: string | null;
}

/**
 * One subagent invocation inside a run, as stored in `run_agents`. The unit evals and
 * metrics can judge below the run: its own brief, report, tools, model and tokens.
 */
export interface RunAgent extends SubagentRecord {
  runId: string;
  /** Short hash of `<project>/.claude/agents/<subagentType>.md` at start time; null for builtins. */
  definitionHash: string | null;
}

/** A RunAgent under the names readers use (`type`, `brief`, `report`), same set on `get_run` and the CLI. */
export type RunAgentView = Omit<RunAgent, "subagentType" | "prompt" | "resultText"> & {
  type: string;
  brief: string | null;
  report: string | null;
};

/** The one renaming from stored names (subagentType / prompt / resultText) to reader names, `clip` applied to brief and report. */
export function subagentView(s: RunAgent, clip: (t: string | null) => string | null = (t) => t): RunAgentView {
  const { subagentType, prompt, resultText, ...rest } = s;
  return { type: subagentType, brief: clip(prompt), report: clip(resultText), ...rest };
}

/**
 * Why a run needs a human to look at it. Anything that stopped the run before the agent
 * chose to stop, or that silently narrowed what it could do, counts: a run that failed
 * but looked green in a list is how a budget stop on 2026-10-14 went unnoticed for 11 hours.
 * `cancelled` is not a reason (a person did it); running runs have none yet.
 *
 * `reviewReasons()` is the rule; `RunManager` applies it once, at the terminal transition,
 * and stores the result in `Run.reviewReasons`. Everything that displays or counts runs
 * reads the stored value, so the rule has exactly one writer and cannot drift from the SQL.
 */
export type ReviewReason =
  | "budget_exhausted"
  | "timed_out"
  | "orphaned"
  | "nonzero_exit"
  | "failed"
  | "permission_denied"
  | "context_exhausted"
  | "mcp_missing"
  | "sandbox_blocked"
  | "empty_run";

export const REVIEW_REASON_LABELS: Record<ReviewReason, string> = {
  budget_exhausted: "budget exhausted",
  timed_out: "timed out",
  orphaned: "orphaned by a restart",
  nonzero_exit: "non-zero exit code",
  failed: "failed",
  permission_denied: "permission denied",
  context_exhausted: "context exhausted",
  mcp_missing: "allow-listed MCP server not mounted",
  sandbox_blocked: "sandbox blocked a command",
  empty_run: "no work done",
};

/** What a human does about each review reason, in one line (the second half of the hint table, see `FAILURE_FIXES`). */
export const REVIEW_REASON_FIXES: Record<ReviewReason, string> = {
  budget_exhausted: "raise the agent's max_budget_usd or narrow the task",
  timed_out: "raise the agent's timeout_minutes or narrow the task",
  orphaned: "the process supervising the run is gone (restart, crash): run it again",
  // Claude Code's wording; `runFixHint` names the run's own CLI (`harnessFailures`).
  nonzero_exit: CLAUDE_FAILURES.fixes.nonzero_exit,
  failed: "read the error and the run log",
  permission_denied:
    "unattended runs get no permission prompts: add the denied tools to the agent's allowed_tools (or disallow them)",
  context_exhausted: "the context window filled up: split the task or narrow the prompt",
  mcp_missing: "an allow-listed MCP server was not mounted: check the mcp__ names in allowed_tools, then run again",
  sandbox_blocked:
    "the sandbox blocked a network connection: add the host to the agent's sandbox_allowed_domains if the run needs it (see the run's notes)",
  empty_run: "the run made no tool call: check the prompt and the agent's allowed_tools",
};

/**
 * The permission-denied fix of a run on harness cursor (issue #551): its denied tools are named in
 * Cursor's rule syntax (`cursorDeniedName`), so the fix points at those rules, and an MCP denial
 * cannot be allowed at all (every Cursor run denies `Mcp(*:*)`, `cursor-rules.ts`). A Write denial
 * is not fixed by an allow rule either: under `dontAsk` every Cursor run denies `Write(**)`
 * (`CURSOR_WRITE_DENY`), so the fix is `permission_mode: acceptEdits`. Only the kinds the parser
 * names (Shell, Write: the denials seen in the real-run fixtures) get their own line; another kind
 * keeps the CLI's own key and falls under the allowed_tools advice.
 */
export const CURSOR_PERMISSION_DENIED_FIX =
  "unattended runs get no permission prompts: add the matching Cursor rule (Shell(<command>)) to the agent's allowed_tools";
export const CURSOR_WRITE_DENIED_FIX =
  "runs on harness cursor under permission_mode dontAsk deny every write (Write(**)), an allowed_tools rule cannot lift it: set permission_mode acceptEdits on the agent (and check its disallowed_tools) or drop the write from the task";
export const CURSOR_MCP_DENIED_FIX =
  "MCP tools are always denied in runs on harness cursor (Mcp(*:*)): drop the MCP call from the task or run the agent on another harness";

/**
 * The one fix line for a run that ended badly, or null when there is nothing to fix: the failure
 * code's fix first (most specific), then a binary that was not found, then the first review
 * reason's. A permission denial names the denied tools.
 */
export function runFixHint(
  run: Pick<Run, "status" | "errorCode" | "errorDetail" | "error" | "reviewReasons" | "deniedTools" | "harness">,
): string | null {
  // Lines that name the CLI are the run's harness's (issue #550), Claude Code's for older rows.
  const texts = harnessFailures(run.harness);
  if (run.errorCode) return failureFix(run.errorCode, run.errorDetail, texts);
  if (run.status === "failed" && isClaudeNotFound(run.error)) return texts.fixes.not_found;
  const reason = run.reviewReasons[0];
  if (!reason) return null;
  // nonzero_exit / failed alone say little; a denial or a budget stop listed after them is the actionable one.
  const actionable = run.reviewReasons.find((r) => r !== "nonzero_exit" && r !== "failed") ?? reason;
  if (actionable === "permission_denied" && run.deniedTools.length > 0) {
    const tools = [...new Set(run.deniedTools.map((d) => d.tool))];
    if (run.harness === "cursor") {
      // `mcpToolCall`: the raw key that cursor runs stored before rule-syntax names (#551).
      const isMcp = (t: string) => /^(Mcp\b|mcpToolCall$)/.test(t);
      // `editToolCall`: the raw key of a write denial in runs stored before rule-syntax names.
      const isWrite = (t: string) => /^(Write\b|editToolCall$)/.test(t);
      const mcp = tools.filter(isMcp);
      const write = tools.filter(isWrite);
      const rest = tools.filter((t) => !isMcp(t) && !isWrite(t));
      const parts: string[] = [];
      if (rest.length > 0) parts.push(`${CURSOR_PERMISSION_DENIED_FIX}; denied: ${rest.join(", ")}`);
      if (write.length > 0) parts.push(`${CURSOR_WRITE_DENIED_FIX}; denied: ${write.join(", ")}`);
      if (mcp.length > 0) parts.push(`${CURSOR_MCP_DENIED_FIX}; denied: ${mcp.join(", ")}`);
      return parts.join(". ");
    }
    return `${REVIEW_REASON_FIXES.permission_denied}; denied: ${tools.join(", ")}`;
  }
  if (actionable === "nonzero_exit") return texts.fixes.nonzero_exit;
  return REVIEW_REASON_FIXES[actionable];
}

/** The run stopped because `--max-budget-usd` was reached (`terminal_reason: budget_exhausted`, `subtype: error_max_budget_usd`; verified 2026-10-14 on CLI 2.1.299). */
export function isBudgetExhausted(terminationReason: string | null | undefined): boolean {
  return typeof terminationReason === "string" && /budget/i.test(terminationReason);
}

/**
 * The `error` RunManager writes on a `running` run whose owning process is gone. Readers
 * detect an orphan through `isOrphaned()`, never by matching this text themselves.
 */
export const ORPHANED_ERROR_PREFIX = "orphaned:";

export function orphanedError(owner: string | null): string {
  return `${ORPHANED_ERROR_PREFIX} owning process ${owner ?? "(unrecorded)"} is gone`;
}

export function isOrphaned(run: Pick<Run, "error">): boolean {
  return typeof run.error === "string" && run.error.startsWith(ORPHANED_ERROR_PREFIX);
}

type ReviewInput = Pick<
  Run,
  "status" | "terminationReason" | "error" | "exitCode" | "humanIntervention" | "permissionDenials" | "contextExhausted"
> & {
  mcp?: Pick<RunMcpInfo, "allowListedMissing"> | null;
  /** Main session plus wrap-up. Absent or null = unknown (rows backfilled before `empty_run`): never empty. */
  toolCalls?: number | null;
  /** Calls the sandbox blocked (structured marker only). Absent or null = none known. */
  sandboxViolations?: number | null;
};

/** The rule. Call it on a terminal run; the stored `Run.reviewReasons` is what readers use. */
export function reviewReasons(run: ReviewInput): ReviewReason[] {
  // A person cancelled it, or it is still going: nothing to review, whatever the main
  // pass left behind (a cancel during the wrap-up keeps `budget_exhausted` and the exit code).
  if (run.status === "cancelled" || run.status === "running" || run.status === "pending") return [];
  const reasons: ReviewReason[] = [];
  if (isBudgetExhausted(run.terminationReason)) reasons.push("budget_exhausted");
  if (run.status === "timed_out") reasons.push("timed_out");
  if (isOrphaned(run)) reasons.push("orphaned");
  if (run.exitCode !== null && run.exitCode !== 0) reasons.push("nonzero_exit");
  if (run.status === "failed" && reasons.length === 0) reasons.push("failed");
  if (run.humanIntervention || (run.permissionDenials ?? 0) > 0) reasons.push("permission_denied");
  if (run.contextExhausted) reasons.push("context_exhausted");
  if ((run.mcp?.allowListedMissing ?? []).length > 0) reasons.push("mcp_missing");
  // A blocked command still ends `success` with no permission denial: without this the run is green.
  if ((run.sandboxViolations ?? 0) > 0) reasons.push("sandbox_blocked");
  // Completed without a single tool call: the same "empty run" signal as the schedule auto-pause.
  // Structured only; the result prose is never read (it may claim work it did not do, or the reverse).
  if (run.status === "completed" && run.toolCalls === 0) reasons.push("empty_run");
  return reasons;
}

export function needsReview(run: ReviewInput): boolean {
  return reviewReasons(run).length > 0;
}

/**
 * A scheduled link run's persona against the schedule's previous run (issue #463): a notice, never
 * a review reason. Null when there is nothing to compare: an own agent, the schedule's first run,
 * or a previous run that recorded no project agent hash (older rows).
 */
export interface ProjectAgentChange {
  previousRunId: string;
  previousHash: string;
  hash: string;
  changed: boolean;
}

export function compareProjectAgent(
  hash: string | null | undefined,
  previous: Pick<Run, "id" | "projectAgentHash"> | null,
): ProjectAgentChange | null {
  if (!hash || !previous?.projectAgentHash) return null;
  return {
    previousRunId: previous.id,
    previousHash: previous.projectAgentHash,
    hash,
    changed: previous.projectAgentHash !== hash,
  };
}

/** The columns a list or a schedule row needs to say how a run ended, without its result blobs. */
export type RunSummary = Pick<Run, "id" | "status" | "reviewReasons" | "terminationReason" | "costUsd" | "endedAt">;

/** What a schedule row says about the run it last started: enough to see a failure without opening it. */
export interface LastRunSummary {
  id: string;
  status: RunStatus;
  needsReview: boolean;
  reviewReasons: ReviewReason[];
  terminationReason: string | null;
  costUsd: number | null;
  endedAt: string | null;
}

export function lastRunSummary(run: RunSummary | null): LastRunSummary | null {
  if (!run) return null;
  return {
    id: run.id,
    status: run.status,
    needsReview: run.reviewReasons.length > 0,
    reviewReasons: run.reviewReasons,
    terminationReason: run.terminationReason,
    costUsd: run.costUsd,
    endedAt: run.endedAt,
  };
}

/** Compact view used by list_runs. */
export function summarizeRun(run: Run) {
  return {
    id: run.id,
    kind: run.kind,
    status: run.status,
    agentId: run.agentId,
    scheduleId: run.scheduleId,
    projectPath: run.projectPath,
    projectId: run.projectId,
    /** The caller's title; null when none was given. */
    title: run.title,
    /** What to list the run under: the title, else the first prompt line (runLabel). */
    label: runLabel(run),
    prompt: run.prompt.length > 140 ? run.prompt.slice(0, 137) + "..." : run.prompt,
    model: run.modelUsed ?? run.modelRequested,
    /** The effort requested for the run (the agent's `effort:`); null = none passed, the CLI's default. */
    effort: run.effort ?? null,
    /** The agent CLI that ran (`claude` unless the agent sets another `harness:`). */
    harness: run.harness ?? "claude",
    /** The named account that paid (`account:` of the agent); null = the harness's default login, or an older run. */
    account: run.account ?? null,
    /** Eval bundle: the agent definition and harness (Claude Code) version this run used; null when unknown. */
    agentHash: run.agentHash,
    claudeCodeVersion: run.claudeCodeVersion,
    /** A link's project agent file (persona) at start time; null for an own agent or an older run. */
    projectAgentHash: run.projectAgentHash ?? null,
    /** The skills bundle (data/skill-bundles/<id>) the run got; null when the agent declares no skills. */
    skillsBundle: run.skillsBundle ?? null,
    claudeSessionId: run.claudeSessionId,
    createdAt: run.createdAt,
    durationMs: run.durationMs,
    costUsd: run.costUsd,
    /** `subscription` = costUsd is reported by Claude Code, not billed; null = unknown (older run). */
    billingType: run.billingType,
    /** What costUsd is: "Cost" (billed on an API key) or "API value" (subscription or unknown). */
    costLabel: runCostLabel(run.billingType),
    /** reported | estimated | unpriced once the run ended; null while it runs. */
    costStatus: run.costStatus ?? null,
    /** The run's token totals; what `duskfleet runs` shows for an unpriced run. Null when not recorded. */
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    numTurns: run.numTurns,
    toolCalls: run.toolCalls,
    deniedTools: run.deniedTools,
    mcpAllowListedMissing: run.mcp.allowListedMissing,
    needsReview: run.reviewReasons.length > 0,
    reviewReasons: run.reviewReasons,
    humanIntervention: run.humanIntervention,
    contextExhausted: run.contextExhausted,
    terminationReason: run.terminationReason,
    /** Why it failed, as a code (auth_required, provider_quota, ...); null when unknown. */
    errorCode: run.errorCode,
    errorFamily: run.errorFamily,
    errorDetail: run.errorDetail,
    /** Outcome and cost of the wrap-up pass after a budget exhaustion; null when there was none. */
    wrapUp: summarizeWrapUp(run),
    /** The run whose session this one resumed (on_failure: resume_once); null for a fresh run. */
    resumedFromRunId: run.resumedFromRunId,
    /** The run whose session this one continued (resume_run_id, a schedule's continue); null otherwise. */
    continuedFromRunId: run.continuedFromRunId,
    retries: run.retries,
    error: run.error,
  };
}

/** A run ended in a way `on_failure: resume_once` retries: out of budget or out of time, with a session to resume. */
export function isResumable(run: Pick<Run, "status" | "terminationReason" | "claudeSessionId">): boolean {
  if (!run.claudeSessionId) return false;
  return run.status === "timed_out" || (run.status === "failed" && isBudgetExhausted(run.terminationReason));
}

/**
 * Why `run` cannot be continued (run_agent `resume_run_id`, a schedule's `continue`), or null when
 * it can: any ended run with a Claude session, except a cancelled one and one that exhausted its
 * context (resuming a full session fails at once; this is also what keeps a continuing schedule
 * from growing its context forever).
 */
export function continueRefusal(
  run: Pick<Run, "id" | "status" | "claudeSessionId" | "contextExhausted" | "reviewReasons">,
): string | null {
  if (!isTerminal(run.status)) return `run ${run.id} is still ${run.status}; only an ended run can be continued`;
  if (run.status === "cancelled") return `run ${run.id} was cancelled; a cancelled run is not continued`;
  if (run.contextExhausted || run.reviewReasons.includes("context_exhausted"))
    return `run ${run.id} exhausted its context; resuming a full session fails at once`;
  if (!run.claudeSessionId) return `run ${run.id} has no Claude session to continue`;
  return null;
}

export function summarizeWrapUp(
  run: Pick<Run, "phases">,
): { outcome: RunPhase["outcome"]; costUsd: number | null; durationMs: number } | null {
  const w = wrapUpPhase(run);
  return w ? { outcome: w.outcome, costUsd: w.costUsd, durationMs: w.durationMs } : null;
}
