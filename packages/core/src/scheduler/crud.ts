/**
 * Schedule create / update shared by every writer: the Scheduler (MCP tools,
 * CLI) and the dashboard's server actions. Validation and next_run_at live
 * here so a schedule edited from the dashboard obeys exactly the same rules
 * as one edited over MCP.
 */
import { hostname } from "node:os";
import { skippedAgentError } from "../config/loader.js";
import {
  type AgentDefinition,
  type DuskFleetConfig,
  ON_FAILURE_POLICIES,
  type OnFailurePolicy,
} from "../config/types.js";
import { effortRefusal, harnessBudgetRefusal } from "../execution/harness.js";
import { isResumable, type LastRunSummary, lastRunSummary, normalizeRunTitle, type Run } from "../observability/run.js";
import type { ScheduleRepository } from "../storage/schedules.js";
import { assertCronFires, assertTimeZone, CronError, nextFire, parseCron } from "./cron.js";
import { validateGate } from "./gate.js";
import { parseNoopPattern } from "./idle.js";
import {
  CATCH_UP_CAP,
  CATCH_UP_POLICIES,
  CONCURRENCY_POLICIES,
  DEFAULT_CATCH_UP_POLICY,
  DEFAULT_CONCURRENCY_POLICY,
  DEFAULT_TRIGGER_KIND,
  IMPLEMENTED_CATCH_UP_POLICIES,
  type Schedule,
  type ScheduleInput,
  type SchedulePatch,
  TRIGGER_KINDS,
} from "./types.js";

export const DEFAULT_TIME_ZONE = "Europe/London";

export function nextRunAtFor(cron: string, timeZone: string, now: Date = new Date()): string | null {
  const next = nextFire(parseCron(cron), now, timeZone);
  return next ? next.toISOString() : null;
}

/**
 * Validate a schedule's fields. With `repo`, also the one-schedule-per-agent rule, checked last so
 * every field error comes first: the agent must not have another schedule than `selfId` (the
 * schedule being updated). A repo check, not a unique index: an index would refuse to open a
 * database that already holds duplicates.
 */
export function validateScheduleInput(
  config: DuskFleetConfig,
  input: ScheduleInput,
  repo?: Pick<ScheduleRepository, "findByAgent">,
  selfId?: string,
): void {
  if (!input.name?.trim()) throw new Error("name is required");
  if (!input.prompt?.trim()) throw new Error("prompt is required");
  try {
    assertCronFires(parseCron(input.cron));
    assertTimeZone(input.timeZone ?? DEFAULT_TIME_ZONE);
  } catch (err) {
    if (err instanceof CronError) throw new Error(err.message);
    throw err;
  }
  const agent = config.agents.get(input.agentId);
  if (!agent) {
    throw new Error(
      skippedAgentError(config, input.agentId) ??
        `unknown agent "${input.agentId}". Known: ${[...config.agents.keys()].join(", ")}`,
    );
  }
  if (input.projectId && !config.projects.has(input.projectId)) {
    throw new Error(`unknown project "${input.projectId}". Known: ${[...config.projects.keys()].join(", ")}`);
  }
  if (!input.projectId && !agent.project) {
    throw new Error(`agent "${input.agentId}" is not bound to a project; pass project_id`);
  }
  if (input.projectId && agent.project && agent.project !== input.projectId) {
    throw new Error(
      `agent "${input.agentId}" belongs to project "${agent.project}", cannot schedule it on "${input.projectId}"`,
    );
  }
  // A blank model is dropped at run time (#604): stored, it would look pinned to a model it never
  // uses and willResume would never match the run (#660). Refused, naming the field.
  if (input.model != null && !input.model.trim()) throw new Error("model is blank; omit it to use the agent's model");
  const effortError = effortRefusal(input.effort, "effort", agent);
  if (effortError) throw new Error(effortError);
  if (input.onFailure != null && !(ON_FAILURE_POLICIES as readonly string[]).includes(input.onFailure)) {
    throw new Error(`on_failure must be one of ${ON_FAILURE_POLICIES.join(", ")}`);
  }
  if (input.resumeBudgetUsd != null && !(Number.isFinite(input.resumeBudgetUsd) && input.resumeBudgetUsd > 0)) {
    throw new Error("resume_budget_usd must be a positive number");
  }
  const budgetError = harnessBudgetRefusal(input.resumeBudgetUsd, "resume_budget_usd", agent);
  if (budgetError) throw new Error(budgetError);
  if (input.continueSession != null && typeof input.continueSession !== "boolean") {
    throw new Error("continue must be true or false");
  }
  if (input.title != null && typeof input.title !== "string") throw new Error("title must be a string");
  normalizeRunTitle(input.title);
  if (input.noopPattern != null) parseNoopPattern(input.noopPattern);
  if (input.gate != null) validateGate(config, input.gate, scheduleProjectId(input, agent));
  validatePolicies(input);
  if (repo) assertOneSchedulePerAgent(repo, input.agentId, selfId);
}

/** Refuse a schedule for an agent that already has another one (`selfId`: the schedule being updated). */
export function assertOneSchedulePerAgent(
  repo: Pick<ScheduleRepository, "findByAgent">,
  agentId: string,
  selfId?: string,
): void {
  const other = repo.findByAgent(agentId).find((s) => s.id !== selfId);
  if (other) {
    throw new Error(
      `agent "${agentId}" already has the schedule "${other.name}" (${other.id}); one schedule per agent, edit it or delete it first`,
    );
  }
}

/** trigger_kind, concurrency_policy and catch_up_policy: known values, and only the ones the scheduler implements. */
function validatePolicies(input: Pick<ScheduleInput, "concurrencyPolicy" | "catchUpPolicy" | "triggerKind">): void {
  const trigger = input.triggerKind ?? DEFAULT_TRIGGER_KIND;
  if (!(TRIGGER_KINDS as readonly string[]).includes(trigger)) {
    throw new Error(`trigger_kind must be one of ${TRIGGER_KINDS.join(", ")}`);
  }
  const concurrency = input.concurrencyPolicy ?? DEFAULT_CONCURRENCY_POLICY;
  if (!(CONCURRENCY_POLICIES as readonly string[]).includes(concurrency)) {
    throw new Error(`concurrency_policy must be one of ${CONCURRENCY_POLICIES.join(", ")}`);
  }
  const catchUp = input.catchUpPolicy ?? DEFAULT_CATCH_UP_POLICY;
  if (!(CATCH_UP_POLICIES as readonly string[]).includes(catchUp)) {
    throw new Error(`catch_up_policy must be one of ${CATCH_UP_POLICIES.join(", ")}`);
  }
  if (!IMPLEMENTED_CATCH_UP_POLICIES.includes(catchUp)) {
    throw new Error(
      `catch_up_policy ${catchUp} is not implemented yet (planned: replay up to ${CATCH_UP_CAP} missed ticks, never for sub-hourly schedules); use ${IMPLEMENTED_CATCH_UP_POLICIES.join(", ")}`,
    );
  }
}

export const COMMAND_GATES_OFF =
  "command gates are disabled: a gate.command runs `/bin/sh -c` with the scheduler's full environment, " +
  "outside every Claude Code allow-list. Set scheduler.allow_command_gates: true in config/duskfleet.yaml " +
  "to allow them, or use an agent gate";

/**
 * Refuse a command gate unless `scheduler.allow_command_gates` is on. Checked on create and on an
 * update that sets the gate, so pausing or editing an older row that already has one still works
 * (its tick records `error` instead of running the command, see evaluateGate).
 */
export function assertCommandGateAllowed(
  config: DuskFleetConfig,
  gate: ScheduleInput["gate"],
  configReloadError: string | null = null,
): void {
  if (gate?.command === undefined) return;
  const refusal = commandGateRefusal(config, configReloadError);
  if (refusal !== null) throw new Error(refusal);
}

/**
 * Why command gates are not allowed right now, or null when they are. Fails closed: when the last
 * config reload failed (`configReloadError`, see RunManager.configReloadError) the config in memory
 * may hold a stale `allow_command_gates: true`, so it is not trusted.
 */
export function commandGateRefusal(config: DuskFleetConfig, configReloadError: string | null = null): string | null {
  if (configReloadError !== null) {
    return (
      "command gates are refused while config/ fails to load (the last good scheduler.allow_command_gates " +
      `may be stale): ${configReloadError}`
    );
  }
  return config.scheduler.allowCommandGates ? null : COMMAND_GATES_OFF;
}

/**
 * The project a schedule runs on: its own project_id when set, else the project its agent is
 * bound to, else null (an unbound agent without a schedule project, or a deleted agent).
 * The scheduler, the MCP / CLI listings and the dashboard grouping all use this one rule.
 */
export function scheduleProjectId(
  schedule: { projectId?: string | null },
  agent: Pick<AgentDefinition, "project"> | undefined,
): string | null {
  return schedule.projectId ?? agent?.project ?? null;
}

/** The policy a schedule applies after a failed run: its own, else its agent's, else none. */
export function effectiveOnFailure(
  schedule: Pick<Schedule, "onFailure">,
  agent: Pick<AgentDefinition, "onFailure"> | undefined,
): OnFailurePolicy {
  return schedule.onFailure ?? agent?.onFailure ?? "none";
}

/**
 * Whether the schedule's next fire resumes `lastRun` (the run it last started) instead of
 * starting fresh: policy `resume_once`, the run ended budget_exhausted or timed_out, it is
 * not itself a resume, and nothing resumed it yet. One retry; a second failure is final.
 * The run must also still match the schedule: an edit of its agent, project, prompt, model or
 * effort after the failure means the next fire starts fresh with the new values. Effort is
 * compared as it would be passed now (the schedule's, else the agent's) with the run's `effort`.
 */
export function willResume(
  schedule: Pick<Schedule, "onFailure" | "agentId" | "projectId" | "prompt" | "model"> &
    Partial<Pick<Schedule, "effort">>,
  agent: (Pick<AgentDefinition, "onFailure" | "project"> & Partial<Pick<AgentDefinition, "effort">>) | undefined,
  lastRun:
    | (Pick<
        Run,
        | "status"
        | "terminationReason"
        | "claudeSessionId"
        | "resumedFromRunId"
        | "agentId"
        | "projectId"
        | "prompt"
        | "modelRequested"
      > &
        Partial<Pick<Run, "effort">>)
    | null,
  alreadyResumed: boolean,
): boolean {
  if (!lastRun || effectiveOnFailure(schedule, agent) !== "resume_once") return false;
  if (!isResumable(lastRun) || lastRun.resumedFromRunId !== null || alreadyResumed) return false;
  return (
    lastRun.agentId === schedule.agentId &&
    lastRun.projectId === scheduleProjectId(schedule, agent) &&
    lastRun.prompt === schedule.prompt.trim() &&
    // Compared as startRun records it (#604): trimmed, blank = no model. Older rows may hold a blank one (#660).
    lastRun.modelRequested === (schedule.model?.trim() || null) &&
    (lastRun.effort ?? null) === (schedule.effort ?? agent?.effort ?? null)
  );
}

/** What a schedule list shows about its last run and its on_failure policy (MCP, CLI and dashboard). */
export interface ScheduleRunState {
  /** How the run the schedule last started ended (null before the first firing). */
  lastRun: LastRunSummary | null;
  /** The policy that applies on the next fire: the schedule's own on_failure, else the agent's. */
  effectiveOnFailure: OnFailurePolicy;
  /** Where effectiveOnFailure comes from. */
  onFailureSource: "schedule" | "agent" | "default";
  /** Set when the next fire resumes this run instead of starting fresh. */
  willResumeRunId: string | null;
  /**
   * The project the schedule runs on (scheduleProjectId): its stored projectId, else its
   * agent's project. projectId keeps the stored value, null for a bound agent.
   */
  effectiveProjectId: string | null;
}

/**
 * The one composition of a schedule's run state, shared by the Scheduler (MCP, CLI) and the
 * dashboard: loads the last run once and asks whether anything resumed it.
 */
export function scheduleRunState(
  schedule: Schedule,
  agent: AgentDefinition | undefined,
  runs: { get(id: string): Run | null; resumedBy(id: string): Run | null },
): ScheduleRunState & { last: Run | null } {
  const last = schedule.lastRunId ? runs.get(schedule.lastRunId) : null;
  const resume = last !== null && willResume(schedule, agent, last, runs.resumedBy(last.id) !== null);
  return {
    last,
    lastRun: lastRunSummary(last),
    effectiveOnFailure: effectiveOnFailure(schedule, agent),
    onFailureSource: schedule.onFailure ? "schedule" : agent?.onFailure ? "agent" : "default",
    willResumeRunId: resume ? last.id : null,
    effectiveProjectId: scheduleProjectId(schedule, agent),
  };
}

export function createSchedule(
  repo: ScheduleRepository,
  config: DuskFleetConfig,
  input: ScheduleInput,
  now: Date = new Date(),
  configReloadError: string | null = null,
): Schedule {
  if (input.name && repo.findByName(input.name)) throw new Error(`a schedule named "${input.name}" already exists`);
  validateScheduleInput(config, input, repo);
  assertCommandGateAllowed(config, input.gate, configReloadError);
  const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const nextRunAt = input.enabled === false ? null : nextRunAtFor(input.cron, timeZone, now);
  return repo.insert({ ...input, timeZone, nextRunAt });
}

/** A patch whose only set field is `enabled: false` (undefined keys count as omitted). */
function isPauseOnly(patch: SchedulePatch): boolean {
  const keys = Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([key]) => key);
  return keys.length === 1 && keys[0] === "enabled" && patch.enabled === false;
}

/**
 * Merge a patch into an existing schedule. Resuming (`enabled: true`) recomputes next_run_at from
 * `now` and clears an auto-pause reason (auto_paused_at stays: older runs do not count again).
 */
export function updateSchedule(
  repo: ScheduleRepository,
  config: DuskFleetConfig,
  id: string,
  patch: SchedulePatch,
  now: Date = new Date(),
  configReloadError: string | null = null,
): Schedule {
  const existing = repo.get(id);
  if (!existing) throw new Error(`schedule not found: ${id}`);
  const merged: ScheduleInput = {
    name: patch.name ?? existing.name,
    agentId: patch.agentId ?? existing.agentId,
    projectId: patch.projectId === undefined ? existing.projectId : patch.projectId,
    prompt: patch.prompt ?? existing.prompt,
    model: patch.model === undefined ? existing.model : patch.model,
    effort: patch.effort === undefined ? existing.effort : patch.effort,
    cron: patch.cron ?? existing.cron,
    timeZone: patch.timeZone ?? existing.timeZone,
    enabled: patch.enabled ?? existing.enabled,
    onFailure: patch.onFailure === undefined ? existing.onFailure : patch.onFailure,
    resumeBudgetUsd: patch.resumeBudgetUsd === undefined ? existing.resumeBudgetUsd : patch.resumeBudgetUsd,
    continueSession: patch.continueSession ?? existing.continueSession,
    // null or "" clears it; normalized here because the repository writes the patch as given.
    title: patch.title === undefined ? existing.title : patch.title,
    noopPattern: patch.noopPattern === undefined ? existing.noopPattern : patch.noopPattern,
    gate: patch.gate === undefined ? existing.gate : patch.gate,
    concurrencyPolicy: patch.concurrencyPolicy ?? existing.concurrencyPolicy,
    catchUpPolicy: patch.catchUpPolicy ?? existing.catchUpPolicy,
    triggerKind: patch.triggerKind ?? existing.triggerKind,
  };
  // Pausing always works: a patch that only sets enabled: false changes no field the validation
  // checks, and the stored row may name an agent that was deleted, no longer loads or was bound to
  // another project since (#515). Refusing it would leave the schedule firing `error` every tick.
  // Resuming and every other edit are validated in full.
  if (!isPauseOnly(patch)) {
    // One schedule per agent is checked only when the agent changes: pausing or editing one of the
    // duplicates an older database already holds must keep working until the owner deletes one.
    validateScheduleInput(config, merged, merged.agentId !== existing.agentId ? repo : undefined, id);
  }
  assertCommandGateAllowed(config, patch.gate, configReloadError);
  if (merged.name !== existing.name && repo.findByName(merged.name))
    throw new Error(`a schedule named "${merged.name}" already exists`);
  const nextRunAt = merged.enabled ? nextRunAtFor(merged.cron, merged.timeZone!, now) : null;
  return repo.update(id, {
    ...merged,
    title: normalizeRunTitle(merged.title),
    nextRunAt,
    ...(merged.enabled ? { pausedReason: null } : {}),
  });
}

/**
 * The reason to auto-pause a schedule before its next scheduled fire, or null to fire: its last
 * `limit` ended runs (created after its previous auto-pause) all completed with 0 tool calls or
 * ended needs review. Fewer ended runs than `limit`, or `limit` 0, never pauses. A cancelled or
 * clean run breaks the streak. A usage-limit failure with a known reset time (`provider_quota`
 * with `retryNotBefore`, the ones `skipped_quota` covers) is not the agent's fault:
 * `recentEndedRuns` leaves it out, so it neither breaks nor extends the streak.
 */
export function autoPauseReason(
  repo: Pick<ScheduleRepository, "recentEndedRuns">,
  schedule: Pick<Schedule, "id" | "autoPausedAt">,
  limit: number,
): string | null {
  if (!(limit > 0)) return null;
  const runs = repo.recentEndedRuns(schedule.id, schedule.autoPausedAt, limit);
  if (runs.length < limit || !runs.every((r) => r.empty || r.needsReview)) return null;
  // An empty run is needs-review too (reason empty_run): count it as empty, not as review.
  const empty = runs.filter((r) => r.empty).length;
  const review = runs.filter((r) => r.needsReview && !r.empty).length;
  const parts = [
    ...(empty > 0 ? [`${empty} completed with 0 tool calls`] : []),
    ...(review > 0 ? [`${review} needed review`] : []),
  ];
  return `auto-paused: the last ${limit} runs did no useful work (${parts.join(", ")}); last run ${runs[0]!.id}`;
}

/**
 * The scheduler lease is held by `<role>@<host>:<pid>`. `role` says which kind
 * of process ticks: `serve` (the installed service or a manual `duskfleet serve`),
 * `mcp` (the server an MCP host keeps alive) or `cli`. Older rows are plain
 * `host:pid` and parse with role `unknown`.
 */
export type SchedulerRole = "serve" | "mcp" | "cli" | "unknown";

export function formatHolder(role: SchedulerRole, host: string, pid: number): string {
  return `${role}@${host}:${pid}`;
}

/** This process as `<role>@<host>:<pid>`: the lease holder and the owner of the runs it starts. */
export function processIdentity(role: SchedulerRole = "unknown"): string {
  return formatHolder(role, hostname(), process.pid);
}

export function parseHolder(holder: string): { role: SchedulerRole; host: string; pid: number | null } {
  const at = holder.indexOf("@");
  const role = at > 0 ? holder.slice(0, at) : "unknown";
  const rest = at > 0 ? holder.slice(at + 1) : holder;
  const colon = rest.lastIndexOf(":");
  const host = colon > 0 ? rest.slice(0, colon) : rest;
  const pid = colon > 0 ? Number(rest.slice(colon + 1)) : NaN;
  const known: SchedulerRole[] = ["serve", "mcp", "cli"];
  return {
    role: (known as string[]).includes(role) ? (role as SchedulerRole) : "unknown",
    host,
    pid: Number.isFinite(pid) ? pid : null,
  };
}
