/**
 * The DS-35 `Cost/Cell` (issue #499): how a cost is known, read from `runs.cost_status`. Pure: the
 * component only renders the result.
 *
 * - `reported`: the exact amount (`$1.44`);
 * - `estimated`: `~$0.40` plus "estimated" (a subscription's API value, reported but not charged);
 * - `unpriced`: an em dash plus "no cost reported" (the CLI reports none: Copilot, Codex), never `$0`.
 */
import type { CostStatus } from "@duskfleet/core";

export interface CostCellView {
  status: CostStatus;
  /** The amount as shown: `$1.44`, `~$0.40` or `—`. */
  value: string;
  /** The faint second line: "estimated", "no cost reported", or none. */
  note: string | null;
  /** Accessible wording of the whole cell, for the tooltip. */
  title: string;
}

/**
 * `amount`: the cost as `fmtCost` formats it (`$1.44`); unused when the status is unpriced.
 * `localNote`: `billingNote("local")` when the cost is a local model's (#667), else null. Such a run
 * has no cost because nobody pays, not because its CLI reports none.
 */
export function costCellView(amount: string, status: CostStatus, localNote: string | null = null): CostCellView {
  if (status === "unpriced")
    return {
      status,
      value: "—",
      note: "no cost reported",
      title: localNote ?? "No cost reported: this CLI does not report one",
    };
  if (status === "estimated")
    return {
      status,
      value: `~${amount}`,
      note: "estimated",
      title: `${amount} estimated: the API value of subscription usage, not charged`,
    };
  return { status, value: amount, note: null, title: amount };
}

/**
 * One run's cost status: the stored `cost_status` (set at the terminal transition), else, for a row
 * older than migration 25, the rule the dashboard always read (no cost = unpriced, an API key =
 * reported, else estimated). Null while the run is pending or running: its cost is not settled.
 */
export function runCostStatus(run: {
  status: string;
  costUsd: number | null;
  billingType: string | null | undefined;
  costStatus?: CostStatus | null;
}): CostStatus | null {
  if (run.status === "pending" || run.status === "running") return null;
  if (run.costStatus) return run.costStatus;
  if (run.costUsd === null || run.costUsd === undefined) return "unpriced";
  return run.billingType === "api" ? "reported" : "estimated";
}

/** Runs of a sum by cost status (the SQL of `data.ts` counts them with `COST_STATUS_SQL`). */
export interface CostStatusCounts {
  reportedRuns: number;
  estimatedRuns: number;
  unpricedRuns: number;
}

/**
 * The status of a sum of runs: estimated as soon as one part is (the `~` says the total is not exact),
 * else reported when any run reported a cost, else unpriced when the runs reported none at all. No
 * runs at all is a reported $0: nothing was spent.
 */
export function sumCostStatus(c: CostStatusCounts): CostStatus {
  if (c.estimatedRuns > 0) return "estimated";
  if (c.reportedRuns > 0) return "reported";
  if (c.unpricedRuns > 0) return "unpriced";
  return "reported";
}
