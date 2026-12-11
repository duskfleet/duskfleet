import type { AgentDefinition } from "../config/types.js";

/**
 * A run refused by an agent's daily cap (`max_daily_runs`, `max_daily_cost_usd`). Not a
 * BusyError: busy clears when a run ends, a cap only at the next UTC midnight. The scheduler
 * checks the class, never the text, to record a tick as `skipped_daily_cap`.
 */
export class DailyCapError extends Error {
  override readonly name = "DailyCapError";
}

/** 00:00 UTC of the day `now` falls in, as the ISO string runs.created_at is compared with. */
export function utcDayStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

/** What an agent used since 00:00 UTC, as the daily caps read it. */
export interface DailyUsage {
  /** Runs started today, every kind and outcome. */
  runs: number;
  /** Recorded cost (reported or estimated) of today's runs. */
  costUsd: number;
  /**
   * Today's runs whose cost is unknown (ended without one, or still going): each counts as the cap
   * it started with, the stand-in the monthly budgets use (`unknownCostRunsSince`). Fail closed.
   */
  unknownRuns?: number;
  /** What those runs count for, added to costUsd. */
  standInUsd?: number;
}

const roundUsd = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * Why one more run of `agent` is over its daily caps, given what it used since 00:00 UTC, or
 * null. The run cap counts every run started today; the cost cap is reached once today's
 * recorded cost plus the stand-ins of its runs of unknown cost is at or above it.
 */
export function dailyCapReason(agent: AgentDefinition, used: DailyUsage): string | null {
  if (agent.maxDailyRuns !== undefined && used.runs >= agent.maxDailyRuns) {
    return (
      `daily cap: agent ${agent.id} already started ${used.runs} runs today (UTC); ` +
      `max_daily_runs is ${agent.maxDailyRuns}. It resets at 00:00 UTC, or raise it.`
    );
  }
  const standInUsd = used.standInUsd ?? 0;
  const countedUsd = used.costUsd + standInUsd;
  if (agent.maxDailyCostUsd !== undefined && countedUsd >= agent.maxDailyCostUsd) {
    const counted =
      used.unknownRuns && standInUsd > 0
        ? `counts $${roundUsd(countedUsd)} today (UTC): $${roundUsd(used.costUsd)} recorded plus ` +
          `$${roundUsd(standInUsd)} standing in for ${used.unknownRuns} run(s) of unknown cost, each at the cap it started with`
        : `spent $${roundUsd(used.costUsd)} today (UTC)`;
    return (
      `daily cap: agent ${agent.id} already ${counted}; ` +
      `max_daily_cost_usd is ${agent.maxDailyCostUsd}. It resets at 00:00 UTC, or raise it.`
    );
  }
  return null;
}
