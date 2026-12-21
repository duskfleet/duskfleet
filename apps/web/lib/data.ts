/**
 * Server-only data access for the dashboard. Reads the same config/ and
 * data/duskfleet.db the MCP server uses. The dashboard never mutates runs;
 * cancelling goes through the MCP server (cancel_run) or the CLI. Its writes
 * are server actions on user agent files (app/agents/actions.ts), on the mark colours
 * (app/agents/colour-actions.ts), on
 * schedule rows (app/schedules/actions.ts), on config/duskfleet.yaml
 * (app/settings/actions.ts) and on the Alerts "seen" marks (app/attention/actions.ts),
 * all on the core API.
 */
import "server-only";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AGENT_COLOURS,
  AttentionAckRepository,
  agentBudget,
  type BudgetStatus,
  budgetForScope,
  budgetStatuses,
  ColourRepository,
  type CostSeries,
  type CostSplit,
  type CostSplitBy,
  type CostStatus,
  claudeCodeAddArgs,
  compareProjectAgent,
  costSeries,
  type DuskFleetConfig,
  describeCron,
  desktopConfigPath,
  desktopSnippet,
  findRepoRoot,
  isEndpointAgent,
  type ListRunsFilter,
  listProjectAgents,
  loadAgentDir,
  loadConfig,
  MIXED_MODEL,
  markColours,
  mcpServerConfig,
  NEEDS_REVIEW_SQL,
  nextFire,
  type OutcomeSeries,
  openDatabase,
  outcomeSeries,
  PROJECT_COLOURS,
  type ProjectAgentInfo,
  parseCron,
  type ReviewReason,
  type Run,
  type RunOutcome,
  RunRepository,
  type RunStatus,
  realOrRaw,
  recentReviewReasons,
  resolveClaudeBinary,
  resolveCodexBinary,
  resolveConfigDir,
  resolveCopilotBinary,
  resolveCursorBinary,
  ScheduleRepository,
  SHIPPED_HARNESSES,
  scheduleIdleStats,
  scheduleRunState,
  scopeRunPath,
  shellLine,
  type TrendRange,
  utcDayStart,
  utcMonthStart,
} from "@duskfleet/core";
import { type AccountsView, accountLocation, accountsView } from "./accounts";
import {
  ATTENTION_WINDOW_MS,
  type AttentionPersonaChange,
  type AttentionSection,
  type AttentionView,
  applySeen,
  attentionSections,
} from "./attention";
import { cliCommand, detectInstall, type Install, usableMcpEntry } from "./cli";
import { type CostStatusCounts, sumCostStatus } from "./cost-cell";
import { tildePath } from "./format";
import { type AccountInfo, DEFAULT_HARNESS_NAME, type HostHarnesses, harnessInfo } from "./harness";
import { linkTarget } from "./link-target";
import { type MarkLookup, markLookup, type PickerOption, pickerOptions } from "./marks";
import { type QuotaReset, type QuotaResetRow, quotaResets } from "./quota";
import { ACTIVE_SQL, ACTIVE_STATUSES, RUNNING_COUNT_SQL } from "./running";
import { costModel, listScoped, scopeList } from "./scope";
import { mergeSeries } from "./trends";
import { USAGE_DAYS, type UsageWindow } from "./usage";

interface Services {
  configDir: string;
  db: DatabaseSync;
  runs: RunRepository;
  schedules: ScheduleRepository;
}

// One DB handle per process (cached across hot reloads in dev).
const g = globalThis as unknown as { __duskfleet_v3?: Services };

export function services(): Services {
  if (!g.__duskfleet_v3) {
    const configDir = resolveConfigDir(process.cwd());
    const config = loadConfig(configDir);
    const db = openDatabase(config.dataDir);
    g.__duskfleet_v3 = { configDir, db, runs: new RunRepository(db), schedules: new ScheduleRepository(db) };
  }
  return g.__duskfleet_v3;
}

/** Config is re-read on every request so edits under config/ show up immediately. */
export function config(): DuskFleetConfig {
  return loadConfig(services().configDir);
}

/** Monthly budgets (UTC month) past their warn threshold or spent, most spent first. A pure read. */
export function budgetAlerts(): Array<BudgetStatus & { cost: CostSplit }> {
  const { db } = services();
  const cfg = config();
  return budgetStatuses(services().runs.budgets, cfg)
    .filter((b) => b.state !== "ok")
    .sort((a, b) => b.percent - a.percent)
    .map((b) => {
      // The billed part of spentUsd, same scope and month as the budget counts it (budgets.spentSince).
      const scope =
        b.scope === "global"
          ? { sql: "", args: [] as Array<string | null> }
          : b.scope === "agent"
            ? { sql: "AND agent_id = ?", args: [b.scopeId] }
            : {
                sql: "AND (project_id = ? OR project_path = ?)",
                // The realpath, as runs store it, not the registry path (it may go through a symlink, #544).
                args: [b.scopeId, scopeRunPath(cfg, b)],
              };
      const r = db
        .prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS total, COALESCE(SUM(${API_COST_SQL}), 0) AS api
           FROM runs WHERE created_at >= ? ${scope.sql}`,
        )
        .get(b.periodStart, ...scope.args) as { total: number; api: number };
      return { ...b, cost: split(r.total, r.api) };
    });
}

/**
 * What a linked agent (`claude_agent` / `project_agent`) adopts from the project's own agent
 * file in its harness's folder (`.claude/agents/<name>.md`, `.github/agents/<name>.agent.md`).
 * `found: false` means the link points at a name the project does not define, which `run_agent`
 * would refuse.
 */
export interface LinkedAgentInfo {
  name: string;
  found: boolean;
  model: string | null;
  path: string | null;
  /** The project agent's own frontmatter description (what `<harness> --agent` actually runs as). */
  description: string | null;
  /** The project agent's file relative to the project root, in the agent's harness's folder. */
  file: string;
  /** What the run is: `claude --agent <name>`, `copilot --agent <name>`. */
  command: string;
}

function resolveLink(
  cfg: DuskFleetConfig,
  cache: Map<string, ProjectAgentInfo[]>,
  agent: { harness?: string | undefined; project?: string | undefined },
  name: string,
): LinkedAgentInfo {
  const target = linkTarget(agent, name);
  const miss = {
    name,
    found: false,
    model: null,
    path: null,
    description: null,
    file: target.file,
    command: target.command,
  };
  const project = agent.project ? cfg.projects.get(agent.project) : undefined;
  if (!project) return miss;
  // One read per project and harness folder.
  const key = `${project.id}\0${target.folder.dir}`;
  let list = cache.get(key);
  if (!list) {
    try {
      list = listProjectAgents(project.path, target.folder);
    } catch {
      list = [];
    }
    cache.set(key, list);
  }
  const hit = list.find((p) => p.name === name);
  return hit ? { ...miss, found: true, model: hit.model, path: hit.path, description: hit.description || null } : miss;
}

/**
 * One agent as defined now, for the run page. Resolves only its own link, so a
 * live run refreshing every 3 s does not read every linked project's agents.
 * `description` joins the agent's and the linked agent's, without repeating one.
 */
export function agentSummary(id: string): {
  id: string;
  name: string;
  claudeAgent: string | null;
  description: string;
  /** What the agent runs on now (the run page's "changed after this run" line, #499). */
  harness: string;
  model: string | null;
  account: string | null;
} | null {
  const cfg = config();
  const a = cfg.agents.get(id);
  if (!a) return null;
  const linked = a.claudeAgent ? resolveLink(cfg, new Map(), a, a.claudeAgent) : null;
  const parts = [a.description, linked?.description].filter((d): d is string => Boolean(d));
  return {
    id: a.id,
    name: a.name,
    claudeAgent: a.claudeAgent ?? null,
    description: [...new Set(parts)].join(" · "),
    harness: a.harness || DEFAULT_HARNESS_NAME,
    model: a.model ?? linked?.model ?? null,
    account: a.account ?? null,
  };
}

/** An agent file as the dashboard names it: repo-relative, `~/...`, or absolute. */
function agentFileLabeller(): (p: string) => string {
  const root = findRepoRoot(process.cwd());
  const home = homedir();
  return (p: string) =>
    root && p.startsWith(root + path.sep)
      ? path.relative(root, p)
      : home && p.startsWith(home + path.sep)
        ? "~" + p.slice(home.length)
        : p;
}

/**
 * The harnesses this host can start, as the MCP server's bootstrap registers them: Claude Code
 * always (a missing claude binary is `doctor`'s own error), the others only when their CLI resolves.
 */
export function hostHarnesses(cfg: DuskFleetConfig = config()): HostHarnesses {
  const host = new Map<string, string | null>();
  for (const name of SHIPPED_HARNESSES) {
    if (name === DEFAULT_HARNESS_NAME) host.set(name, null);
    else if (name === "copilot")
      host.set(name, resolveCopilotBinary(cfg.copilot?.binary ?? null) ? null : "GitHub Copilot CLI not found");
    else if (name === "codex")
      host.set(name, resolveCodexBinary(cfg.codex?.binary ?? null) ? null : "Codex CLI not found");
    else if (name === "cursor")
      host.set(name, resolveCursorBinary(cfg.cursor?.binary ?? null) ? null : "Cursor Agent CLI not found");
    else host.set(name, `${name} CLI not found`);
  }
  return host;
}

export function listAgents() {
  const cfg = config();
  const host = hostHarnesses(cfg);
  // A project's agent folder is read once per harness per request, not once per agent.
  const projectAgents = new Map<string, ProjectAgentInfo[]>();

  // A user file with a builtin's id overrides it: the card says so.
  // Lenient read: a broken builtin file is skipped, as in loadConfig (#462).
  const builtinIds = new Set(loadAgentDir(path.join(cfg.configDir, "agents"), "builtin").agents.keys());
  const fileLabel = agentFileLabeller();

  return [...cfg.agents.values()].map(({ systemPrompt, ...a }) => {
    const linked = a.claudeAgent ? resolveLink(cfg, projectAgents, a, a.claudeAgent) : null;
    // What a run actually starts with: this file's model overrides, otherwise
    // the project agent's own model, otherwise the Claude Code default.
    const effectiveModel = a.model ?? linked?.model ?? null;
    const modelSource: "agent" | "link" | "default" = a.model ? "agent" : linked?.model ? "link" : "default";
    return {
      ...a,
      systemPromptPreview: systemPrompt.length > 400 ? systemPrompt.slice(0, 397) + "..." : systemPrompt,
      systemPromptLength: systemPrompt.length,
      timeoutMinutes: a.timeoutMinutes ?? cfg.claude.defaultTimeoutMinutes,
      /**
       * maxBudgetUsd: the per-run cap; wrapUpReserveUsd: dollars of it held back for the wrap-up pass
       * after a budget exhaustion (0 = disabled). Both null when the harness cannot stop at a budget
       * or the agent is on an endpoint account (`onEndpoint`).
       */
      ...agentBudget(a, cfg),
      /** On an endpoint account (`base_url`, #667): a local model server, runs cost nothing. */
      onEndpoint: isEndpointAgent(a, cfg.accounts),
      maxConcurrent: a.maxConcurrent ?? cfg.maxConcurrentPerAgent,
      maxConcurrentIsDefault: (a.maxConcurrent ?? cfg.maxConcurrentPerAgent) === cfg.maxConcurrentPerAgent,
      /** Budget set by the agent file itself (null = the global default applies). */
      ownBudgetUsd: a.maxBudgetUsd ?? null,
      /** Timeout set by the agent file itself (null = the global default applies). */
      ownTimeoutMinutes: a.timeoutMinutes ?? null,
      overridesBuiltin: a.source === "user" && builtinIds.has(a.id),
      /** Repo-relative (or ~) path of the agent file, for display. */
      fileLabel: fileLabel(a.sourcePath),
      isDefault: a.id === cfg.defaultAgent,
      linked,
      effectiveModel,
      modelSource,
      /** The agent CLI it runs on (`harness:`, else claude) and whether this host can start it. */
      harnessInfo: harnessInfo(a.harness, host),
      /** Its named account (`account:`) and whether the credentials are on this host; null = default login. */
      accountInfo: agentAccountInfo(a.account, cfg),
    };
  });
}

/**
 * The account segment of an agent's label (#499): null without `account:` (the CLI's default login).
 * An account missing from `accounts:` is the agent's own refusal (doctor, the run), shown here as
 * credentials not found so the label never claims it is fine.
 */
export function agentAccountInfo(account: string | undefined, cfg: DuskFleetConfig = config()): AccountInfo | null {
  if (account === undefined) return null;
  const def = cfg.accounts?.get(account);
  if (!def) return { name: account, missing: `account ${account} is not in accounts: of duskfleet.yaml` };
  return { name: account, missing: accountLocation(def, existsSync, process.env).missing };
}

/** The read-only Accounts section of Settings (#499): `accounts:` of duskfleet.yaml with this month's spend. */
export function accountsSection(cfg: DuskFleetConfig = config()): AccountsView {
  const month = new Map<string, { usd: number; status: CostStatus }>();
  const ids = [...(cfg.accounts?.keys() ?? [])];
  if (ids.length) {
    const rows = services()
      .db.prepare(
        `SELECT account,
                COALESCE(SUM(cost_usd), 0)                         AS usd,
                COALESCE(SUM(${COST_STATUS_SQL} = 'reported'), 0)  AS reported_runs,
                COALESCE(SUM(${COST_STATUS_SQL} = 'estimated'), 0) AS estimated_runs,
                COALESCE(SUM(${COST_STATUS_SQL} = 'unpriced'), 0)  AS unpriced_runs
         FROM runs WHERE account IS NOT NULL AND created_at >= ? GROUP BY account`,
      )
      .all(utcMonthStart(new Date())) as Array<{
      account: string;
      usd: number;
      reported_runs: number;
      estimated_runs: number;
      unpriced_runs: number;
    }>;
    for (const r of rows)
      month.set(r.account, {
        usd: r.usd,
        status: sumCostStatus({
          reportedRuns: r.reported_runs,
          estimatedRuns: r.estimated_runs,
          unpricedRuns: r.unpriced_runs,
        }),
      });
  }
  return accountsView({
    accounts: [...(cfg.accounts?.values() ?? [])],
    agents: [...cfg.agents.values()],
    exists: existsSync,
    env: process.env,
    displayPath: (p) => tildePath(p, homeDir()),
    month,
    defaultHarness: DEFAULT_HARNESS_NAME,
  });
}

export interface RunsFilter {
  status?: RunStatus;
  agentId?: string;
  projectPath?: string;
  /** Any of these agents (OR); a non-empty list takes precedence over `agentId`. */
  agentIds?: string[];
  /** Any of these project folders (OR), AND the agents above. */
  projectPaths?: string[];
  /** Only runs started by this schedule (filtered in memory: no index needed for a few hundred rows). */
  scheduleId?: string;
  /** Case-insensitive substring of the prompt (in memory). */
  q?: string;
  /** Any of these models, as /costs' By model table counts them (`costModel`, in memory). */
  models?: string[];
  /** How the run ended (stored review verdict, in SQL); real runs only, like the overview counts. */
  outcome?: RunOutcome;
  /** Only runs with this stored review reason (in SQL); real runs only. */
  reason?: ReviewReason;
  limit?: number;
}

/** A run plus the label the UI shows for its project (registry id when known, else the folder name) and its linked retry, if any. */
export type RunWithProject = Run & {
  projectLabel: string;
  resumedByRunId: string | null;
  /** The run's agent's own `effort:` today (null = none), to tell an override; undefined = agent not loaded. */
  agentEffort?: string | null | undefined;
};

/** The loaded agents' own `effort:` by id (null = none set); an absent id = the agent is not loaded. */
function agentEfforts(): (agentId: string) => string | null | undefined {
  const agents = config().agents;
  return (agentId) => (agents.has(agentId) ? (agents.get(agentId)?.effort ?? null) : undefined);
}

/**
 * Older runs were recorded without `projectId` even when the path is a registered
 * project, which made the same folder show up under two labels. Resolve by path.
 */
function projectLabeller(): (run: Run) => string {
  const byPath = new Map<string, string>();
  for (const p of config().projects.values()) {
    byPath.set(p.path.replace(/\/+$/, ""), p.id);
    // Runs store the realpath; the registry path may go through a symlink (#544).
    byPath.set(realOrRaw(p.path).replace(/\/+$/, ""), p.id);
  }
  return (run) =>
    run.projectId ??
    byPath.get(run.projectPath.replace(/\/+$/, "")) ??
    run.projectPath.split("/").filter(Boolean).pop() ??
    run.projectPath;
}

export function listRuns(filter: RunsFilter = {}): RunWithProject[] {
  const { runs } = services();
  const inMemory = Boolean(filter.scheduleId || filter.q || filter.models?.length);
  const limit = filter.limit ?? 50;
  const f: ListRunsFilter = { limit: inMemory ? 200 : limit };
  if (filter.status) f.status = filter.status;
  if (filter.outcome) f.outcome = filter.outcome;
  if (filter.reason) f.reason = filter.reason;
  // The outcome KPIs and the By model counts are real runs only: a gate run must not show up under them.
  if (filter.outcome || filter.reason || filter.models?.length) f.kind = "run";
  // Core filters on one agent and one project: a multi-select asks once per (agent, project) pair.
  let list: Run[] = listScoped(
    scopeList(filter.agentId, filter.agentIds),
    scopeList(filter.projectPath, filter.projectPaths),
    f.limit ?? limit,
    (agentId, projectPath) => {
      const pair: ListRunsFilter = { ...f };
      if (agentId) pair.agentId = agentId;
      if (projectPath) pair.projectPath = projectPath;
      return runs.list(pair);
    },
  );
  if (filter.scheduleId) list = list.filter((r) => r.scheduleId === filter.scheduleId);
  if (filter.q) {
    const q = filter.q.toLowerCase();
    // the title is what the row shows (runLabel), so a search finds it too
    list = list.filter(
      (r) => r.prompt.toLowerCase().includes(q) || (r.title ?? "").toLowerCase().includes(q) || r.id.startsWith(q),
    );
  }
  if (filter.models?.length) {
    const models = new Set(filter.models);
    list = list.filter((r) => models.has(costModel(r, MIXED_MODEL)));
  }
  if (inMemory) list = list.slice(0, limit);
  const label = projectLabeller();
  const effortOf = agentEfforts();
  const resumedBy = runs.resumedByMany(list.map((r) => r.id));
  return list.map((r) => ({
    ...r,
    projectLabel: label(r),
    resumedByRunId: resumedBy.get(r.id) ?? null,
    agentEffort: effortOf(r.agentId),
  }));
}

/** How a run ended, as the agent page's Recent runs Status filter partitions them (stored review verdict). */
export type RunBucket = "running" | "review" | "clean" | "cancelled";

/** The runs not ended yet (`running` and `pending`, see lib/running.ts), newest first: the Runs page's Running list. */
export function activeRuns(filter: Omit<RunsFilter, "status"> = {}): RunWithProject[] {
  const limit = filter.limit ?? 50;
  return ACTIVE_STATUSES.flatMap((status) => listRuns({ ...filter, status, limit }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

/** How many runs are running now, across every project: the nav's Runs badge (same count as the Runs page's KPI). */
export function runningCount(): number {
  return (services().db.prepare(RUNNING_COUNT_SQL).get() as { n: number }).n;
}

const BUCKET_SQL: Record<RunBucket, string> = {
  running: `(${ACTIVE_SQL})`,
  review: `(NOT ${ACTIVE_SQL} AND ${NEEDS_REVIEW_SQL})`,
  clean: `(status = 'completed' AND NOT ${NEEDS_REVIEW_SQL})`,
  cancelled: `(NOT ${ACTIVE_SQL} AND status <> 'completed' AND NOT ${NEEDS_REVIEW_SQL})`,
};

/** One agent's newest runs in any of `buckets` (all when empty), filtered in SQL so an old rare status is still found. */
export function agentRecentRuns(agentId: string, buckets: RunBucket[], limit: number): RunWithProject[] {
  const { db, runs } = services();
  const where = buckets.length ? `AND (${buckets.map((b) => BUCKET_SQL[b]).join(" OR ")})` : "";
  const ids = db
    .prepare(`SELECT id FROM runs WHERE kind = 'run' AND agent_id = ? ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(agentId, limit) as Array<{ id: string }>;
  const list = ids.map((r) => runs.get(r.id)).filter((r): r is Run => r !== null);
  const label = projectLabeller();
  const effortOf = agentEfforts();
  const resumedBy = runs.resumedByMany(list.map((r) => r.id));
  return list.map((r) => ({
    ...r,
    projectLabel: label(r),
    resumedByRunId: resumedBy.get(r.id) ?? null,
    agentEffort: effortOf(r.agentId),
  }));
}

/** Label for a single run (detail page). */
export function projectLabel(run: Run): string {
  return projectLabeller()(run);
}

/** The user's home directory, so pages can print `~/…` instead of the full path. */
export function homeDir(): string {
  return homedir();
}

/** Neighbours of a run among the same agent's runs, for Previous / Next navigation. */
export function adjacentRuns(run: Run): {
  prev: Pick<Run, "id" | "title" | "prompt" | "createdAt"> | null;
  next: Pick<Run, "id" | "title" | "prompt" | "createdAt"> | null;
} {
  const { db } = services();
  const pick = (sql: string) => {
    const r = db.prepare(sql).get(run.agentId, run.createdAt) as
      | { id: string; title: string | null; prompt: string; created_at: string }
      | undefined;
    return r ? { id: r.id, title: r.title ?? null, prompt: r.prompt, createdAt: r.created_at } : null;
  };
  return {
    prev: pick(
      "SELECT id, title, prompt, created_at FROM runs WHERE agent_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT 1",
    ),
    next: pick(
      "SELECT id, title, prompt, created_at FROM runs WHERE agent_id = ? AND created_at > ? ORDER BY created_at ASC LIMIT 1",
    ),
  };
}

/**
 * Registered projects plus `runPath`: the realpath runs store as `project_path` (validateProjectPath),
 * which differs from the registry's `path` when that goes through a symlink (#544). Filter runs by
 * `runPath`, never by `path`.
 */
export function listProjects() {
  return [...config().projects.values()].map((p) => ({ ...p, runPath: realOrRaw(p.path) }));
}

export function getRun(id: string) {
  const { runs } = services();
  const run = runs.get(id);
  if (!run) return null;
  // Linked retry (on_failure: resume_once): the run this one resumed, and the one that resumed it.
  const resumedFrom = run.resumedFromRunId ? runs.get(run.resumedFromRunId) : null;
  const resumedBy = runs.resumedBy(id);
  // Read apart from the events: their limit may cut the diff event of a long run.
  return {
    run,
    events: runs.events(id),
    diff: runs.diff(id),
    resumedFrom,
    resumedBy,
    /** The agent's own `effort:` today, to tell an override (undefined = agent not loaded). */
    agentEffort: agentEfforts()(run.agentId),
  };
}

/** The run's patch (`<dataDir>/logs/<run id>.diff`, written by core with the diff event); null when the id would leave that directory. */
export function runPatchPath(run: Run): string | null {
  const logsDir = path.resolve(config().dataDir, "logs");
  const resolved = path.resolve(logsDir, `${run.id}.diff`);
  return resolved.startsWith(`${logsDir}${path.sep}`) ? resolved : null;
}

/** The run's JSONL log path, only when it resolves inside `<dataDir>/logs`; null otherwise. */
export function runLogPath(run: Run): string | null {
  if (!run.logPath) return null;
  const logsDir = path.resolve(config().dataDir, "logs");
  const resolved = path.resolve(run.logPath);
  return resolved.startsWith(`${logsDir}${path.sep}`) ? resolved : null;
}

export interface AgentStats {
  agentId: string;
  total: number;
  running: number;
  completed: number;
  failed: number;
  needsReview: number;
  /** Runs that reached a terminal status. */
  finished: number;
  /** Completed with nothing to review (the stored review verdict; same rule as the runs overview). */
  clean: number;
  /** The most recent finished run needs review (its stored review verdict). */
  lastNeedsReview: boolean;
  costUsd: number;
  cost: CostSplit;
  avgDurationMs: number | null;
  lastRunAt: string | null;
  /** model_used of the most recent run that reported one: what an alias like "sonnet" resolved to. */
  lastModelUsed: string | null;
}

export function agentStats(): AgentStats[] {
  const { db } = services();
  const rows = db
    .prepare(
      `SELECT agent_id,
              COUNT(*)                                          AS total,
              SUM(${ACTIVE_SQL})                                AS running,
              SUM(status = 'completed')                         AS completed,
              SUM(status IN ('failed','timed_out','cancelled')) AS failed,
              SUM(${NEEDS_REVIEW_SQL})                          AS needs_review,
              SUM(status IN ('completed','failed','timed_out','cancelled')) AS finished,
              SUM(status = 'completed' AND NOT ${NEEDS_REVIEW_SQL}) AS clean,
              COALESCE(SUM(cost_usd), 0)                        AS cost_usd,
              COALESCE(SUM(${API_COST_SQL}), 0)                 AS cost_api,
              AVG(duration_ms)                                  AS avg_duration_ms,
              MAX(created_at)                                   AS last_run_at,
              (SELECT model_used FROM runs r2 WHERE r2.agent_id = runs.agent_id AND r2.model_used IS NOT NULL
                 AND r2.model_used != '${MIXED_MODEL}' ORDER BY r2.created_at DESC LIMIT 1)          AS last_model_used,
              (SELECT ${NEEDS_REVIEW_SQL} FROM runs r3
                 WHERE r3.agent_id = runs.agent_id AND r3.status IN ('completed','failed','timed_out','cancelled')
                 ORDER BY r3.created_at DESC LIMIT 1)          AS last_needs_review
       FROM runs GROUP BY agent_id ORDER BY total DESC`,
    )
    .all() as Array<{
    agent_id: string;
    total: number;
    running: number;
    completed: number;
    failed: number;
    needs_review: number;
    finished: number;
    clean: number;
    cost_usd: number;
    cost_api: number;
    avg_duration_ms: number | null;
    last_run_at: string | null;
    last_model_used: string | null;
    last_needs_review: number | null;
  }>;
  return rows.map((r) => ({
    agentId: r.agent_id,
    total: r.total,
    running: r.running,
    completed: r.completed,
    failed: r.failed,
    needsReview: r.needs_review,
    finished: r.finished,
    clean: r.clean,
    lastNeedsReview: r.last_needs_review === 1,
    costUsd: r.cost_usd,
    cost: split(r.cost_usd, r.cost_api),
    avgDurationMs: r.avg_duration_ms,
    lastRunAt: r.last_run_at,
    lastModelUsed: r.last_model_used,
  }));
}

/** One agent's runs over the last `days` UTC days (today included), for the /agents rows and the agent page. */
export interface AgentWindow {
  agentId: string;
  runs: number;
  finished: number;
  /** Completed with nothing to review (stored verdict), over `finished`. */
  clean: number;
  /** Runs with a stored review reason. */
  needsReview: number;
  needsReviewToday: number;
  costUsd: number;
  cost: CostSplit;
  /** Runs (gates included, as the cost) by cost status: the Cost/Cell of the sum (#499). */
  costStatus: CostStatusCounts;
  /** Runs per UTC day, oldest first, today last: `days` entries (the sparklines). */
  runsByDay: number[];
  costByDay: number[];
}

/** First instant of the window of the last `days` UTC days, today included (ms). */
function windowStart(days: number): number {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1));
}

/**
 * Every agent's window (or one agent's), from one query grouped by agent and UTC day.
 * Counts are real runs only (`kind = 'run'`), as the overview and the Runs list they link to;
 * the cost keeps gate runs, as everywhere else.
 */
export function agentWindows(days: number, agentId?: string): Map<string, AgentWindow> {
  const { db } = services();
  const start = windowStart(days);
  const rows = db
    .prepare(
      `SELECT agent_id, substr(created_at, 1, 10) AS day,
              COALESCE(SUM(kind = 'run'), 0)                                                AS runs,
              COALESCE(SUM(kind = 'run' AND status IN ('completed','failed','timed_out','cancelled')), 0) AS finished,
              COALESCE(SUM(kind = 'run' AND status = 'completed' AND NOT ${NEEDS_REVIEW_SQL}), 0) AS clean,
              COALESCE(SUM(kind = 'run' AND ${NEEDS_REVIEW_SQL}), 0)                        AS needs_review,
              COALESCE(SUM(cost_usd), 0)                                     AS cost_usd,
              COALESCE(SUM(${API_COST_SQL}), 0)                              AS cost_api,
              COALESCE(SUM(${COST_STATUS_SQL} = 'reported'), 0)              AS reported_runs,
              COALESCE(SUM(${COST_STATUS_SQL} = 'estimated'), 0)             AS estimated_runs,
              COALESCE(SUM(${COST_STATUS_SQL} = 'unpriced'), 0)              AS unpriced_runs
       FROM runs WHERE created_at >= ? ${agentId ? "AND agent_id = ?" : ""}
       GROUP BY agent_id, day`,
    )
    .all(...[new Date(start).toISOString(), ...(agentId ? [agentId] : [])]) as Array<{
    agent_id: string;
    day: string;
    runs: number;
    finished: number;
    clean: number;
    needs_review: number;
    cost_usd: number;
    cost_api: number;
    reported_runs: number;
    estimated_runs: number;
    unpriced_runs: number;
  }>;
  const out = new Map<string, AgentWindow & { costApi: number }>();
  for (const r of rows) {
    let w = out.get(r.agent_id);
    if (!w) {
      w = {
        agentId: r.agent_id,
        runs: 0,
        finished: 0,
        clean: 0,
        needsReview: 0,
        needsReviewToday: 0,
        costUsd: 0,
        costApi: 0,
        cost: { apiUsd: 0, subscriptionUsd: 0 },
        costStatus: { reportedRuns: 0, estimatedRuns: 0, unpricedRuns: 0 },
        runsByDay: new Array<number>(days).fill(0),
        costByDay: new Array<number>(days).fill(0),
      };
      out.set(r.agent_id, w);
    }
    const i = Math.round((Date.parse(`${r.day}T00:00:00Z`) - start) / 86_400_000);
    if (i < 0 || i >= days) continue;
    w.runs += r.runs;
    w.finished += r.finished;
    w.clean += r.clean;
    w.needsReview += r.needs_review;
    if (i === days - 1) w.needsReviewToday += r.needs_review;
    w.costUsd += r.cost_usd;
    w.costApi += r.cost_api;
    w.costStatus.reportedRuns += r.reported_runs;
    w.costStatus.estimatedRuns += r.estimated_runs;
    w.costStatus.unpricedRuns += r.unpriced_runs;
    w.runsByDay[i] = (w.runsByDay[i] ?? 0) + r.runs;
    w.costByDay[i] = (w.costByDay[i] ?? 0) + r.cost_usd;
  }
  for (const w of out.values()) w.cost = split(w.costUsd, w.costApi);
  return out;
}

/** Real runs per stored review reason of one agent over the same window as agentWindows, most frequent first. */
export function agentReviewReasons(agentId: string, days: number): Array<{ reason: ReviewReason; count: number }> {
  const rows = services()
    .db.prepare(
      `SELECT j.value AS reason, COUNT(*) AS n
       FROM runs, json_each(COALESCE(runs.review_reasons_json, '[]')) AS j
       WHERE kind = 'run' AND agent_id = ? AND created_at >= ?
       GROUP BY j.value ORDER BY n DESC, j.value`,
    )
    .all(agentId, new Date(windowStart(days)).toISOString()) as Array<{
    reason: ReviewReason;
    n: number;
  }>;
  return rows.map((r) => ({ reason: r.reason, count: r.n }));
}

/**
 * One agent for its page: the listAgents entry plus its own prompt body and, for a link,
 * the body of the project's persona file (frontmatter dropped). null when the id is unknown.
 */
export function agentDetail(id: string) {
  const cfg = config();
  const def = cfg.agents.get(id);
  const agent = listAgents().find((a) => a.id === id);
  if (!def || !agent) return null;
  let persona: string | null = null;
  if (agent.linked?.path) {
    try {
      persona = readFileSync(agent.linked.path, "utf8")
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
        .trim();
    } catch {
      persona = null;
    }
  }
  return {
    agent,
    systemPrompt: def.systemPrompt,
    persona,
    project: def.project ? (cfg.projects.get(def.project) ?? null) : null,
  };
}

/**
 * Bash allow-list entries worth suggesting per agent: the commands its last
 * `perAgent` runs were denied (stored denied_tools_json), reduced to a
 * `Bash(<cmd>:*)` prefix. One window query, no events scan.
 */
export function deniedBashSuggestions(perAgent = 10): Map<string, string[]> {
  const { db } = services();
  const rows = db
    .prepare(
      `SELECT agent_id, denied_tools_json FROM (
         SELECT agent_id, denied_tools_json, ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY created_at DESC) AS rn FROM runs
       ) WHERE rn <= ? AND denied_tools_json IS NOT NULL AND denied_tools_json != '[]'`,
    )
    .all(perAgent) as Array<{ agent_id: string; denied_tools_json: string }>;
  const out = new Map<string, string[]>();
  for (const r of rows) {
    let denied: Array<{ tool?: unknown; summary?: unknown }>;
    try {
      denied = JSON.parse(r.denied_tools_json) as typeof denied;
    } catch {
      continue;
    }
    if (!Array.isArray(denied)) continue;
    for (const d of denied) {
      if (d.tool !== "Bash" || typeof d.summary !== "string") continue;
      const prefix = bashPrefix(d.summary);
      if (!prefix) continue;
      const list = out.get(r.agent_id) ?? [];
      const entry = `Bash(${prefix}:*)`;
      if (!list.includes(entry)) list.push(entry);
      out.set(r.agent_id, list);
    }
  }
  return out;
}

/**
 * Whether `allowedTools` already lets `Bash(<cmd>:*)` through: bare `Bash`, the
 * same entry, or a shorter prefix (`Bash(git:*)` covers `Bash(git push:*)`).
 * The suggestion window is the last N runs, so a denial fixed since then is
 * suppressed here rather than by age.
 */
export function bashAllowed(allowedTools: readonly string[], suggestion: string): boolean {
  const cmd = /^Bash\((.+):\*\)$/.exec(suggestion)?.[1];
  if (!cmd) return allowedTools.includes(suggestion);
  return allowedTools.some((t) => {
    if (t === "Bash") return true;
    // Only wildcard entries are prefixes; an exact Bash(ls) covers nothing broader.
    const p = /^Bash\((.+?)(?::\*|\s\*)\)$/.exec(t)?.[1]?.trim();
    return !!p && (cmd === p || cmd.startsWith(p + " "));
  });
}

// Tools whose first argument is a subcommand: "git push", "npm run", "gh pr".
const SUBCOMMAND_TOOLS = new Set("git npm npx pnpm yarn gh docker cargo go kubectl brew uv pip poetry".split(" "));

/** "cd x && git push origin main" → "git push"; "ls -la" → "ls". */
function bashPrefix(command: string): string | null {
  for (const segment of command.split(/&&|\|\||;|\|/)) {
    const words = segment
      .trim()
      .split(/\s+/)
      .filter((w) => w && !/^[A-Z_][A-Z0-9_]*=/.test(w));
    const [first, second] = words;
    if (!first || first === "cd") continue;
    const cmd = first.replace(/^.*\//, "");
    if (!/^[\w.-]+$/.test(cmd)) return null;
    return SUBCOMMAND_TOOLS.has(cmd) && second && /^[\w.:-]+$/.test(second) && !second.startsWith("-")
      ? `${cmd} ${second}`
      : cmd;
  }
  return null;
}

export interface ModelStats {
  model: string;
  runs: number;
  avgDurationMs: number | null;
  avgCostUsd: number | null;
  costUsd: number;
  cost: CostSplit;
}

/**
 * Cost and speed per model actually used, for the By model table of /costs. A run that spent
 * tokens on several models (model_used 'mixed') counts under the model it asked for. Finished
 * runs created since `from`, on the agent / project scope of the page.
 */
export function modelStats(filter: Pick<RunsFilter, "agentId" | "projectPath"> & { from?: string } = {}): ModelStats[] {
  const { db } = services();
  const where = ["status IN ('completed','failed','timed_out','cancelled')"];
  const values: string[] = [];
  if (filter.from) {
    where.push("created_at >= ?");
    values.push(filter.from);
  }
  if (filter.agentId) {
    where.push("agent_id = ?");
    values.push(filter.agentId);
  }
  if (filter.projectPath) {
    where.push("project_path = ?");
    values.push(filter.projectPath);
  }
  const rows = db
    .prepare(
      `SELECT COALESCE(NULLIF(model_used, '${MIXED_MODEL}'), model_requested, 'default') AS model,
              COUNT(*)                 AS runs,
              AVG(duration_ms)         AS avg_duration_ms,
              AVG(cost_usd)            AS avg_cost_usd,
              COALESCE(SUM(cost_usd),0) AS cost_usd,
              COALESCE(SUM(${API_COST_SQL}),0) AS cost_api
       FROM runs
       WHERE ${where.join(" AND ")}
       GROUP BY 1 ORDER BY cost_usd DESC`,
    )
    .all(...values) as Array<{
    model: string;
    runs: number;
    avg_duration_ms: number | null;
    avg_cost_usd: number | null;
    cost_usd: number;
    cost_api: number;
  }>;
  return rows.map((r) => ({
    model: r.model,
    runs: r.runs,
    avgDurationMs: r.avg_duration_ms,
    avgCostUsd: r.avg_cost_usd,
    costUsd: r.cost_usd,
    cost: split(r.cost_usd, r.cost_api),
  }));
}

/** Every count is real runs (kind 'run'); gate runs only show in the cost. */
export interface Overview {
  total: number;
  running: number;
  finished: number;
  completed: number;
  /** Completed without a review reason: the number that deserves to be green. */
  clean: number;
  /** failed, timed out or cancelled. */
  failed: number;
  /** Every run with a review reason, completed or not (a failed run is counted here too). */
  needsReview: number;
  /** Of needsReview, the runs created since midnight UTC (the daily caps' day). */
  needsReviewToday: number;
  /** Runs per stored review reason, most frequent first; reasons with no run are left out. */
  reviewReasons: Array<{ reason: ReviewReason; count: number }>;
  costUsd: number;
  costLast24hUsd: number;
  /** costUsd and costLast24hUsd by billing type (costLabels decides the wording). */
  cost: CostSplit;
  cost24h: CostSplit;
  /** Runs that hit the provider's usage limit (error_code provider_quota) in the last 7 days. */
  quotaHitsWeek: number;
  /** Per harness, the latest reset time those runs reported when still ahead, soonest first (#615). */
  quotaResets: QuotaReset[];
}

/** billing_type = 'api' is billed; anything else (subscription, or not recorded) is API value. */
const API_COST_SQL = "CASE WHEN billing_type = 'api' THEN cost_usd END";

/**
 * A run's cost status in SQL, as the Cost/Cell reads it (#499, `runCostStatus`): the stored
 * `cost_status`; a row older than it (NULL) reads as the dashboard always read it: billing_type
 * 'api' reported, else estimated; no cost and no status is unpriced for an ended run (rows older
 * than migration 25) and NULL, in no bucket, for a pending or running one.
 */
const COST_STATUS_SQL = `CASE WHEN cost_usd IS NULL THEN COALESCE(cost_status,
                         CASE WHEN status IN ('pending', 'running') THEN NULL ELSE 'unpriced' END)
                       ELSE COALESCE(cost_status, CASE WHEN billing_type = 'api' THEN 'reported' ELSE 'estimated' END) END`;

// Rounded to a millionth: float noise of the subtraction must not read as a mixed view.
const split = (total: number, apiUsd: number): CostSplit => ({
  apiUsd,
  subscriptionUsd: Math.max(0, Math.round((total - apiUsd) * 1e6) / 1e6),
});

/** KPIs for the cards. With a filter, computed on the same subset the list shows. */
export function overview(
  filter: Pick<RunsFilter, "agentId" | "projectPath" | "agentIds" | "projectPaths"> = {},
): Overview {
  const { db } = services();
  const now = new Date();
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const week = new Date(now.getTime() - 7 * 24 * 3600_000).toISOString();
  const where: string[] = [];
  const values: string[] = [];
  for (const [column, list] of [
    ["agent_id", scopeList(filter.agentId, filter.agentIds)],
    ["project_path", scopeList(filter.projectPath, filter.projectPaths)],
  ] as const) {
    const set = list.filter((v): v is string => Boolean(v));
    if (!set.length) continue;
    where.push(`${column} IN (${set.map(() => "?").join(", ")})`);
    values.push(...set);
  }
  const r = db
    .prepare(
      // Counts are real runs only: a gate run is a schedule's yes/no check, and one that ends
      // budget_exhausted or with a denial must not raise the failed / needs-review KPIs. Its
      // cost is part of the spend.
      `SELECT COALESCE(SUM(kind = 'run'), 0)                                     AS total,
              SUM(kind = 'run' AND ${ACTIVE_SQL})                                 AS running,
              SUM(kind = 'run' AND status IN ('completed','failed','timed_out','cancelled')) AS finished,
              SUM(kind = 'run' AND status = 'completed')                          AS completed,
              SUM(kind = 'run' AND status = 'completed' AND NOT ${NEEDS_REVIEW_SQL}) AS clean,
              SUM(kind = 'run' AND status IN ('failed','timed_out','cancelled'))  AS failed,
              SUM(kind = 'run' AND ${NEEDS_REVIEW_SQL})                           AS needs_review,
              SUM(kind = 'run' AND ${NEEDS_REVIEW_SQL} AND created_at >= ?)       AS needs_review_today,
              COALESCE(SUM(cost_usd), 0)                                          AS cost_usd,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN cost_usd END), 0)       AS cost_24h,
              COALESCE(SUM(${API_COST_SQL}), 0)                                   AS cost_api,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN ${API_COST_SQL} END), 0) AS cost_api_24h,
              COALESCE(SUM(error_code = 'provider_quota' AND created_at >= ?), 0) AS quota_hits
       FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""}`,
    )
    .get(utcDayStart(now), since, since, week, ...values) as {
    total: number;
    running: number | null;
    finished: number | null;
    completed: number | null;
    clean: number | null;
    failed: number | null;
    needs_review: number | null;
    needs_review_today: number | null;
    cost_usd: number;
    cost_24h: number;
    cost_api: number;
    cost_api_24h: number;
    quota_hits: number;
  };
  // One row per harness: each agent CLI has its own account limit and reset (#615).
  const quotaRows = db
    .prepare(
      `SELECT COALESCE(harness, 'claude') AS harness,
              MAX(json_extract(error_detail_json, '$.retryNotBefore')) AS reset
       FROM runs
       WHERE error_code = 'provider_quota' AND created_at >= ? ${where.map((w) => `AND ${w}`).join(" ")}
       GROUP BY COALESCE(harness, 'claude')`,
    )
    .all(week, ...values) as unknown as QuotaResetRow[];
  // One row per (run, stored reason): the counts behind the reason chips, same scope as above.
  const reasons = db
    .prepare(
      `SELECT j.value AS reason, COUNT(*) AS n
       FROM runs, json_each(COALESCE(runs.review_reasons_json, '[]')) AS j
       WHERE kind = 'run' ${where.map((w) => `AND ${w}`).join(" ")}
       GROUP BY j.value ORDER BY n DESC, j.value`,
    )
    .all(...values) as Array<{ reason: ReviewReason; n: number }>;
  return {
    total: r.total,
    running: r.running ?? 0,
    finished: r.finished ?? 0,
    completed: r.completed ?? 0,
    clean: r.clean ?? 0,
    failed: r.failed ?? 0,
    needsReview: r.needs_review ?? 0,
    needsReviewToday: r.needs_review_today ?? 0,
    reviewReasons: reasons.map((x) => ({ reason: x.reason, count: x.n })),
    costUsd: r.cost_usd,
    costLast24hUsd: r.cost_24h,
    cost: split(r.cost_usd, r.cost_api),
    cost24h: split(r.cost_24h, r.cost_api_24h),
    quotaHitsWeek: r.quota_hits,
    quotaResets: quotaResets(quotaRows, now),
  };
}

/**
 * The Usage tile of the Runs page (DS-39, issue #635): runs started in the last USAGE_DAYS days
 * (any status, running included) and in the USAGE_DAYS before, their priced cost by cost_status,
 * the unpriced count and the harnesses seen, on the Project / Agent scope of the other tiles.
 * Real runs only (kind 'run'), as every count of the tiles. A row older than cost_status (NULL)
 * reads as the dashboard always read it: billing_type 'api' reported, else estimated.
 */
export function usageWindow(
  filter: Pick<RunsFilter, "agentId" | "projectPath" | "agentIds" | "projectPaths"> = {},
  now = new Date(),
): UsageWindow {
  const { db } = services();
  const day = 24 * 3600_000;
  const from = new Date(now.getTime() - USAGE_DAYS * day).toISOString();
  const before = new Date(now.getTime() - 2 * USAGE_DAYS * day).toISOString();
  const where: string[] = ["kind = 'run'", "COALESCE(started_at, created_at) >= ?"];
  const values: string[] = [before];
  for (const [column, list] of [
    ["agent_id", scopeList(filter.agentId, filter.agentIds)],
    ["project_path", scopeList(filter.projectPath, filter.projectPaths)],
  ] as const) {
    const set = list.filter((v): v is string => Boolean(v));
    if (!set.length) continue;
    where.push(`${column} IN (${set.map(() => "?").join(", ")})`);
    values.push(...set);
  }
  const at = "COALESCE(started_at, created_at)";
  const status = COST_STATUS_SQL;
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(${at} >= ?), 0)                                                    AS runs,
              COALESCE(SUM(${at} < ?), 0)                                                     AS previous_runs,
              COALESCE(SUM(CASE WHEN ${at} >= ? AND ${status} = 'estimated' THEN cost_usd END), 0) AS estimated_usd,
              COALESCE(SUM(${at} >= ? AND ${status} = 'estimated'), 0)                        AS estimated_runs,
              COALESCE(SUM(CASE WHEN ${at} >= ? AND ${status} = 'reported' THEN cost_usd END), 0)  AS reported_usd,
              COALESCE(SUM(${at} >= ? AND ${status} = 'reported'), 0)                         AS reported_runs,
              COALESCE(SUM(${at} >= ? AND ${status} = 'unpriced'), 0)                         AS unpriced_runs
       FROM runs WHERE ${where.join(" AND ")}`,
    )
    .get(from, from, from, from, from, from, from, ...values) as {
    runs: number;
    previous_runs: number;
    estimated_usd: number;
    estimated_runs: number;
    reported_usd: number;
    reported_runs: number;
    unpriced_runs: number;
  };
  const harnesses = db
    .prepare(
      `SELECT DISTINCT COALESCE(harness, '${DEFAULT_HARNESS_NAME}') AS harness FROM runs
       WHERE ${where.join(" AND ")} AND ${at} >= ? ORDER BY harness`,
    )
    .all(...values, from) as Array<{ harness: string }>;
  return {
    runs: r.runs,
    previousRuns: r.previous_runs,
    estimatedUsd: r.estimated_usd,
    estimatedRuns: r.estimated_runs,
    reportedUsd: r.reported_usd,
    reportedRuns: r.reported_runs,
    unpricedRuns: r.unpriced_runs,
    harnesses: harnesses.map((h) => h.harness),
  };
}

/** Outcomes per bucket of `range` for /trends (core `outcomeSeries`), on the same agent / project scope as the Runs page. */
export function trends(range: TrendRange, filter: Pick<RunsFilter, "agentId" | "projectPath"> = {}): OutcomeSeries {
  return outcomeSeries(services().db, { range, ...filter });
}

/** /trends on a set of agents (a multi-value ?agent=): core filters on one agent, so one series per agent, merged. */
export function trendsForAgents(range: TrendRange, agentIds: string[], projectPath?: string): OutcomeSeries {
  const parts = [...new Set(agentIds)].map((agentId) => trends(range, { agentId, projectPath }));
  return mergeSeries(parts) ?? trends(range, { projectPath });
}

/** Spend per bucket of `range` for /costs (core `costSeries`), on the agent / project scope of the Runs page. */
export function costs(
  range: TrendRange,
  by: CostSplitBy,
  filter: Pick<RunsFilter, "agentId" | "projectPath"> = {},
): CostSeries {
  return costSeries(services().db, { range, by, ...filter });
}

/** The split key of costSeries (core storage/costs.ts), for counting runs per row of the /costs table. */
const COST_KEY_SQL: Record<CostSplitBy, string> = {
  agent: "agent_id",
  project: "project_path",
  model: `COALESCE(NULLIF(model_used, '${MIXED_MODEL}'), model_requested, 'default')`,
};

/**
 * Finished real runs (gates excluded) per agent, project path or model since `from` (a bucket
 * start date, UTC), for the runs and avg/run columns of the /costs ranked table: their count and
 * their spend, so an average never divides a running run's cost by the finished runs only.
 */
export function finishedRunsBy(
  by: CostSplitBy,
  from: string,
): { runs: Map<string, number>; spent: Map<string, number> } {
  const rows = services()
    .db.prepare(
      `SELECT ${COST_KEY_SQL[by]} AS k, COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS cost FROM runs
       WHERE kind = 'run' AND status IN ('completed','failed','timed_out','cancelled') AND created_at >= ?
       GROUP BY k`,
    )
    .all(`${from}T00:00:00.000Z`) as Array<{ k: string | null; n: number; cost: number }>;
  return {
    runs: new Map(rows.map((r) => [r.k ?? "unknown", r.n])),
    spent: new Map(rows.map((r) => [r.k ?? "unknown", r.cost])),
  };
}

/**
 * This UTC month's spend on a scope, for the /costs KPIs: every run (gates are spend, as budgets
 * count them), by billing type, plus the real runs started and their spend.
 */
export function monthSpend(filter: Pick<RunsFilter, "agentId" | "projectPath"> = {}): {
  costUsd: number;
  cost: CostSplit;
  runs: number;
  runsCostUsd: number;
} {
  const where = ["created_at >= ?"];
  const values: string[] = [utcMonthStart(new Date())];
  if (filter.agentId) {
    where.push("agent_id = ?");
    values.push(filter.agentId);
  }
  if (filter.projectPath) {
    where.push("project_path = ?");
    values.push(filter.projectPath);
  }
  const r = services()
    .db.prepare(
      `SELECT COALESCE(SUM(cost_usd), 0)                                   AS cost_usd,
              COALESCE(SUM(${API_COST_SQL}), 0)                            AS cost_api,
              COALESCE(SUM(kind = 'run'), 0)                               AS runs,
              COALESCE(SUM(CASE WHEN kind = 'run' THEN cost_usd END), 0)   AS runs_cost
       FROM runs WHERE ${where.join(" AND ")}`,
    )
    .get(...values) as { cost_usd: number; cost_api: number; runs: number; runs_cost: number };
  return { costUsd: r.cost_usd, cost: split(r.cost_usd, r.cost_api), runs: r.runs, runsCostUsd: r.runs_cost };
}

/** The monthly budget of the scope in view, with this month's spend (core `budgetForScope`); null when it has none. */
export function scopeBudget(view: { agentId?: string; projectId?: string }): BudgetStatus | null {
  return budgetForScope(budgetStatuses(services().runs.budgets, config()), view);
}

/** Reasons of an agent's last `limit` reviews, for the worsening agent's callout on /trends. */
export function agentRecentReviewReasons(agentId: string, projectPath?: string, limit = 10) {
  return recentReviewReasons(services().db, agentId, limit, projectPath);
}

export function listSchedules() {
  const { schedules, runs } = services();
  const cfg = config();
  const host = hostHarnesses(cfg);
  const now = new Date();
  return schedules.list().map((s) => {
    // The cron in words; null = no short description (or an unparsable cron): the page shows the
    // expression alone, never twice.
    let cronHuman: string | null = null;
    let theoreticalNextAt: string | null = null;
    try {
      const spec = parseCron(s.cron);
      cronHuman = describeCron(spec);
      theoreticalNextAt = nextFire(spec, now, s.timeZone)?.toISOString() ?? null;
    } catch {
      // no description
    }
    // How the run it last started ended (the tick outcome alone hides a failed run) and what the
    // next fire does: the same core composition as list_schedules and the CLI.
    // effectiveProjectId: the schedule's project, else its agent's (core scheduleProjectId),
    // so the page groups bound agents under their project like the scheduler runs them.
    const { lastRun, effectiveOnFailure, onFailureSource, willResumeRunId, effectiveProjectId } = scheduleRunState(
      s,
      cfg.agents.get(s.agentId),
      runs,
    );
    const idle7d = scheduleIdleStats(schedules, s, cfg.scheduler.noopPattern, now);
    return {
      ...s,
      cronHuman,
      theoreticalNextAt,
      lastRun,
      effectiveOnFailure,
      onFailureSource,
      willResumeRunId,
      effectiveProjectId,
      idle7d,
      /** The harness of the schedule's agent; null when the agent is not loaded (its own warning says so). */
      harnessInfo: cfg.agents.has(s.agentId) ? harnessInfo(cfg.agents.get(s.agentId)?.harness, host) : null,
      /** The schedule's agent's named account (#499); null = its CLI's default login or agent not loaded. */
      accountInfo: agentAccountInfo(cfg.agents.get(s.agentId)?.account, cfg),
      /** The schedule's agent's own `effort:` (null = none; undefined = agent not loaded). */
      agentEffort: cfg.agents.has(s.agentId) ? (cfg.agents.get(s.agentId)?.effort ?? null) : undefined,
    };
  });
}

export function scheduleFirings(id: string, limit = 10) {
  return services().schedules.firings(id, limit);
}

/**
 * The last `limit` firings of each schedule, each with how the run it started ended (the
 * stored `reviewReasons`, as everywhere else; null for skips, errors, or a pruned run). Two
 * queries for the whole page, no result blobs.
 */
export function scheduleFiringsWithRuns(ids: readonly string[], limit = 10) {
  const { runs, schedules } = services();
  const firings = new Map(ids.map((id) => [id, schedules.firings(id, limit)]));
  const runIds = [...firings.values()].flat().flatMap((f) => (f.runId ? [f.runId] : []));
  const byId = new Map(runs.summaries(runIds).map((r) => [r.id, r]));
  return new Map(
    [...firings].map(([id, list]) => [
      id,
      list.map((f) => ({ ...f, run: f.runId ? (byId.get(f.runId) ?? null) : null })),
    ]),
  );
}

/** Firing counts over the last `days` days, across every schedule. */
export function firingTotals(days = 7): { started: number; skippedBusy: number } {
  return services().schedules.firingTotals(new Date(Date.now() - days * 24 * 3600_000).toISOString());
}

/** Most runs the attention window reads (48 h of a busy fleet stays far below it). */
const ATTENTION_RUN_LIMIT = 500;
/**
 * Firings read per schedule for the busy streak. Under `scheduler.defer_busy` each
 * `skipped_busy` row comes with a `deferred` one, so a streak counts up to about half of this.
 */
const ATTENTION_FIRINGS = 20;

/**
 * The /attention sections (lib/attention.ts): ended real runs of the window, every schedule with
 * its last firings, every budget with its status. A pure read; the nav badge counts the same items.
 */
export function attention(now = Date.now()): AttentionSection[] {
  const { db, runs, schedules } = services();
  const since = new Date(now - ATTENTION_WINDOW_MS).toISOString();
  const ids = db
    .prepare(
      `SELECT id FROM runs WHERE kind = 'run' AND NOT ${ACTIVE_SQL} AND COALESCE(ended_at, created_at) >= ?
       ORDER BY COALESCE(ended_at, created_at) DESC LIMIT ?`,
    )
    .all(since, ATTENTION_RUN_LIMIT) as Array<{ id: string }>;
  const label = projectLabeller();
  const list = ids
    .map((r) => runs.get(r.id))
    .filter((r): r is Run => r !== null)
    .map((r) => ({ ...r, projectLabel: label(r) }));
  const date = new Date(now);
  const scheduleRows = schedules.list().map((s) => {
    let theoreticalNextAt: string | null = null;
    try {
      theoreticalNextAt = nextFire(parseCron(s.cron), date, s.timeZone)?.toISOString() ?? null;
    } catch {
      // an unparsable cron has no next fire
    }
    return { ...s, theoreticalNextAt, firings: schedules.firings(s.id, ATTENTION_FIRINGS) };
  });
  const cfg = config();
  const fileLabel = agentFileLabeller();
  return attentionSections({
    now,
    runs: list,
    schedules: scheduleRows,
    budgets: budgetStatuses(runs.budgets, cfg),
    skippedAgents: (cfg.skippedAgents ?? []).map((s) => ({
      id: s.id,
      source: s.source,
      error: s.error,
      file: fileLabel(s.sourcePath),
    })),
    personaChanges: personaChanges(scheduleRows, cfg, since),
  });
}

/**
 * Each schedule's last run against the schedule's previous run (issue #463), the same comparison
 * as `RunManager.projectAgentChange`: only scheduled link runs that recorded a project agent hash,
 * started inside the window.
 */
function personaChanges(
  rows: Array<{ id: string; name: string; agentId: string; lastRunId: string | null }>,
  cfg: DuskFleetConfig,
  since: string,
): AttentionPersonaChange[] {
  const { runs } = services();
  const out: AttentionPersonaChange[] = [];
  for (const s of rows) {
    const run = s.lastRunId ? runs.get(s.lastRunId) : null;
    if (!run || run.kind !== "run" || !run.projectAgentHash || run.createdAt < since) continue;
    const change = compareProjectAgent(run.projectAgentHash, runs.previousRunOfSchedule(s.id, run));
    if (!change) continue;
    const agent = cfg.agents.get(run.agentId);
    out.push({
      scheduleId: s.id,
      name: s.name,
      agentId: run.agentId,
      claudeAgent: agent?.claudeAgent ?? null,
      harness: agent?.harness,
      runId: run.id,
      at: run.createdAt,
      change,
    });
  }
  return out;
}

/** Every agent's and project's mark colours (core `markColours`: stored, or the default on read). */
function resolvedMarks(cfg: DuskFleetConfig = config()) {
  return markColours(new ColourRepository(services().db), cfg);
}

/** The agent mark of every loaded or skipped agent, and every project's ground (DS-37). A pure read. */
export function agentMarks(): MarkLookup {
  const cfg = config();
  return markLookup(
    resolvedMarks(cfg),
    (cfg.skippedAgents ?? []).map((s) => s.id),
  );
}

export interface ColourPickerModel {
  kind: "project" | "agent";
  id: string;
  /** The agent's project ground (null = the night tile); the project's own colour for a project. */
  ground: string | null;
  options: PickerOption[];
  /** The agents (or projects) sharing the subject's colour. */
  sharedWith: string[];
}

/** The project popover's swatches: the 6 grounds, each with the other projects that use it. */
export function projectColourPicker(projectId: string): ColourPickerModel | null {
  const marks = resolvedMarks();
  const p = marks.projects.get(projectId);
  if (!p) return null;
  const others = [...marks.projects.values()].filter((o) => o.id !== projectId).map((o) => [o.id, o.colour] as const);
  return {
    kind: "project",
    id: projectId,
    ground: p.colour,
    options: pickerOptions(PROJECT_COLOURS, p.colour, others),
    sharedWith: p.sharedWith,
  };
}

/** The agent popover's swatches: the 8 figures, each with the other agents of its project that use it. */
export function agentColourPicker(agentId: string): ColourPickerModel | null {
  const marks = resolvedMarks();
  const a = marks.agents.get(agentId);
  if (!a) return null;
  const others = [...marks.agents.values()]
    .filter((o) => o.id !== agentId && o.project === a.project)
    .map((o) => [o.id, o.colour] as const);
  return {
    kind: "agent",
    id: agentId,
    ground: a.ground,
    options: pickerOptions(AGENT_COLOURS, a.colour, others),
    sharedWith: a.sharedWith,
  };
}

/** The "seen" marks of the Alerts items (migration 29); written only by app/attention/actions.ts. */
export function attentionAcks(): AttentionAckRepository {
  return new AttentionAckRepository(services().db);
}

/** The /attention items split into unseen sections and the Seen group; the nav badge counts the unseen. */
export function attentionView(now = Date.now()): AttentionView {
  return applySeen(attention(now), attentionAcks().list());
}

export function schedulerLease() {
  return services().schedules.leaseInfo();
}

export function schedulerEnabled(): boolean {
  return config().scheduler.enabled;
}

export interface ToolCatalogEntry {
  name: string;
  title: string | null;
  description: string;
  inputSchema: { type?: string; properties?: Record<string, JsonSchema>; required?: string[] } | null;
  group: "runs" | "agents" | "schedules" | "projects" | "other";
}
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  default?: unknown;
  anyOf?: JsonSchema[];
}
export interface ToolCatalog {
  generatedAt: string;
  server: { name: string; version: string; instructions: string };
  tools: ToolCatalogEntry[];
  path: string;
}

/**
 * The MCP tool catalogue is written by `npm run build` of @duskfleet/mcp
 * (packages/mcp/dist/tools.json). The dashboard only reads the file: it must
 * not depend on the mcp package. An installed @duskfleet/web has no repo above it:
 * its build ships a copy (tools.json next to package.json, `scripts/copy-tools.mjs`),
 * found through DUSKFLEET_WEB_DIR, which `bin/start.mjs` sets.
 */
export function toolCatalog(): ToolCatalog | null {
  const root = findRepoRoot(process.cwd());
  const webDir = process.env.DUSKFLEET_WEB_DIR;
  const file = [
    root ? path.join(root, "packages", "mcp", "dist", "tools.json") : null,
    webDir ? path.join(webDir, "tools.json") : null,
  ].find((f): f is string => !!f && existsSync(f));
  if (!file) return null;
  try {
    return { ...(JSON.parse(readFileSync(file, "utf8")) as Omit<ToolCatalog, "path">), path: file };
  } catch {
    return null;
  }
}

/** The install the dashboard belongs to (checkout, global or npx): the form of every CLI command shown. */
export function install(): Install {
  return detectInstall({
    mcpEntryEnv: process.env.DUSKFLEET_MCP_ENTRY,
    webDir: process.env.DUSKFLEET_WEB_DIR,
    cwd: process.cwd(),
    findRepoRoot,
    exists: existsSync,
    readVersion: (file) => {
      try {
        const v = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version;
        return typeof v === "string" ? v : null;
      } catch {
        return null;
      }
    },
  });
}

/** A copy-paste CLI command for this install (`duskfleet ...`, `npx -y duskfleet@<v> ...` or `npm run cli -- ...`). */
export function cli(args: string): string {
  return cliCommand(install(), args);
}

/**
 * The MCP host setup for the /mcp page, rendered by core's `mcpServerConfig`, the same renderer
 * as `duskfleet mcp register` (same entry, env and Claude Desktop path for this OS). Null entry:
 * this install's MCP server could not be found (dashboard started by hand, not by the CLI).
 */
export function mcpSetup() {
  const inst = install();
  const cfg = config();
  let claudeBin: string | null;
  try {
    claudeBin = resolveClaudeBinary(cfg.claude.binary); // absolute: GUI hosts start with a minimal PATH
  } catch {
    claudeBin = null;
  }
  const serverEntry = usableMcpEntry(inst);
  const entry = serverEntry
    ? mcpServerConfig({
        nodeBin: process.execPath,
        serverEntry,
        claudeBin,
        config: cfg,
        // Pinned only in the npx form, where usableMcpEntry guarantees a version.
        version: inst.version ?? "",
      }).entry
    : null;
  return {
    install: inst,
    entry,
    desktopJson: entry ? desktopSnippet(entry) : null,
    claudeCodeCmd: entry ? shellLine("claude", claudeCodeAddArgs(entry)) : null,
    desktopConfigPath: desktopConfigPath(),
  };
}

/** The Claude Code agents a registered project defines in its own .claude/agents/ (subagents and link targets). */
export function projectAgentsFor(projectId: string): ProjectAgentInfo[] {
  const p = config().projects.get(projectId);
  if (!p) return [];
  try {
    return listProjectAgents(p.path);
  } catch {
    return [];
  }
}
