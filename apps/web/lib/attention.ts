/**
 * The /attention page and the nav badge (DS-28, issue #69): everything that needs a human, as
 * items grouped by kind in a fixed order. A pure view of what the database already says (stored
 * `reviewReasons`, `errorCode`, schedule rows and firings, budget statuses). An item leaves when
 * its cause is fixed, or when it is older than the window. Its only state is "seen" (DS-32, issue
 * #430): `applySeen` moves the items with an ack for their current key to the Seen group.
 *
 * Pure (no database, no `server-only`): lib/data.ts reads the inputs, the tests feed them.
 */
import {
  type BudgetStatus,
  type FailureCode,
  failureFix,
  harnessFailures,
  isBudgetPause,
  isClaudeNotFound,
  isOrphaned,
  linkFolder,
  type ProjectAgentChange,
  projectAgentFile,
  REVIEW_REASON_LABELS,
  type Run,
  type Schedule,
  type ScheduleFiring,
  type SkippedAgentFile,
} from "@duskfleet/core";

/** Items older than this are absent (owner decision on #69: 48 hours, not 7 days). */
export const ATTENTION_WINDOW_MS = 48 * 3600_000;
/**
 * A schedule whose last firings in a row were all `skipped_busy`, at least this many times
 * (`deferred` rows in between do not break the streak: they precede each `skipped_busy`).
 */
export const BUSY_STREAK_MIN = 3;

/** Fixed order of the sections; empty ones are hidden. */
export const SECTION_KINDS = [
  "login",
  "files",
  "failed",
  "review",
  "schedules",
  "personas",
  "budgets",
  "busy",
] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

export const SECTION_TITLES: Record<SectionKind, string> = {
  login: "Login and quota errors",
  files: "Agent files that do not load",
  failed: "Failed runs",
  review: "Needs review",
  schedules: "Schedules paused or in error",
  personas: "Link personas changed",
  budgets: "Budget warnings",
  busy: "Repeated skipped busy",
};

export type Tone = "bad" | "warn" | "neutral";

/** The codes of the login section: setup errors of the whole machine, not of one agent. */
export type LoginCode = "auth_required" | "provider_quota" | "claude_not_found";

/**
 * The fix text "How to fix" opens, for a run of `harness` (#550: Claude Code's when absent): core's
 * `failureFix` and the harness's not-found line, one place with the CLI's hint table.
 */
export function loginFix(code: LoginCode, harness?: string | null): string {
  const texts = harnessFailures(harness);
  return code === "claude_not_found" ? texts.fixes.not_found : failureFix(code, null, texts);
}

/** Claude Code's fixes (the default harness); `loginFix` gives another harness's. */
export const LOGIN_FIXES: Record<LoginCode, string> = {
  auth_required: loginFix("auth_required"),
  provider_quota: loginFix("provider_quota"),
  claude_not_found: loginFix("claude_not_found"),
};

/** Badge and summary of a login code on a run of `harness`; the not-found ones name the CLI. */
function loginLabels(code: LoginCode, harness: string): { badge: string; summary: string } {
  if (code === "auth_required") return { badge: "Login error", summary: "Not logged in" };
  if (code === "provider_quota") return { badge: "Quota", summary: "Usage limit reached" };
  const name = `${harness.charAt(0).toUpperCase()}${harness.slice(1)}`;
  return { badge: `${name} not found`, summary: `${harnessFailures(harness).cli} not found` };
}

/**
 * What every item carries for the "seen" state (DS-32, issue #430). The ack key is
 * `kind:subjectId:eventId` (`ackKey`): a new event of the same subject is a new key, so a seen
 * item comes back by itself.
 */
interface ItemBase {
  /** The agent, schedule, budget or login code the item is about. */
  subjectId: string;
  /** The latest event that makes up the item: run id, firing id, budget month + threshold. */
  eventId: string;
  /** False for the kinds that leave only when fixed (login and quota, a spent hard-stop budget). */
  dismissable: boolean;
  /** "df-planner · timed out": the toast and the seen toggle's accessible name. */
  label: string;
  /** Set by `applySeen` on an item of the Seen group: when its current key was marked seen. */
  seenAt?: string;
  /** Set by `applySeen` on an unseen item an older event of which was seen: that older `seen_at`. */
  newSinceSeen?: string;
}

export interface LoginItem extends ItemBase {
  kind: "login";
  key: string;
  tone: "bad";
  code: LoginCode;
  /** The harness whose CLI failed (`claude` for older rows): one item per harness and code. */
  harness: string;
  badge: string;
  /** "claude CLI · 3 agents", "cursor CLI · 1 agent" */
  title: string;
  detail: string;
  agents: string[];
  runs: number;
  /** The newest run it folds in. */
  runId: string;
  at: string;
  fix: string;
}

export interface RunItem extends ItemBase {
  kind: "failed" | "review";
  key: string;
  tone: "bad" | "warn";
  /** "Timed out", "Timed out ×5", "Needs review ×2" */
  badge: string;
  agentId: string;
  project: string;
  detail: string;
  model: string | null;
  durationMs: number | null;
  /** The newest run of the agent in this section; the row opens it. */
  runId: string;
  /** How many of the agent's runs the item folds in. */
  count: number;
  at: string;
}

export interface ScheduleItem extends ItemBase {
  kind: "schedules";
  key: string;
  tone: "bad" | "warn";
  badge: string;
  scheduleId: string;
  name: string;
  agentId: string;
  detail: string;
  /** When it was auto-paused, or the errored firing. */
  at: string;
  /** Next cron occurrence: what resuming it would fire next. */
  nextAt: string | null;
}

export interface BudgetItem extends ItemBase {
  kind: "budgets";
  key: string;
  tone: "bad" | "warn";
  badge: string;
  /** "global · November" */
  title: string;
  detail: string;
  countedUsd: number;
  amountUsd: number;
}

export interface BusyItem extends ItemBase {
  kind: "busy";
  key: string;
  tone: "neutral";
  badge: string;
  scheduleId: string;
  name: string;
  agentId: string;
  streak: number;
  detail: string;
  at: string;
}

/** An agent file the loader skipped (#462): leaves only when the file loads again. */
export interface AgentFileItem extends ItemBase {
  kind: "files";
  key: string;
  tone: "bad";
  badge: string;
  /** The id the file declares (or its file name). */
  agentId: string;
  /** The file as the Agents page names it: repo-relative, `~/...` or absolute. */
  file: string;
  /** builtin (config/agents) or user (data/agents). */
  source: string;
  /** The loader's error, first line. */
  detail: string;
}

/** A scheduled link run whose project agent file changed since the schedule's previous run (#463). */
export interface PersonaItem extends ItemBase {
  kind: "personas";
  key: string;
  tone: "warn";
  badge: string;
  scheduleId: string;
  name: string;
  agentId: string;
  /** The project agent file in the harness's folder (`.claude/agents/<name>.md`), or null when the agent is no longer a link. */
  personaFile: string | null;
  detail: string;
  /** The run that started with the changed file; the row opens it. */
  runId: string;
  previousRunId: string;
  at: string;
}

export type AttentionItem = LoginItem | AgentFileItem | RunItem | ScheduleItem | PersonaItem | BudgetItem | BusyItem;

interface ItemsByKind {
  login: LoginItem;
  files: AgentFileItem;
  failed: RunItem;
  review: RunItem;
  schedules: ScheduleItem;
  personas: PersonaItem;
  budgets: BudgetItem;
  busy: BusyItem;
}

export interface AttentionSection<K extends SectionKind = SectionKind> {
  kind: K;
  title: string;
  items: Array<ItemsByKind[K]>;
}

/** What the nav badge shows: the number of items (causes, never runs) and its colour. */
export interface AttentionBadge {
  count: number;
  tone: "bad" | "warn";
}

export type AttentionRun = Pick<
  Run,
  | "id"
  | "agentId"
  | "status"
  | "createdAt"
  | "endedAt"
  | "durationMs"
  | "toolCalls"
  | "modelUsed"
  | "modelRequested"
  | "error"
  | "errorCode"
  | "reviewReasons"
  | "deniedTools"
> & { projectLabel: string; harness?: string | undefined };

export type AttentionSchedule = Pick<
  Schedule,
  "id" | "name" | "agentId" | "enabled" | "pausedReason" | "autoPausedAt" | "lastOutcome" | "lastError" | "lastFiredAt"
> & {
  /** Next cron occurrence from now, whether paused or not (null when the cron does not parse). */
  theoreticalNextAt: string | null;
  /** Newest first. The id makes up the item key; a row without one keys on its time. */
  firings: Array<Pick<ScheduleFiring, "firedAt" | "outcome"> & { id?: number }>;
};

export type AttentionBudget = Pick<
  BudgetStatus,
  | "id"
  | "scope"
  | "scopeId"
  | "amountUsd"
  | "warnPercent"
  | "hardStop"
  | "countedUsd"
  | "percent"
  | "state"
  | "periodStart"
>;

export interface AttentionInput {
  now: number;
  /** Ended runs (kind `run`), any agent, newest first. Older than the window are dropped here too. */
  runs: AttentionRun[];
  schedules: AttentionSchedule[];
  /** Every budget with its status; the ones under their warning are dropped here. */
  budgets: AttentionBudget[];
  /** The agent files the loaded config skipped (`config.skippedAgents`); absent = none. */
  skippedAgents?: AttentionSkippedAgent[];
  /** Per schedule, its last run's project agent file against the previous run's; absent = none. */
  personaChanges?: AttentionPersonaChange[];
}

/** `SkippedAgentFile` with the file already labelled for display (no home path). */
export type AttentionSkippedAgent = Pick<SkippedAgentFile, "id" | "source" | "error"> & { file: string };

/** A schedule's last run and core's `compareProjectAgent` of it against the previous run. */
export interface AttentionPersonaChange {
  scheduleId: string;
  name: string;
  agentId: string;
  /** The link's `claude_agent` / `project_agent` today, or null when the agent is gone or no longer a link. */
  claudeAgent: string | null;
  /** The agent's `harness:` (Claude Code when absent): it decides the project agent's folder. */
  harness?: string | undefined;
  runId: string;
  /** When the last run started. */
  at: string;
  change: Pick<ProjectAgentChange, "previousRunId" | "changed">;
}

const at = (r: AttentionRun) => r.endedAt ?? r.createdAt;
const newestFirst = <T extends { at: string }>(a: T, b: T) => b.at.localeCompare(a.at);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The login-section code of a run, or null: a setup error of the machine rather than of the agent. */
export function loginCode(run: Pick<Run, "status" | "error" | "errorCode">): LoginCode | null {
  if (run.errorCode === "auth_required" || run.errorCode === "provider_quota") return run.errorCode;
  if (run.status === "failed" && isClaudeNotFound(run.error)) return "claude_not_found";
  return null;
}

/** Completed with no stored review reason: the run that clears its agent's earlier items. */
function isClean(run: AttentionRun): boolean {
  return run.status === "completed" && run.reviewReasons.length === 0;
}

function minutes(ms: number | null): string {
  return ms === null ? "?" : plural(Math.max(1, Math.round(ms / 60_000)), "min", "min");
}

function failedBadge(run: AttentionRun): string {
  if (isOrphaned(run)) return "Orphaned";
  if (run.status === "timed_out") return "Timed out";
  return "Failed";
}

function firstLine(text: string, max = 200): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line.trim();
}

function failedDetail(run: AttentionRun): string {
  if (run.status === "timed_out") {
    return `Timed out after ${minutes(run.durationMs)}, ${plural(run.toolCalls ?? 0, "tool call")}`;
  }
  if (run.error) return firstLine(run.error);
  return run.errorCode ? `Failed: ${run.errorCode as FailureCode}` : "Failed";
}

function reviewDetail(run: AttentionRun): string {
  const labels = run.reviewReasons.map((r) => REVIEW_REASON_LABELS[r]);
  const denied = [...new Set(run.deniedTools.map((d) => d.tool))];
  const head = `Completed with: ${labels.join(", ")}`;
  return denied.length ? `${head} (${denied.join(", ")} refused)` : head;
}

function loginItems(runs: AttentionRun[]): { items: LoginItem[]; folded: Set<string> } {
  const folded = new Set<string>();
  // One group per harness and code (#550): a Cursor login error is not Claude Code's.
  const byGroup = new Map<string, { code: LoginCode; harness: string; list: AttentionRun[] }>();
  const done = new Set<string>();
  // Newest first: a code's runs count until a later run of the same harness (any agent) ended without that code.
  for (const run of runs) {
    const harness = run.harness ?? "claude";
    const code = loginCode(run);
    for (const c of ["auth_required", "provider_quota", "claude_not_found"] as const) {
      if (c !== code) done.add(`${harness}:${c}`);
    }
    const group = `${harness}:${code}`;
    if (!code || done.has(group)) continue;
    const entry = byGroup.get(group) ?? { code, harness, list: [] };
    entry.list.push(run);
    byGroup.set(group, entry);
  }
  const items: LoginItem[] = [];
  for (const { code, harness, list } of byGroup.values()) {
    for (const r of list) folded.add(r.id);
    const agents = [...new Set(list.map((r) => r.agentId))];
    const label = loginLabels(code, harness);
    // Claude Code keeps its pre-#550 subject, so its key does not change.
    const subjectId = harness === "claude" ? code : `${harness}:${code}`;
    items.push({
      kind: "login",
      key: `login:${subjectId}`,
      subjectId,
      eventId: list[0]!.id,
      dismissable: false,
      label: `${harness} CLI · ${label.badge.toLowerCase()}`,
      tone: "bad",
      code,
      harness,
      badge: label.badge,
      title: `${harness} CLI · ${plural(agents.length, "agent")}`,
      // `claude_not_found` is the code's historic name; the text says what happened, for any CLI.
      detail: `${label.summary}: ${plural(list.length, "run")} failed with ${code === "claude_not_found" ? "spawn ENOENT" : code} (${agents.join(", ")})`,
      agents,
      runs: list.length,
      runId: list[0]!.id,
      at: at(list[0]!),
      fix: loginFix(code, harness),
    });
  }
  return { items: items.sort(newestFirst), folded };
}

function runItems(
  runs: AttentionRun[],
  folded: Set<string>,
  handPaused: Set<string>,
): { failed: RunItem[]; review: RunItem[] } {
  const byAgent = new Map<string, AttentionRun[]>();
  for (const r of runs) byAgent.set(r.agentId, [...(byAgent.get(r.agentId) ?? []), r]);
  const failed: RunItem[] = [];
  const review: RunItem[] = [];
  for (const [agentId, list] of byAgent) {
    // A schedule paused by hand means someone already looked at this agent.
    if (handPaused.has(agentId)) continue;
    const clean = list.findIndex(isClean);
    const open = (clean === -1 ? list : list.slice(0, clean)).filter((r) => !folded.has(r.id));
    const bad = open.filter((r) => r.status === "failed" || r.status === "timed_out");
    const warn = open.filter((r) => r.status === "completed" && r.reviewReasons.length > 0);
    const item = (kind: "failed" | "review", group: AttentionRun[]): RunItem => {
      const head = group[0]!;
      const label = kind === "failed" ? failedBadge(head) : "Needs review";
      return {
        kind,
        key: `${kind}:${agentId}`,
        subjectId: agentId,
        eventId: head.id,
        dismissable: true,
        label: `${agentId} · ${label.toLowerCase()}`,
        tone: kind === "failed" ? "bad" : "warn",
        badge: group.length > 1 ? `${label} ×${group.length}` : label,
        agentId,
        project: head.projectLabel,
        detail: kind === "failed" ? failedDetail(head) : reviewDetail(head),
        model: head.modelUsed ?? head.modelRequested,
        durationMs: head.durationMs,
        runId: head.id,
        count: group.length,
        at: at(head),
      };
    };
    if (bad.length) failed.push(item("failed", bad));
    if (warn.length) review.push(item("review", warn));
  }
  return { failed: failed.sort(newestFirst), review: review.sort(newestFirst) };
}

/** A firing's part of an item key: its row id, or its time for a row read without one. */
const firingEvent = (f: { id?: number; firedAt: string } | undefined, fallback: string) =>
  f ? (f.id !== undefined ? String(f.id) : f.firedAt) : fallback;

function scheduleItems(schedules: AttentionSchedule[], since: number): ScheduleItem[] {
  const items: ScheduleItem[] = [];
  for (const s of schedules) {
    // The newest firing or outcome row: an auto-pause writes one, so does an errored fire.
    const seen = { subjectId: s.id, dismissable: true };
    // A budget pause (#546) is the Budgets section's item, not an auto-pause.
    if (!s.enabled && s.pausedReason && !isBudgetPause(s.pausedReason)) {
      const when = s.autoPausedAt ?? s.lastFiredAt;
      if (!when || Date.parse(when) < since) continue;
      items.push({
        kind: "schedules",
        key: `schedule:${s.id}`,
        ...seen,
        eventId: firingEvent(s.firings[0], when),
        label: `${s.name} · auto-paused`,
        tone: "warn",
        badge: "Auto-paused",
        scheduleId: s.id,
        name: s.name,
        agentId: s.agentId,
        detail: s.pausedReason,
        at: when,
        nextAt: s.theoreticalNextAt,
      });
    } else if (s.enabled && s.lastOutcome === "error" && s.lastFiredAt && Date.parse(s.lastFiredAt) >= since) {
      items.push({
        kind: "schedules",
        key: `schedule:${s.id}`,
        ...seen,
        eventId: firingEvent(s.firings[0], s.lastFiredAt),
        label: `${s.name} · error`,
        tone: "bad",
        badge: "Error",
        scheduleId: s.id,
        name: s.name,
        agentId: s.agentId,
        detail: s.lastError ? firstLine(s.lastError) : "The last firing failed",
        at: s.lastFiredAt,
        nextAt: s.theoreticalNextAt,
      });
    }
  }
  return items.sort(newestFirst);
}

const MONTH = new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" });
const usd = (n: number) => `$${n.toFixed(2)}`;

function budgetItems(budgets: AttentionBudget[]): BudgetItem[] {
  return budgets
    .filter((b) => b.state !== "ok")
    .sort((a, b) => b.percent - a.percent)
    .map((b) => {
      const spent = b.state === "over" && b.hardStop;
      const title = `${b.scope === "global" ? "global" : `${b.scope} ${b.scopeId}`} · ${MONTH.format(new Date(b.periodStart))}`;
      return {
        kind: "budgets",
        key: `budget:${b.id}`,
        subjectId: b.id,
        // Month + the threshold crossed: the next threshold (or month) is a new event.
        eventId: `${b.periodStart.slice(0, 7)}:${b.state}`,
        dismissable: !spent,
        label: `${title} · budget ${Math.round(b.percent)} %`,
        tone: spent ? "bad" : "warn",
        badge: `Budget ${Math.round(b.percent)} %`,
        title,
        detail:
          `${usd(b.countedUsd)} of ${usd(b.amountUsd)} spent; warns at ${b.warnPercent} %, ` +
          (b.hardStop ? (spent ? "hard stop reached: new runs are refused" : "hard stop at 100 %") : "no hard stop"),
        countedUsd: b.countedUsd,
        amountUsd: b.amountUsd,
      };
    });
}

function busyItems(schedules: AttentionSchedule[], since: number): BusyItem[] {
  const items: BusyItem[] = [];
  for (const s of schedules) {
    if (!s.enabled) continue;
    // Under scheduler.defer_busy a busy tick writes a `deferred` row and the `skipped_busy`
    // row only comes when that deferral expires: skip deferred rows, stop at anything else.
    let streak = 0;
    let last: AttentionSchedule["firings"][number] | undefined;
    // `last` is the newest skipped_busy row: its id is the item's event.
    for (const f of s.firings) {
      if (f.outcome === "deferred") continue;
      if (f.outcome !== "skipped_busy") break;
      last ??= f;
      streak++;
    }
    if (streak < BUSY_STREAK_MIN || !last || Date.parse(last.firedAt) < since) continue;
    items.push({
      kind: "busy",
      key: `busy:${s.id}`,
      subjectId: s.id,
      eventId: firingEvent(last, last.firedAt),
      dismissable: true,
      label: `${s.name} · skipped busy ×${streak}`,
      tone: "neutral",
      badge: `Skipped busy ×${streak}`,
      scheduleId: s.id,
      name: s.name,
      agentId: s.agentId,
      streak,
      detail: `${streak} fires in a row skipped: the agent or project was still busy with an earlier run`,
      at: last.firedAt,
    });
  }
  return items.sort(newestFirst);
}

/**
 * One item per skipped agent file, never dismissable: it leaves when the file loads again (the
 * next config read no longer lists it). No window: a broken file stays broken until fixed.
 */
function agentFileItems(skipped: AttentionSkippedAgent[]): AgentFileItem[] {
  return skipped
    .map((s) => ({
      kind: "files" as const,
      key: `agentFile:${s.file}`,
      subjectId: s.file,
      // The error is the event: a different error of the same file is a different item.
      eventId: firstLine(s.error),
      dismissable: false,
      label: `${s.file} · does not load`,
      tone: "bad" as const,
      badge: "Does not load",
      agentId: s.id,
      file: s.file,
      source: s.source,
      detail: firstLine(s.error),
    }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * One item per schedule whose last run started with a project agent file other than the previous
 * run's. The run id is the event: a later change is a later run, so a new item after "seen".
 */
function personaItems(changes: AttentionPersonaChange[], since: number): PersonaItem[] {
  const items: PersonaItem[] = [];
  for (const c of changes) {
    if (!c.change.changed || Date.parse(c.at) < since) continue;
    // The harness's folder (Copilot: .github/agents/<name>.agent.md), as the run read it.
    const personaFile = c.claudeAgent ? projectAgentFile(linkFolder(c), c.claudeAgent) : null;
    items.push({
      kind: "personas",
      key: `persona:${c.scheduleId}`,
      subjectId: c.scheduleId,
      eventId: c.runId,
      dismissable: true,
      label: `${c.name} · persona changed`,
      tone: "warn",
      badge: "Persona changed",
      scheduleId: c.scheduleId,
      name: c.name,
      agentId: c.agentId,
      personaFile,
      detail: `${personaFile ?? "The project agent file"} changed since the previous run (${c.change.previousRunId})`,
      runId: c.runId,
      previousRunId: c.change.previousRunId,
      at: c.at,
    });
  }
  return items.sort(newestFirst);
}

/** The sections in their fixed order, empty ones dropped. */
export function attentionSections(input: AttentionInput): AttentionSection[] {
  const since = input.now - ATTENTION_WINDOW_MS;
  const runs = input.runs.filter((r) => Date.parse(at(r)) >= since);
  const handPaused = new Set(input.schedules.filter((s) => !s.enabled && !s.pausedReason).map((s) => s.agentId));
  const login = loginItems(runs);
  const { failed, review } = runItems(runs, login.folded, handPaused);
  const byKind: { [K in SectionKind]: Array<ItemsByKind[K]> } = {
    login: login.items,
    files: agentFileItems(input.skippedAgents ?? []),
    failed,
    review,
    schedules: scheduleItems(input.schedules, since),
    personas: personaItems(input.personaChanges ?? [], since),
    budgets: budgetItems(input.budgets),
    busy: busyItems(input.schedules, since),
  };
  return SECTION_KINDS.filter((k) => byKind[k].length > 0).map(
    (kind) => ({ kind, title: SECTION_TITLES[kind], items: byKind[kind] }) as AttentionSection,
  );
}

/**
 * Coral when an item that leaves only when fixed is present (login/quota, a skipped agent file, a
 * spent hard-stop budget), amber otherwise; null at 0.
 */
export function attentionBadge(sections: AttentionSection[]): AttentionBadge | null {
  const items = sections.flatMap((s) => s.items as AttentionItem[]);
  if (items.length === 0) return null;
  const coral = items.some(
    (i) => i.kind === "login" || i.kind === "files" || (i.kind === "budgets" && i.tone === "bad"),
  );
  return { count: items.length, tone: coral ? "bad" : "warn" };
}

const CHIP_NOUNS: Record<SectionKind, [string, string]> = {
  login: ["login error", "login errors"],
  files: ["agent file broken", "agent files broken"],
  failed: ["failed run", "failed runs"],
  review: ["needs review", "need review"],
  schedules: ["schedule paused", "schedules paused"],
  personas: ["persona changed", "personas changed"],
  budgets: ["budget warning", "budget warnings"],
  busy: ["skipped busy", "skipped busy"],
};

/**
 * The summary chips under the title: "1 login error", "6 failed runs", ... with the section's tone,
 * counted over the sections given (the unseen ones on the page), then a neutral "n seen" chip.
 */
export function summaryChips(
  sections: AttentionSection[],
  seenCount = 0,
): Array<{ kind: SectionKind | "seen"; label: string; tone: Tone }> {
  const chips: Array<{ kind: SectionKind | "seen"; label: string; tone: Tone }> = sections.map((s) => {
    const n = s.items.length;
    const [one, many] = CHIP_NOUNS[s.kind];
    const tone: Tone =
      s.kind === "login" || s.kind === "files" || s.kind === "failed"
        ? "bad"
        : s.kind === "busy"
          ? "neutral"
          : (s.items as AttentionItem[]).some((i) => i.tone === "bad")
            ? "bad"
            : "warn";
    return { kind: s.kind, label: `${n} ${n === 1 ? one : many}`, tone };
  });
  if (seenCount > 0) chips.push({ kind: "seen", label: `${seenCount} seen`, tone: "neutral" });
  return chips;
}

/** The ack key of an item (`attention_acks.item_key`): kind + subject id + latest event id. */
export function ackKey(item: Pick<AttentionItem, "kind" | "subjectId" | "eventId">): string {
  return `${item.kind}:${item.subjectId}:${item.eventId}`;
}

/** An `attention_acks` row as `applySeen` reads it. */
export interface SeenAck {
  itemKey: string;
  kind: string;
  subjectId: string;
  seenAt: string;
}

export interface AttentionView {
  /** The unseen items, in their sections; a section with none left is dropped. */
  sections: AttentionSection[];
  /** The seen items, in section order, each with its `seenAt`. */
  seen: AttentionItem[];
  /** Every item, seen or not: the "M items" of the title. */
  total: number;
}

/**
 * Splits the items by the acks: an item with an ack for its current key goes to the Seen group;
 * an unseen one with an ack for an older event of the same kind + subject gets `newSinceSeen`
 * (the latest such `seen_at`). Items that cannot be marked seen ignore acks altogether.
 */
export function applySeen(sections: AttentionSection[], acks: SeenAck[]): AttentionView {
  const byKey = new Map(acks.map((a) => [a.itemKey, a.seenAt]));
  const bySubject = new Map<string, string>();
  for (const a of acks) {
    const k = `${a.kind}:${a.subjectId}`;
    const prev = bySubject.get(k);
    if (!prev || a.seenAt > prev) bySubject.set(k, a.seenAt);
  }
  const seen: AttentionItem[] = [];
  const out: AttentionSection[] = [];
  let total = 0;
  for (const s of sections) {
    const unseen: AttentionItem[] = [];
    for (const item of s.items as AttentionItem[]) {
      total++;
      if (!item.dismissable) {
        unseen.push(item);
        continue;
      }
      const seenAt = byKey.get(ackKey(item));
      if (seenAt) {
        seen.push({ ...item, seenAt });
        continue;
      }
      const before = bySubject.get(`${item.kind}:${item.subjectId}`);
      unseen.push(before ? { ...item, newSinceSeen: before } : item);
    }
    if (unseen.length) out.push({ ...s, items: unseen } as AttentionSection);
  }
  return { sections: out, seen, total };
}

/** An ack the "mark seen" action may insert. */
export interface AckInput {
  itemKey: string;
  kind: string;
  subjectId: string;
  eventId: string;
}

/**
 * What the "mark seen" action inserts for the keys it was sent, checked against the current items:
 * an unknown key (the item changed or left meanwhile) or an item that cannot be marked seen
 * (login and quota, a spent hard-stop budget) is refused, never stored.
 */
export function acksFor(sections: AttentionSection[], keys: string[]): { acks: AckInput[]; refused: string[] } {
  const items = new Map(sections.flatMap((s) => (s.items as AttentionItem[]).map((i) => [ackKey(i), i] as const)));
  const acks: AckInput[] = [];
  const refused: string[] = [];
  for (const key of new Set(keys)) {
    const item = items.get(key);
    if (!item || !item.dismissable) refused.push(key);
    else acks.push({ itemKey: key, kind: item.kind, subjectId: item.subjectId, eventId: item.eventId });
  }
  return { acks, refused };
}

/** The keys a bulk button marks: the dismissable items it shows (they are all unseen). */
export function dismissableKeys(items: AttentionItem[]): string[] {
  return items.filter((i) => i.dismissable).map(ackKey);
}
