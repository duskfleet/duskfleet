import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_HARNESS } from "../config/types.js";
import { capEventJson, DEFAULT_MAX_EVENT_BYTES } from "../execution/log-caps.js";
import type { DeniedTool, RunMcpInfo, SubagentRecord, SubagentStatus, UsageByModel } from "../execution/types.js";
import type { RunDiff } from "../git/diff.js";
import type { ArtifactFinding, ArtifactKind, ArtifactSource, RunArtifact } from "../observability/artifacts.js";
import { COST_STATUSES, type CostStatus } from "../observability/billing.js";
import { FAILURE_CODES, FAILURE_FAMILY, type FailureCode, type FailureDetail } from "../observability/failure.js";
import type {
  ReviewReason,
  Run,
  RunAgent,
  RunEvent,
  RunKind,
  RunPhase,
  RunStatus,
  RunSummary,
} from "../observability/run.js";
import { BudgetRepository } from "./budgets.js";
import { ColourRepository } from "./colours.js";

/** Row shape as SQLite returns it. */
interface RunRow {
  id: string;
  agent_id: string;
  project_path: string;
  project_id: string | null;
  prompt: string;
  model_requested: string | null;
  model_used: string | null;
  status: string;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  claude_session_id: string | null;
  permission_mode: string;
  command_json: string;
  exit_code: number | null;
  termination_reason: string | null;
  error: string | null;
  result_text: string | null;
  num_turns: number | null;
  tool_calls: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  usage_by_model_json: string | null;
  cost_usd: number | null;
  permission_denials: number | null;
  denied_tools_json: string | null;
  mcp_json: string | null;
  human_intervention: number;
  context_exhausted: number;
  retries: number;
  log_path: string | null;
  raw_result_json: string | null;
  schedule_id: string | null;
  owner: string | null;
  phases_json: string | null;
  review_reasons_json: string | null;
  resumed_from_run_id: string | null;
  kind: string | null;
  billing_type: string | null;
  cost_status: string | null;
  error_code: string | null;
  error_family: string | null;
  error_detail_json: string | null;
  agent_hash: string | null;
  claude_code_version: string | null;
  last_event_at: string | null;
  continued_from_run_id: string | null;
  title: string | null;
  max_budget_usd: number | null;
  log_bytes?: number | null;
  log_sha256?: string | null;
  log_truncated?: number | null;
  skills_bundle: string | null;
  sandbox_violations?: number | null;
  harness?: string | null;
  project_agent_hash?: string | null;
  effort?: string | null;
  account?: string | null;
}

function rowToRun(r: RunRow): Run {
  return {
    id: r.id,
    agentId: r.agent_id,
    projectPath: r.project_path,
    projectId: r.project_id,
    prompt: r.prompt,
    title: r.title ?? null,
    modelRequested: r.model_requested,
    modelUsed: r.model_used,
    effort: r.effort ?? null,
    status: r.status as RunStatus,
    createdAt: r.created_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: r.duration_ms,
    claudeSessionId: r.claude_session_id,
    permissionMode: r.permission_mode,
    command: JSON.parse(r.command_json),
    exitCode: r.exit_code,
    terminationReason: r.termination_reason,
    error: r.error,
    resultText: r.result_text,
    numTurns: r.num_turns,
    toolCalls: r.tool_calls,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    usageByModel: parseUsageByModel(r.usage_by_model_json),
    costUsd: r.cost_usd,
    permissionDenials: r.permission_denials,
    deniedTools: safeParse(r.denied_tools_json),
    sandboxViolations: r.sandbox_violations ?? null,
    mcp: parseMcp(r.mcp_json),
    humanIntervention: r.human_intervention === 1,
    contextExhausted: r.context_exhausted === 1,
    ...parseFailure(r),
    retries: r.retries,
    logPath: r.log_path,
    rawResultJson: r.raw_result_json,
    scheduleId: r.schedule_id ?? null,
    owner: r.owner ?? null,
    phases: parsePhases(r.phases_json),
    reviewReasons: parseReasons(r.review_reasons_json),
    resumedFromRunId: r.resumed_from_run_id ?? null,
    kind: r.kind === "gate" ? "gate" : "run",
    billingType:
      r.billing_type === "api" || r.billing_type === "subscription" || r.billing_type === "local"
        ? r.billing_type
        : null,
    costStatus: (COST_STATUSES as readonly string[]).includes(r.cost_status ?? "")
      ? (r.cost_status as CostStatus)
      : null,
    maxBudgetUsd: r.max_budget_usd ?? null,
    agentHash: r.agent_hash ?? null,
    claudeCodeVersion: r.claude_code_version ?? null,
    lastEventAt: r.last_event_at ?? null,
    continuedFromRunId: r.continued_from_run_id ?? null,
    logBytes: r.log_bytes ?? null,
    logSha256: r.log_sha256 ?? null,
    logTruncated: r.log_truncated === null || r.log_truncated === undefined ? null : r.log_truncated === 1,
    skillsBundle: r.skills_bundle ?? null,
    harness: r.harness ?? DEFAULT_HARNESS,
    projectAgentHash: r.project_agent_hash ?? null,
    account: r.account ?? null,
  };
}

/** NULL until the run is terminal (and for rows written before migration 8 that the backfill did not reach). */
function parseReasons(json: string | null | undefined): ReviewReason[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is ReviewReason => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** NULL for rows before migration 15 and for runs without a known failure; an unknown code reads as none. */
function parseFailure(r: RunRow): Pick<Run, "errorCode" | "errorFamily" | "errorDetail"> {
  const code = (FAILURE_CODES as readonly string[]).includes(r.error_code ?? "") ? (r.error_code as FailureCode) : null;
  if (!code) return { errorCode: null, errorFamily: null, errorDetail: null };
  let detail: FailureDetail | null = null;
  if (r.error_detail_json) {
    try {
      const v = JSON.parse(r.error_detail_json);
      if (typeof v === "object" && v !== null && !Array.isArray(v)) detail = v as FailureDetail;
    } catch {
      /* keep null */
    }
  }
  return { errorCode: code, errorFamily: FAILURE_FAMILY[code], errorDetail: detail };
}

/** NULL for rows before migration 13 and for runs whose result had no modelUsage. */
function parseUsageByModel(json: string | null | undefined): UsageByModel | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as UsageByModel) : null;
  } catch {
    return null;
  }
}

function parsePhases(json: string | null | undefined): RunPhase[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? (v as RunPhase[]) : [];
  } catch {
    return [];
  }
}

export interface ListRunsFilter {
  status?: RunStatus;
  /** Only real runs or only gate runs; both when omitted. */
  kind?: RunKind;
  agentId?: string;
  projectPath?: string;
  /** How the run ended, by the stored review verdict (`RUN_OUTCOMES`). */
  outcome?: RunOutcome;
  /** Only runs whose stored review reasons include this one. */
  reason?: ReviewReason;
  limit?: number;
}

/**
 * Outcome buckets of the runs list: `needs_review` is every run with a stored review reason;
 * the other three split the finished runs (clean + completed_review + failed = finished).
 */
export const RUN_OUTCOMES = ["needs_review", "clean", "completed_review", "failed"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** Fields that change after creation. Everything not listed is immutable. */
export type RunPatch = Partial<
  Pick<
    Run,
    | "status"
    | "startedAt"
    | "endedAt"
    | "durationMs"
    | "modelUsed"
    | "claudeSessionId"
    | "exitCode"
    | "terminationReason"
    | "error"
    | "resultText"
    | "numTurns"
    | "toolCalls"
    | "inputTokens"
    | "outputTokens"
    | "cacheReadTokens"
    | "cacheCreationTokens"
    | "usageByModel"
    | "costUsd"
    | "permissionDenials"
    | "deniedTools"
    | "sandboxViolations"
    | "mcp"
    | "humanIntervention"
    | "contextExhausted"
    | "errorCode"
    | "errorFamily"
    | "errorDetail"
    | "retries"
    | "logPath"
    | "rawResultJson"
    | "command"
    | "phases"
    | "reviewReasons"
    | "billingType"
    | "costStatus"
    | "claudeCodeVersion"
    | "lastEventAt"
    | "continuedFromRunId"
    | "logBytes"
    | "logSha256"
    | "logTruncated"
  >
>;

const PATCH_COLUMNS: Record<keyof RunPatch, string> = {
  status: "status",
  startedAt: "started_at",
  endedAt: "ended_at",
  durationMs: "duration_ms",
  modelUsed: "model_used",
  claudeSessionId: "claude_session_id",
  exitCode: "exit_code",
  terminationReason: "termination_reason",
  error: "error",
  resultText: "result_text",
  numTurns: "num_turns",
  toolCalls: "tool_calls",
  inputTokens: "input_tokens",
  outputTokens: "output_tokens",
  cacheReadTokens: "cache_read_tokens",
  cacheCreationTokens: "cache_creation_tokens",
  usageByModel: "usage_by_model_json",
  costUsd: "cost_usd",
  permissionDenials: "permission_denials",
  deniedTools: "denied_tools_json",
  sandboxViolations: "sandbox_violations",
  mcp: "mcp_json",
  humanIntervention: "human_intervention",
  contextExhausted: "context_exhausted",
  errorCode: "error_code",
  errorFamily: "error_family",
  errorDetail: "error_detail_json",
  retries: "retries",
  logPath: "log_path",
  rawResultJson: "raw_result_json",
  command: "command_json",
  phases: "phases_json",
  reviewReasons: "review_reasons_json",
  billingType: "billing_type",
  costStatus: "cost_status",
  claudeCodeVersion: "claude_code_version",
  lastEventAt: "last_event_at",
  continuedFromRunId: "continued_from_run_id",
  logBytes: "log_bytes",
  logSha256: "log_sha256",
  logTruncated: "log_truncated",
};

/**
 * "This run needs review" as a boolean expression over the `runs` table, for the aggregate
 * queries (overview KPIs, agent stats). It reads the reasons `RunManager` stored at the
 * terminal transition, the same value `Run.reviewReasons` exposes: no second copy of the rule.
 */
export const NEEDS_REVIEW_SQL = `(COALESCE(review_reasons_json, '[]') <> '[]')`;

const OUTCOME_SQL: Record<RunOutcome, string> = {
  needs_review: NEEDS_REVIEW_SQL,
  clean: `(status = 'completed' AND NOT ${NEEDS_REVIEW_SQL})`,
  completed_review: `(status = 'completed' AND ${NEEDS_REVIEW_SQL})`,
  failed: `(status IN ('failed','timed_out','cancelled'))`,
};

const SUMMARY_COLUMNS = "id, status, review_reasons_json, termination_reason, cost_usd, ended_at";
type SummaryRow = Pick<
  RunRow,
  "id" | "status" | "review_reasons_json" | "termination_reason" | "cost_usd" | "ended_at"
>;

function rowToSummary(r: SummaryRow): RunSummary {
  return {
    id: r.id,
    status: r.status as RunStatus,
    reviewReasons: parseReasons(r.review_reasons_json),
    terminationReason: r.termination_reason,
    costUsd: r.cost_usd,
    endedAt: r.ended_at,
  };
}

export class RunRepository {
  /** Budgets live in the same database; RunManager.startRun checks them before every spawn. */
  readonly budgets: BudgetRepository;
  /** The agent mark's stored colours (migration 37): the tools and the CLI reach them through RunManager. */
  readonly colours: ColourRepository;

  constructor(private readonly db: DatabaseSync) {
    this.budgets = new BudgetRepository(db);
    this.colours = new ColourRepository(db);
  }

  insert(run: Run): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, agent_id, project_path, project_id, prompt, model_requested, model_used, status,
           created_at, started_at, ended_at, duration_ms, claude_session_id, permission_mode, command_json,
           exit_code, termination_reason, error, result_text, num_turns, tool_calls, input_tokens, output_tokens,
           cache_read_tokens, cache_creation_tokens, cost_usd, permission_denials, denied_tools_json, mcp_json, human_intervention,
           context_exhausted, retries, log_path, raw_result_json, schedule_id, owner, phases_json, review_reasons_json, resumed_from_run_id, kind,
           usage_by_model_json, billing_type, error_code, error_family, error_detail_json, agent_hash, claude_code_version,
           last_event_at, continued_from_run_id, title, cost_status, max_budget_usd, skills_bundle, harness, project_agent_hash, effort,
           account)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.agentId,
        run.projectPath,
        run.projectId,
        run.prompt,
        run.modelRequested,
        run.modelUsed,
        run.status,
        run.createdAt,
        run.startedAt,
        run.endedAt,
        run.durationMs,
        run.claudeSessionId,
        run.permissionMode,
        JSON.stringify(run.command),
        run.exitCode,
        run.terminationReason,
        run.error,
        run.resultText,
        run.numTurns,
        run.toolCalls,
        run.inputTokens,
        run.outputTokens,
        run.cacheReadTokens,
        run.cacheCreationTokens,
        run.costUsd,
        run.permissionDenials,
        JSON.stringify(run.deniedTools ?? []),
        JSON.stringify(run.mcp ?? EMPTY_MCP),
        run.humanIntervention ? 1 : 0,
        run.contextExhausted ? 1 : 0,
        run.retries,
        run.logPath,
        run.rawResultJson,
        run.scheduleId,
        run.owner,
        JSON.stringify(run.phases ?? []),
        run.reviewReasons?.length ? JSON.stringify(run.reviewReasons) : null,
        run.resumedFromRunId ?? null,
        run.kind ?? "run",
        run.usageByModel ? JSON.stringify(run.usageByModel) : null,
        run.billingType ?? null,
        run.errorCode ?? null,
        run.errorFamily ?? null,
        run.errorDetail ? JSON.stringify(run.errorDetail) : null,
        run.agentHash ?? null,
        run.claudeCodeVersion ?? null,
        run.lastEventAt ?? null,
        run.continuedFromRunId ?? null,
        run.title ?? null,
        run.costStatus ?? null,
        run.maxBudgetUsd ?? null,
        run.skillsBundle ?? null,
        run.harness ?? DEFAULT_HARNESS,
        run.projectAgentHash ?? null,
        run.effort ?? null,
        run.account ?? null,
      );
  }

  /**
   * The run the schedule started before `before` for the same agent (not a gate run, whatever its
   * status): what a fire's project agent hash is compared with. Null for the schedule's first run,
   * and for the first run after the schedule was switched to another agent (two agents' files are
   * not compared).
   */
  previousRunOfSchedule(scheduleId: string, before: Pick<Run, "id" | "createdAt" | "agentId">): Run | null {
    const row = this.db
      .prepare(
        // Same created_at: the earlier insert wins (the row of `before` may not exist yet: any rowid then).
        `SELECT * FROM runs WHERE schedule_id = ? AND agent_id = ? AND kind = 'run' AND id <> ?
           AND (created_at < ? OR (created_at = ?
             AND rowid < COALESCE((SELECT rowid FROM runs WHERE id = ?), 9223372036854775807)))
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(scheduleId, before.agentId, before.id, before.createdAt, before.createdAt, before.id) as unknown as
      | RunRow
      | undefined;
    return row ? rowToRun(row) : null;
  }

  /** The run that resumed `runId` (on_failure: resume_once), or null. At most one exists: a resume is tried once. */
  resumedBy(runId: string): Run | null {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE resumed_from_run_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(runId) as unknown as RunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /**
   * The schedule's most recent ended run (not a gate run), whatever its outcome: what a schedule
   * with `continue: true` continues. Null before its first run ended.
   */
  lastEndedRunOfSchedule(scheduleId: string): Run | null {
    const row = this.db
      .prepare(
        `SELECT * FROM runs WHERE schedule_id = ? AND kind = 'run' AND status IN ('completed', 'failed', 'cancelled', 'timed_out')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(scheduleId) as unknown as RunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /**
   * The newest run owned by a process on `host` that says something about the account's usage
   * limit: one that failed on it (error_code provider_quota) or one that completed (the limit had
   * lifted by then). Other failures prove nothing either way and are skipped. The host is matched
   * in SQL on the owner `role@host:pid` (as `parseHolder` reads it), so other hosts' runs sharing
   * the DB cannot hide this one's. NULL owners (older builds) never match. Only runs of `harness`
   * count (each agent CLI has its own account limit); it has no default on purpose (#615). Only
   * runs of `account` count too (#645: a named account is its own login or key, so its own limit;
   * null = the harness's default login, matched with `IS` so NULL equals NULL); no default either.
   * Runs on an endpoint account (`billing_type = 'local'`, #667) use no vendor account: they never
   * count, not even when the account of that name became a hosted one since.
   */
  lastQuotaSignalOnHost(host: string, harness: string, account: string | null): Run | null {
    const row = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE owner IS NOT NULL
           AND substr(owner, instr(owner, '@') + 1, length(?) + 1) = ? || ':'
           AND harness = ?
           AND account IS ?
           AND COALESCE(billing_type, '') <> 'local'
           AND (status = 'completed' OR error_code = 'provider_quota')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(host, host, harness, account) as unknown as RunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /** The runs that continued `runId`'s session (run_agent resume_run_id, a schedule's continue), oldest first. */
  continuedBy(runId: string): Run[] {
    return (
      this.db
        .prepare("SELECT * FROM runs WHERE continued_from_run_id = ? ORDER BY created_at ASC")
        .all(runId) as unknown as RunRow[]
    ).map(rowToRun);
  }

  /** A resume that never started (spawn failure) drops its link, so the original can be resumed again. */
  releaseResumeClaim(runId: string): void {
    this.db.prepare("UPDATE runs SET resumed_from_run_id = NULL WHERE id = ?").run(runId);
  }

  /** For a list page: id → id of the run that resumed it, for every id that has one. */
  resumedByMany(ids: string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT id, resumed_from_run_id FROM runs WHERE resumed_from_run_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at ASC`,
      )
      .all(...ids) as Array<{ id: string; resumed_from_run_id: string }>;
    for (const r of rows) out.set(r.resumed_from_run_id, r.id);
    return out;
  }

  update(id: string, patch: RunPatch): void {
    this.updateWhere(id, patch, null);
  }

  /**
   * Apply the patch only while the row still has status `expected` (compare-and-set
   * between processes sharing the database). Returns false when another writer got there first.
   */
  updateIfStatus(id: string, expected: RunStatus, patch: RunPatch): boolean {
    return this.updateWhere(id, patch, expected);
  }

  private updateWhere(id: string, patch: RunPatch, expected: RunStatus | null): boolean {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, value] of Object.entries(patch) as Array<[keyof RunPatch, unknown]>) {
      if (value === undefined) continue;
      sets.push(`${PATCH_COLUMNS[key]} = ?`);
      if (typeof value === "boolean") values.push(value ? 1 : 0);
      else if (typeof value === "object" && value !== null) values.push(JSON.stringify(value));
      else values.push(value as string | number | null);
    }
    if (sets.length === 0) return false;
    values.push(id);
    let where = "id = ?";
    if (expected !== null) {
      where += " AND status = ?";
      values.push(expected);
    }
    const r = this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE ${where}`).run(...values);
    return Number(r.changes) > 0;
  }

  get(id: string): Run | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as RunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /** Ids starting with `prefix` (the short ids lists show), at most `limit`. */
  idsWithPrefix(prefix: string, limit = 2): string[] {
    if (prefix === "") return [];
    const rows = this.db
      .prepare("SELECT id FROM runs WHERE substr(id, 1, length(?)) = ? ORDER BY created_at DESC LIMIT ?")
      .all(prefix, prefix, limit) as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  list(filter: ListRunsFilter = {}): Run[] {
    const where: string[] = [];
    const values: Array<string | number> = [];
    if (filter.status) {
      where.push("status = ?");
      values.push(filter.status);
    }
    if (filter.agentId) {
      where.push("agent_id = ?");
      values.push(filter.agentId);
    }
    if (filter.kind) {
      where.push("kind = ?");
      values.push(filter.kind);
    }
    if (filter.projectPath) {
      where.push("project_path = ?");
      values.push(filter.projectPath);
    }
    if (filter.outcome) where.push(OUTCOME_SQL[filter.outcome]);
    if (filter.reason) {
      where.push("EXISTS (SELECT 1 FROM json_each(COALESCE(review_reasons_json, '[]')) WHERE value = ?)");
      values.push(filter.reason);
    }
    // A non-finite limit (NaN from a caller's Number("abc")) is the default; a fraction is floored:
    // node:sqlite refuses to bind either as `LIMIT ?` (#529).
    const requested = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.floor(filter.limit) : 20;
    const limit = Math.min(Math.max(requested, 1), 200);
    values.push(limit);
    const sql = `SELECT * FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...values) as unknown as RunRow[]).map(rowToRun);
  }

  listByStatus(status: RunStatus): Run[] {
    return (this.db.prepare("SELECT * FROM runs WHERE status = ?").all(status) as unknown as RunRow[]).map(rowToRun);
  }

  /**
   * Runs of an agent created at or after `sinceIso` (every kind and outcome) and their recorded
   * cost (runs still going, or that never reported one, add 0). The daily caps read it.
   */
  agentUsageSince(agentId: string, sinceIso: string): { runs: number; costUsd: number } {
    const r = this.db
      .prepare("SELECT COUNT(*) AS runs, SUM(cost_usd) AS cost FROM runs WHERE agent_id = ? AND created_at >= ?")
      .get(agentId, sinceIso) as { runs: number; cost: number | null };
    return { runs: r.runs, costUsd: r.cost ?? 0 };
  }

  /** How the given runs ended, in one query and without their result blobs. Unknown ids are left out. */
  summaries(ids: string[]): RunSummary[] {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const marks = unique.map(() => "?").join(", ");
    return (
      this.db
        .prepare(`SELECT ${SUMMARY_COLUMNS} FROM runs WHERE id IN (${marks})`)
        .all(...unique) as unknown as SummaryRow[]
    ).map(rowToSummary);
  }

  /**
   * Cap of one stored payload (`claude.max_event_bytes`); `RunManager` keeps it in step with the
   * config. Over it the payload is cut by `capEventJson` (envelope kept, `truncated: true`).
   * The `diff` event is exempt: `diff()` reads it back as a typed `RunDiff`, and it is already
   * bounded (DIFF_MAX_FILES entries, the patch itself lives in a file).
   */
  maxEventBytes = DEFAULT_MAX_EVENT_BYTES;

  addEvent(runId: string, type: RunEvent["type"], payload: unknown, agentId: string | null = null): void {
    let stored: string | null = null;
    if (payload !== undefined) {
      stored = type === "diff" ? JSON.stringify(payload) : capEventJson(payload, this.maxEventBytes);
    }
    this.db
      .prepare("INSERT INTO run_events (run_id, ts, type, payload, agent_id) VALUES (?, ?, ?, ?, ?)")
      .run(runId, new Date().toISOString(), type, stored, agentId);
  }

  events(runId: string, limit = 200): RunEvent[] {
    const rows = this.db
      .prepare(
        "SELECT id, run_id, ts, type, payload, agent_id FROM run_events WHERE run_id = ? ORDER BY id ASC LIMIT ?",
      )
      .all(runId, limit) as Array<{
      id: number;
      run_id: string;
      ts: string;
      type: RunEvent["type"];
      payload: string | null;
      agent_id: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      ts: r.ts,
      type: r.type,
      payload: r.payload === null ? null : JSON.parse(r.payload),
      agentId: r.agent_id ?? null,
    }));
  }

  /** The `diff` event's payload (what the run changed in git), or null; read apart from `events`, whose limit may cut it. */
  diff(runId: string): RunDiff | null {
    const row = this.db
      .prepare("SELECT payload FROM run_events WHERE run_id = ? AND type = 'diff' ORDER BY id DESC LIMIT 1")
      .get(runId) as { payload: string | null } | undefined;
    return row?.payload ? (JSON.parse(row.payload) as RunDiff) : null;
  }

  /** Insert or refresh one subagent invocation. Idempotent on (run_id, agent_id). */
  upsertAgent(runId: string, s: SubagentRecord, definitionHash: string | null): void {
    this.db
      .prepare(
        `INSERT INTO run_agents (run_id, agent_id, parent_tool_use_id, parent_agent_id, subagent_type, description, prompt,
           result_text, status, model, started_at, ended_at, duration_ms, tool_calls, tools_json,
           input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens, definition_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (run_id, agent_id) DO UPDATE SET
           parent_tool_use_id = excluded.parent_tool_use_id, parent_agent_id = excluded.parent_agent_id,
           subagent_type = excluded.subagent_type, description = excluded.description,
           prompt = COALESCE(excluded.prompt, run_agents.prompt), result_text = excluded.result_text,
           status = excluded.status, model = excluded.model, ended_at = excluded.ended_at,
           duration_ms = excluded.duration_ms, tool_calls = excluded.tool_calls, tools_json = excluded.tools_json,
           input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
           cache_read_tokens = excluded.cache_read_tokens, cache_creation_tokens = excluded.cache_creation_tokens,
           total_tokens = excluded.total_tokens, started_at = excluded.started_at,
           definition_hash = COALESCE(excluded.definition_hash, run_agents.definition_hash)`,
      )
      .run(
        runId,
        s.agentId,
        s.parentToolUseId,
        s.parentAgentId,
        s.subagentType,
        s.description,
        s.prompt,
        s.resultText,
        s.status,
        s.model,
        s.startedAt,
        s.endedAt,
        s.durationMs,
        s.toolCalls,
        JSON.stringify(s.tools),
        s.usage.inputTokens,
        s.usage.outputTokens,
        s.usage.cacheReadTokens,
        s.usage.cacheCreationTokens,
        s.totalTokens,
        definitionHash,
      );
  }

  /** Ids of finished runs with a log and at least one subagent row (the subagent backfill's candidates). */
  finishedRunIdsWithAgents(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT r.id FROM runs r JOIN run_agents a ON a.run_id = r.id
         WHERE r.status IN ('completed', 'failed', 'cancelled', 'timed_out') AND r.log_path IS NOT NULL`,
      )
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Store what a run produced (observability/artifacts.ts). A (kind, value) already stored for the run is skipped. */
  addArtifacts(runId: string, findings: ArtifactFinding[]): void {
    const insert = this.db.prepare(
      "INSERT INTO run_artifacts (run_id, kind, value, source, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id, kind, value) DO NOTHING",
    );
    const now = new Date().toISOString();
    for (const f of findings) insert.run(runId, f.kind, f.value, f.source, now);
  }

  /** What a run produced, in the order it was recorded. */
  listArtifacts(runId: string): RunArtifact[] {
    const rows = this.db
      .prepare("SELECT id, run_id, kind, value, source, created_at FROM run_artifacts WHERE run_id = ? ORDER BY id ASC")
      .all(runId) as Array<{
      id: number;
      run_id: string;
      kind: ArtifactKind;
      value: string;
      source: ArtifactSource;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      kind: r.kind,
      value: r.value,
      source: r.source,
      createdAt: r.created_at,
    }));
  }

  /** Subagent invocations of a run, in start order. */
  agents(runId: string): RunAgent[] {
    return (
      this.db
        .prepare("SELECT * FROM run_agents WHERE run_id = ? ORDER BY id ASC")
        .all(runId) as unknown as RunAgentRow[]
    ).map(rowToRunAgent);
  }
}

interface RunAgentRow {
  run_id: string;
  agent_id: string;
  parent_tool_use_id: string | null;
  parent_agent_id: string | null;
  subagent_type: string;
  description: string | null;
  prompt: string | null;
  result_text: string | null;
  status: string;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  tool_calls: number;
  tools_json: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  total_tokens: number | null;
  definition_hash: string | null;
}

function rowToRunAgent(r: RunAgentRow): RunAgent {
  let tools: string[] = [];
  try {
    const v = JSON.parse(r.tools_json);
    if (Array.isArray(v)) tools = v.filter((t): t is string => typeof t === "string");
  } catch {
    /* keep [] */
  }
  return {
    runId: r.run_id,
    agentId: r.agent_id,
    parentToolUseId: r.parent_tool_use_id,
    parentAgentId: r.parent_agent_id,
    subagentType: r.subagent_type,
    description: r.description,
    prompt: r.prompt,
    resultText: r.result_text,
    status: r.status as SubagentStatus,
    model: r.model,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: r.duration_ms,
    toolCalls: r.tool_calls,
    tools,
    usage: {
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheCreationTokens: r.cache_creation_tokens,
    },
    totalTokens: r.total_tokens,
    definitionHash: r.definition_hash,
  };
}

function safeParse(json: string | null): DeniedTool[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const EMPTY_MCP: RunMcpInfo = { mounted: [], used: [], allowListedMissing: [] };

function parseMcp(json: string | null): RunMcpInfo {
  if (!json) return { ...EMPTY_MCP };
  try {
    const v = JSON.parse(json) as Partial<RunMcpInfo>;
    return {
      mounted: Array.isArray(v.mounted) ? v.mounted : [],
      used: Array.isArray(v.used) ? v.used : [],
      allowListedMissing: Array.isArray(v.allowListedMissing) ? v.allowListedMissing : [],
    };
  } catch {
    return { ...EMPTY_MCP };
  }
}
