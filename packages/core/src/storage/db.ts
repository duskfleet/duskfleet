import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reviewReasons, TERMINAL_STATUSES } from "../observability/run.js";
import { logger } from "../util/log.js";

const log = logger("storage");

/**
 * Ordered, idempotent migrations. Add a new entry to change the schema;
 * never edit an applied one. `backfill` runs after the SQL, in the same transaction,
 * for data an SQL statement cannot compute.
 */
const MIGRATIONS: ReadonlyArray<{ version: number; sql: string; backfill?: (db: DatabaseSync) => void }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS runs (
        id                    TEXT PRIMARY KEY,
        agent_id              TEXT NOT NULL,
        project_path          TEXT NOT NULL,
        project_id            TEXT,
        prompt                TEXT NOT NULL,
        model_requested       TEXT,
        model_used            TEXT,
        status                TEXT NOT NULL,
        created_at            TEXT NOT NULL,
        started_at            TEXT,
        ended_at              TEXT,
        duration_ms           INTEGER,
        claude_session_id     TEXT,
        permission_mode       TEXT NOT NULL,
        command_json          TEXT NOT NULL,
        exit_code             INTEGER,
        termination_reason    TEXT,
        error                 TEXT,
        result_text           TEXT,
        num_turns             INTEGER,
        tool_calls            INTEGER,
        input_tokens          INTEGER,
        output_tokens         INTEGER,
        cache_read_tokens     INTEGER,
        cache_creation_tokens INTEGER,
        cost_usd              REAL,
        permission_denials    INTEGER,
        human_intervention    INTEGER NOT NULL DEFAULT 0,
        context_exhausted     INTEGER NOT NULL DEFAULT 0,
        retries               INTEGER NOT NULL DEFAULT 0,
        log_path              TEXT,
        raw_result_json       TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
      CREATE INDEX IF NOT EXISTS idx_runs_agent ON runs(agent_id);
      CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at);

      CREATE TABLE IF NOT EXISTS run_events (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id  TEXT NOT NULL REFERENCES runs(id),
        ts      TEXT NOT NULL,
        type    TEXT NOT NULL,
        payload TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id);

      CREATE TABLE IF NOT EXISTS evals (
        id         TEXT PRIMARY KEY,
        run_id     TEXT NOT NULL REFERENCES runs(id),
        name       TEXT NOT NULL,
        kind       TEXT NOT NULL,
        status     TEXT NOT NULL,
        score      REAL,
        details    TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evals_run ON evals(run_id);
    `,
  },
  {
    version: 2,
    sql: `ALTER TABLE runs ADD COLUMN denied_tools_json TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    version: 3,
    sql: `ALTER TABLE runs ADD COLUMN mcp_json TEXT NOT NULL DEFAULT '{"mounted":[],"used":[],"allowListedMissing":[]}';`,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS schedules (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL UNIQUE,
        agent_id      TEXT NOT NULL,
        project_id    TEXT,
        prompt        TEXT NOT NULL,
        model         TEXT,
        cron          TEXT NOT NULL,
        time_zone     TEXT NOT NULL,
        enabled       INTEGER NOT NULL DEFAULT 1,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        next_run_at   TEXT,
        last_fired_at TEXT,
        last_outcome  TEXT,
        last_error    TEXT,
        last_run_id   TEXT,
        fires         INTEGER NOT NULL DEFAULT 0,
        skips         INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules (enabled, next_run_at);
      CREATE TABLE IF NOT EXISTS schedule_firings (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        schedule_id TEXT NOT NULL,
        fired_at    TEXT NOT NULL,
        outcome     TEXT NOT NULL,
        run_id      TEXT,
        error       TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_firings ON schedule_firings (schedule_id, id);
      CREATE TABLE IF NOT EXISTS scheduler_lease (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        holder     TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      ALTER TABLE runs ADD COLUMN schedule_id TEXT;
    `,
  },
  {
    // Subagent invocations: one row per Agent tool call observed in the stream (see SubagentRecord).
    version: 5,
    sql: `
      CREATE TABLE IF NOT EXISTS run_agents (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id                TEXT NOT NULL REFERENCES runs(id),
        agent_id              TEXT NOT NULL,
        parent_tool_use_id    TEXT,
        parent_agent_id       TEXT,
        subagent_type         TEXT NOT NULL,
        description           TEXT,
        prompt                TEXT,
        result_text           TEXT,
        status                TEXT NOT NULL,
        model                 TEXT,
        started_at            TEXT NOT NULL,
        ended_at              TEXT,
        duration_ms           INTEGER,
        tool_calls            INTEGER NOT NULL DEFAULT 0,
        tools_json            TEXT NOT NULL DEFAULT '[]',
        input_tokens          INTEGER,
        output_tokens         INTEGER,
        cache_read_tokens     INTEGER,
        cache_creation_tokens INTEGER,
        total_tokens          INTEGER,
        definition_hash       TEXT,
        UNIQUE (run_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS idx_run_agents_run ON run_agents(run_id);
      CREATE INDEX IF NOT EXISTS idx_run_agents_type ON run_agents(subagent_type);
      ALTER TABLE run_events ADD COLUMN agent_id TEXT;
    `,
  },
  {
    // "Run now" from a process that does not run agents (the dashboard): the request is a
    // timestamp on the row, consumed by whichever process holds the scheduler lease on its next tick.
    version: 6,
    sql: `ALTER TABLE schedules ADD COLUMN run_requested_at TEXT;`,
  },
  {
    // The process supervising a run (`role@host:pid`, see formatHolder). Orphan recovery only
    // fails `running` rows whose owner is gone; NULL = written before this column (always recovered).
    version: 7,
    sql: `ALTER TABLE runs ADD COLUMN owner TEXT;`,
  },
  {
    // The processes behind a run (see RunPhase): the main pass and, after a budget
    // exhaustion, the wrap-up pass that resumed the session with the reserve budget.
    version: 8,
    sql: `ALTER TABLE runs ADD COLUMN phases_json TEXT NOT NULL DEFAULT '[]';`,
  },
  {
    // Why a run needs review, computed once by RunManager at the terminal transition
    // (reviewReasons()); NULL while pending / running. Backfilled with the rule as it was
    // on this date so lists, badges and aggregates share one stored value.
    version: 9,
    sql: `ALTER TABLE runs ADD COLUMN review_reasons_json TEXT;`,
    backfill: backfillReviewReasons,
  },
  {
    // Resume-once on failure: a schedule (or its agent) may resume the session of a run that
    // ended budget_exhausted / timed_out on the next tick, once. The retry run points at the
    // run it resumed; the original is found through the index. The index is unique: the insert
    // of the retry row is the once-only claim, atomic across processes sharing the database.
    version: 10,
    sql: `
      ALTER TABLE schedules ADD COLUMN on_failure TEXT;
      ALTER TABLE schedules ADD COLUMN resume_budget_usd REAL;
      ALTER TABLE runs ADD COLUMN resumed_from_run_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_resumed_from ON runs(resumed_from_run_id);
    `,
  },
  {
    // Idle cost: per-schedule no-op marker (null = scheduler.noop_pattern) and the indexes the
    // 7-day stats read (runs by schedule and date, firings by schedule and date).
    version: 11,
    sql: `
      ALTER TABLE schedules ADD COLUMN noop_pattern TEXT;
      CREATE INDEX IF NOT EXISTS idx_runs_schedule_created ON runs(schedule_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_schedule_firings_time ON schedule_firings(schedule_id, fired_at);
    `,
  },
  {
    // Schedule gates: a cheap check (shell command or gate agent) before the real run. Gate
    // agent runs are runs of kind 'gate', so their cost is counted apart from the real runs.
    version: 12,
    sql: `
      ALTER TABLE schedules ADD COLUMN gate_json TEXT;
      ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'run';
      ALTER TABLE schedule_firings ADD COLUMN gate_run_id TEXT;
      ALTER TABLE schedule_firings ADD COLUMN gate_cost_usd REAL;
    `,
  },
  {
    // Tokens per model from the result line's modelUsage (subagents can run on another model).
    // NULL for older rows and for runs whose result carried no modelUsage.
    version: 13,
    sql: `ALTER TABLE runs ADD COLUMN usage_by_model_json TEXT;`,
  },
  {
    // Who pays for cost_usd: 'api' (ANTHROPIC_API_KEY in the child's environment) or
    // 'subscription'. Set when the run spawns; NULL for older rows (unknown, not guessed).
    version: 14,
    sql: `ALTER TABLE runs ADD COLUMN billing_type TEXT;`,
  },
  {
    // Why a run failed, as a code (classifyFailure): error_code (auth_required, provider_quota, ...),
    // its family (setup / limit / transient / refusal) and the detail some codes carry (login URL,
    // retry_not_before) as JSON. NULL for older rows and for failures that match no code.
    version: 15,
    sql: `
      ALTER TABLE runs ADD COLUMN error_code TEXT;
      ALTER TABLE runs ADD COLUMN error_family TEXT;
      ALTER TABLE runs ADD COLUMN error_detail_json TEXT;
    `,
  },
  {
    // Auto-pause: the scheduler pauses a schedule whose last scheduler.auto_pause_after runs were
    // all empty (0 tool calls) or needs review, and says why. auto_paused_at stays after a resume
    // so the runs before it do not count again.
    version: 16,
    sql: `
      ALTER TABLE schedules ADD COLUMN paused_reason TEXT;
      ALTER TABLE schedules ADD COLUMN auto_paused_at TEXT;
    `,
  },
  {
    // Schedule policies made explicit: what a busy tick does (concurrency_policy, only
    // skip_if_active) and what happens to ticks missed while nobody ticked (catch_up_policy,
    // skip_missed; enqueue_missed_with_cap is reserved). Existing rows get today's behaviour.
    version: 17,
    sql: `
      ALTER TABLE schedules ADD COLUMN concurrency_policy TEXT NOT NULL DEFAULT 'skip_if_active';
      ALTER TABLE schedules ADD COLUMN catch_up_policy TEXT NOT NULL DEFAULT 'skip_missed';
    `,
  },
  {
    // Monthly budgets per scope (global / agent / project), calendar month in UTC, compared with
    // the recorded cost of the scope's runs. One per scope: scope_id is NULL for global, so the
    // unique index is on COALESCE(scope_id, '').
    version: 18,
    sql: `
      CREATE TABLE IF NOT EXISTS budgets (
        id           TEXT PRIMARY KEY,
        scope        TEXT NOT NULL CHECK (scope IN ('global', 'agent', 'project')),
        scope_id     TEXT,
        amount_usd   REAL NOT NULL CHECK (amount_usd > 0),
        warn_percent INTEGER NOT NULL DEFAULT 80,
        hard_stop    INTEGER NOT NULL DEFAULT 1,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_budgets_scope ON budgets(scope, COALESCE(scope_id, ''));
    `,
  },
  {
    // Eval bundle: what exactly ran, so runs compare like with like. agent_hash = agentDefinitionHash
    // at start time (the agent spec, plus the project agent file of a link); claude_code_version from
    // the init line. model_used was there from the start. NULL for older rows (unknown, not guessed).
    version: 19,
    sql: `
      ALTER TABLE runs ADD COLUMN agent_hash TEXT;
      ALTER TABLE runs ADD COLUMN claude_code_version TEXT;
    `,
  },
  {
    // When the run last produced output (any stream-json event), written by RunManager at most
    // every LAST_EVENT_WRITE_MS. The dashboard shows "no output for N min" on silent running rows.
    // NULL for older rows and for runs that never emitted an event.
    version: 20,
    sql: `ALTER TABLE runs ADD COLUMN last_event_at TEXT;`,
  },
  {
    // What makes a schedule due (trigger_kind, only 'cron' for now: room for API triggers) and a
    // pause of the whole scheduler until an instant (pause_scheduler), one row, read every tick.
    version: 21,
    sql: `
      ALTER TABLE schedules ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'cron';
      CREATE TABLE IF NOT EXISTS scheduler_pause (
        id           INTEGER PRIMARY KEY CHECK (id = 1),
        paused_until TEXT NOT NULL,
        paused_at    TEXT NOT NULL,
        reason       TEXT,
        paused_by    TEXT
      );
    `,
  },
  {
    // Deferred busy fire (scheduler.defer_busy): a scheduled fire refused by a concurrency guard
    // stays pending, one per schedule, retried every tick until it starts or deferred_until (the
    // next cron occurrence) passes; deferred_reason is the busy message of the original tick.
    // Apart from run_requested_at, which is a manual "run now" and fires even when paused.
    version: 22,
    sql: `
      ALTER TABLE schedules ADD COLUMN deferred_until TEXT;
      ALTER TABLE schedules ADD COLUMN deferred_reason TEXT;
    `,
  },
  {
    // Continuing a session (run_agent resume_run_id, a schedule's continue): the run whose Claude
    // session this run continues. Apart from resumed_from_run_id (the one retry of on_failure:
    // resume_once, unique): a run may be continued any number of times and a continuation can be
    // continued again (a chain), so the index is not unique. continue_session = the schedule's
    // `continue` flag: every fire continues the schedule's last ended run.
    version: 23,
    sql: `
      ALTER TABLE runs ADD COLUMN continued_from_run_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_runs_continued_from ON runs(continued_from_run_id);
      ALTER TABLE schedules ADD COLUMN continue_session INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // Run titles (run_agent title, run --title, a schedule's title stamped on every fire): what the
    // run is for, shown instead of the truncated first prompt line (runLabel). NULL = no title.
    version: 24,
    sql: `
      ALTER TABLE runs ADD COLUMN title TEXT;
      ALTER TABLE schedules ADD COLUMN title TEXT;
    `,
  },
  {
    // Fail closed on unknown cost: how a finished run's cost_usd is known (reported = API key or
    // unknown billing type, estimated = subscription, unpriced = no cost; NULL while it runs) and
    // whether a budget counts unpriced and running runs at a stand-in amount (count, the default)
    // or ignores them (allow). Finished rows are backfilled; old unpriced rows of the month count.
    version: 25,
    sql: `
      ALTER TABLE runs ADD COLUMN cost_status TEXT;
      ALTER TABLE budgets ADD COLUMN unpriced_policy TEXT NOT NULL DEFAULT 'count' CHECK (unpriced_policy IN ('count', 'allow'));
      UPDATE runs SET cost_status = CASE
          WHEN cost_usd IS NULL THEN 'unpriced'
          WHEN billing_type = 'subscription' THEN 'estimated'
          ELSE 'reported'
        END
        WHERE status IN ('completed', 'failed', 'cancelled', 'timed_out');
    `,
  },
  {
    // The --max-budget-usd cap a run was started with (main pass plus wrap-up reserve), whatever
    // set it: the agent, a run_agent max_budget_usd override or a resume budget. A budget counts a
    // run of unknown cost at this cap first. NULL for older rows: they fall back to their phases.
    version: 26,
    sql: `
      ALTER TABLE runs ADD COLUMN max_budget_usd REAL;
    `,
  },
  {
    // The raw log as written (claude.max_log_bytes): size and SHA-256 of data/logs/<run_id>.jsonl,
    // filled by RunManager when the run ends, and whether the writer stopped at the cap (1). NULL for
    // older rows, for runs still going, and when the file could not be read.
    version: 27,
    sql: `
      ALTER TABLE runs ADD COLUMN log_bytes INTEGER;
      ALTER TABLE runs ADD COLUMN log_sha256 TEXT;
      ALTER TABLE runs ADD COLUMN log_truncated INTEGER;
    `,
  },
  {
    // Skills an agent declares (`skills:`, issue #48): the id of the content-addressed bundle under
    // data/skill-bundles/ the run got with --add-dir, so get_run shows which skills were available.
    // NULL = the agent declares none (or none of them resolved).
    version: 28,
    sql: `
      ALTER TABLE runs ADD COLUMN skills_bundle TEXT;
    `,
  },
  {
    // The dashboard's "seen" state of an Alerts item (DS-32, issue #430). item_key = kind + subject
    // id + the id of the latest event of the item, so a new event is a new key and the item comes
    // back by itself. Rows that match no current item are inert (attention-acks.ts prunes them).
    version: 29,
    sql: `
      CREATE TABLE IF NOT EXISTS attention_acks (
        item_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_attention_acks_subject ON attention_acks(kind, subject_id);
    `,
  },
  {
    // Tool calls Claude Code's sandbox blocked (issue #447): the structured `sandbox_violation`
    // marker counted by the parser, main pass plus wrap-up, set at the terminal transition. A
    // count above 0 is the `sandbox_blocked` review reason. NULL for older rows and running runs.
    version: 30,
    sql: `
      ALTER TABLE runs ADD COLUMN sandbox_violations INTEGER;
    `,
  },
  {
    // The agent CLI that ran (issue #445, `harness:` in agent frontmatter): one run path, one
    // adapter per harness. Every row before this one ran Claude Code.
    version: 31,
    sql: `
      ALTER TABLE runs ADD COLUMN harness TEXT NOT NULL DEFAULT 'claude';
    `,
  },
  {
    // What a run produced, as data (issue #382, observability/artifacts.ts): today only `pr`, the
    // URL printed by a main-session `gh pr create`, or repeated in the final text of a run that
    // created one. Written when the run ends, before its terminal transition.
    version: 32,
    sql: `
      CREATE TABLE IF NOT EXISTS run_artifacts (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id     TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL,
        value      TEXT NOT NULL,
        source     TEXT NOT NULL CHECK (source IN ('tool_result', 'result_text')),
        created_at TEXT NOT NULL,
        UNIQUE (run_id, kind, value)
      );
    `,
  },
  {
    // The persona of a link on its own (issue #463): projectAgentDefinitionHash of
    // <project>/.claude/agents/<claude_agent>.md at start time, so a scheduled fire can tell that
    // the project agent file changed since the schedule's previous run. NULL for own agents,
    // a missing file and older rows. agent_hash still covers envelope and persona together.
    version: 33,
    sql: `
      ALTER TABLE runs ADD COLUMN project_agent_hash TEXT;
    `,
  },
  {
    // The effort requested for the run (issue #496): the value RunManager put on the execution
    // request (`effort:` of the agent). NULL when none was passed (the CLI's default) and for
    // older rows; the effective effort is not reported by any CLI, so it is never guessed.
    version: 34,
    sql: `
      ALTER TABLE runs ADD COLUMN effort TEXT;
    `,
  },
  {
    // A schedule's effort override (issue #497), next to its model: NULL = the agent's `effort:`.
    version: 35,
    sql: `
      ALTER TABLE schedules ADD COLUMN effort TEXT;
    `,
  },
  {
    // The named account that paid for the run (issue #481, `account:` in agent frontmatter, one of
    // `accounts:` in duskfleet.yaml). NULL for the harness's default login and for older rows.
    version: 36,
    sql: `
      ALTER TABLE runs ADD COLUMN account TEXT;
    `,
  },
  {
    // The agent mark's colours (DS-37, issue #638): a project's ground and an agent's figure, each a
    // palette name (config/colours.ts). Rows, not files: builtin agents (config/agents) and the
    // committed projects.yaml are never written by code. No row = a deterministic default on read.
    version: 37,
    sql: `
      CREATE TABLE IF NOT EXISTS mark_colours (
        kind       TEXT NOT NULL CHECK (kind IN ('project', 'agent')),
        subject_id TEXT NOT NULL,
        colour     TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (kind, subject_id)
      );
    `,
  },
];

/**
 * SHA-256 of every migration's SQL (whitespace-normalised), in order. A test pins the
 * digests of the applied migrations so that an edit to an existing entry, instead of a
 * new one, fails the build: an edited migration never reaches databases that already
 * recorded that version.
 */
export function migrationDigests(): ReadonlyArray<{ version: number; sha256: string }> {
  return MIGRATIONS.map((m) => ({
    version: m.version,
    sha256: createHash("sha256").update(m.sql.replace(/\s+/g, " ").trim()).digest("hex"),
  }));
}

function backfillReviewReasons(db: DatabaseSync): void {
  const rows = db
    .prepare(
      "SELECT id, status, termination_reason, error, exit_code, human_intervention, permission_denials, context_exhausted, mcp_json FROM runs WHERE review_reasons_json IS NULL",
    )
    .all() as Array<{
    id: string;
    status: string;
    termination_reason: string | null;
    error: string | null;
    exit_code: number | null;
    human_intervention: number;
    permission_denials: number | null;
    context_exhausted: number;
    mcp_json: string | null;
  }>;
  const update = db.prepare("UPDATE runs SET review_reasons_json = ? WHERE id = ?");
  let n = 0;
  for (const r of rows) {
    if (!TERMINAL_STATUSES.has(r.status as never)) continue;
    let allowListedMissing: string[] = [];
    try {
      const mcp = r.mcp_json ? (JSON.parse(r.mcp_json) as { allowListedMissing?: unknown }) : null;
      if (Array.isArray(mcp?.allowListedMissing)) allowListedMissing = mcp.allowListedMissing as string[];
    } catch {
      // a malformed mcp_json never blocked the dashboard before; it does not block the migration either
    }
    const reasons = reviewReasons({
      status: r.status as never,
      terminationReason: r.termination_reason,
      error: r.error,
      exitCode: r.exit_code,
      humanIntervention: r.human_intervention === 1,
      permissionDenials: r.permission_denials,
      contextExhausted: r.context_exhausted === 1,
      mcp: { allowListedMissing },
    });
    update.run(JSON.stringify(reasons), r.id);
    n++;
  }
  if (n) log.info(`review reasons computed for ${n} finished run(s)`);
}

/** "applied 21 migrations (0 → 21)": the schema versions before and after the batch. */
function migrationsLine(count: number, from: number, to: number): string {
  return `applied ${count} migration${count === 1 ? "" : "s"} (${from} → ${to})`;
}

/** How long a write waits for another process's transaction before it fails with "database is locked". */
export const BUSY_TIMEOUT_MS = 5000;

/** SQLITE_BUSY, any extended code (BUSY_RECOVERY, BUSY_SNAPSHOT, ...). */
function isBusy(err: unknown): boolean {
  const e = err as { errcode?: unknown; message?: unknown };
  if (typeof e?.errcode === "number" && (e.errcode & 0xff) === 5) return true;
  return typeof e?.message === "string" && e.message.includes("database is locked");
}

/** Runs `fn`, retrying every 25 ms while it fails with SQLITE_BUSY, for at most the busy timeout. */
function retryWhileBusy(fn: () => void): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fn();
      return;
    } catch (err) {
      if (!isBusy(err) || Date.now() >= deadline) throw err;
      Atomics.wait(pause, 0, 0, 25);
    }
  }
}

export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "duskfleet.db");
  adoptLegacyDatabase(dataDir, file);
  const db = new DatabaseSync(file);
  // Several processes write this file (serve, one MCP server per host session, the CLI, the
  // dashboard's few writes). Without a busy timeout a write that meets another process's
  // transaction fails at once with "database is locked", and a tick failing between two writes
  // leaves half a state behind (a run spawned but never marked running, seen 2026-11-03). Wait instead.
  // First, before journal_mode = WAL: switching the mode needs a lock too.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  // SQLite skips the busy handler when waiting could deadlock: switching a fresh file to WAL
  // while another process does the same, or an autocommit write whose read snapshot went stale
  // (SQLITE_BUSY_SNAPSHOT). Several processes opening a new file together hit both (CI, #540),
  // so these two statements retry on "database is locked" until the busy timeout runs out.
  retryWhileBusy(() => db.exec("PRAGMA journal_mode = WAL;"));
  db.exec("PRAGMA foreign_keys = ON;");
  // IMMEDIATE: the write lock is taken up front (waiting through the busy handler), never upgraded.
  retryWhileBusy(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
      db.exec("COMMIT");
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
  });

  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map((r) => r.version),
  );
  // Another process may be migrating the same file right now (the MCP servers, `serve` and the
  // dashboard start together after a login or an upgrade, #540). Each migration takes the write
  // lock up front (IMMEDIATE, waiting up to the busy timeout) and re-checks its version under it:
  // a version the other process committed meanwhile is skipped, never applied twice.
  const isApplied = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?");
  // One line for the whole batch (a fresh install applies them all), logged even when a later one fails.
  const from = Math.max(0, ...applied);
  let count = 0;
  let to = from;
  try {
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      db.exec("BEGIN IMMEDIATE");
      try {
        if (isApplied.get(m.version)) {
          db.exec("COMMIT");
          continue;
        }
        db.exec(m.sql);
        m.backfill?.(db);
        db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
          m.version,
          new Date().toISOString(),
        );
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      count++;
      to = m.version;
    }
  } finally {
    if (count) log.info(migrationsLine(count, from, to));
  }
  log.debug(`database open`, { file });
  return db;
}

/**
 * One-time rename of the pre-Duskfleet database (`gabfactory.db`, with its WAL and shm
 * files) to the new name, so an existing installation keeps its runs. No-op once the
 * new file exists.
 */
function adoptLegacyDatabase(dataDir: string, file: string): void {
  if (existsSync(file)) return;
  const legacy = path.join(dataDir, "gabfactory.db");
  if (!existsSync(legacy)) return;
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(legacy + suffix)) renameSync(legacy + suffix, file + suffix);
  }
  log.info(`renamed legacy database gabfactory.db to ${path.basename(file)}`);
}
