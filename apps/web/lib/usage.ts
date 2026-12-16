import { fmtCost } from "./format";

/** Window of the Runs page's Usage tile (DS-39, issue #635): rolling, in days. */
export const USAGE_DAYS = 30;

/** The counts behind the Usage tile, for the last USAGE_DAYS days under the Project / Agent filter. */
export interface UsageWindow {
  /** Runs started in the window, any status, running included. */
  runs: number;
  /** Runs started in the USAGE_DAYS days before the window. */
  previousRuns: number;
  /** Sum of cost_usd of the runs whose cost_status is `estimated` (subscription: API value). */
  estimatedUsd: number;
  estimatedRuns: number;
  /** Sum of cost_usd of the runs whose cost_status is `reported` (API key: spent). */
  reportedUsd: number;
  reportedRuns: number;
  /** Runs with cost_status `unpriced` (any harness, a Claude Code run without a result line included). */
  unpricedRuns: number;
  /** Harnesses with runs in the window (`claude` for rows written before the column). */
  harnesses: string[];
}

export interface UsageMoney {
  /** Amount + what it is, in order: one pair, two for mixed billing. */
  parts: Array<{ amount: string; basis: string }>;
  /** The words shown instead when there is no amount (never `$0.00`). */
  none: string | null;
}

export interface UsageView {
  count: string;
  period: string;
  /** `(+18%)`, `(−4%)`, `(0%)`; null without a comparison. */
  comparison: string | null;
  /** Tooltip and accessible name of the comparison: "+18% runs vs previous 30 days". */
  comparisonLabel: string | null;
  money: UsageMoney;
  /** Plan note and not-priced count; null when there is nothing to say. */
  note: string | null;
}

// Thousands separators as fmtCost writes them ("12,480 runs" next to "$12,480.55").
const fmtInt = (n: number) => n.toLocaleString("en-US");
const runs = (n: number) => `${fmtInt(n)} ${n === 1 ? "run" : "runs"}`;

/** Whole percent change, U+2212 for a decrease; null when there is nothing to compare. */
export function usageChange(current: number, previous: number): string | null {
  if (current === 0 || previous === 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return "0%";
  return `${pct > 0 ? "+" : "−"}${fmtInt(Math.abs(pct))}%`;
}

/** The text of every line of the Usage tile (table "Text of every case" of issue #635). */
export function usageView(u: UsageWindow, filtered: boolean): UsageView {
  const change = usageChange(u.runs, u.previousRuns);
  const view: UsageView = {
    count: runs(u.runs),
    period: `last ${USAGE_DAYS} days`,
    comparison: change ? `(${change})` : null,
    comparisonLabel: change ? `${change} runs vs previous ${USAGE_DAYS} days` : null,
    money: { parts: [], none: null },
    note: null,
  };
  if (u.runs === 0) {
    view.money.none = "nothing to price yet";
    return view;
  }
  const estimated = u.estimatedRuns > 0;
  const reported = u.reportedRuns > 0;
  const unpriced = u.unpricedRuns > 0 ? `${runs(u.unpricedRuns)} not priced` : null;
  const claudeOnly = u.harnesses.length > 0 && u.harnesses.every((h) => h === "claude");
  let note: string | null;
  if (estimated && reported) {
    view.money.parts = [
      { amount: fmtCost(u.reportedUsd), basis: "billed" },
      { amount: fmtCost(u.estimatedUsd), basis: "API value" },
    ];
    note = unpriced ? `in your plan · ${unpriced}` : "API value in your plan";
  } else if (estimated) {
    view.money.parts = [{ amount: fmtCost(u.estimatedUsd), basis: "API value" }];
    const plan = claudeOnly ? "included in your Claude plan" : "in your plan";
    note = unpriced ? `${plan} · ${unpriced}` : plan;
  } else if (reported) {
    view.money.parts = [{ amount: fmtCost(u.reportedUsd), basis: "spent" }];
    note = unpriced ? `on your API key · ${unpriced}` : "billed to your API key";
  } else {
    view.money.none = "no dollar cost reported";
    note = unpriced ? (u.unpricedRuns === u.runs ? `all ${unpriced}` : unpriced) : null;
  }
  // "Filter on" leads line 3, alone when there is nothing else to say; "included" goes, as in
  // the frame ("in this filter · in your Claude plan").
  if (filtered) view.note = note ? `in this filter · ${note.replace(/^included /, "")}` : "in this filter";
  else view.note = note;
  return view;
}
