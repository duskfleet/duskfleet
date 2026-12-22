import { costLabels, runLabel, runSilence, wrapUpPhase } from "@duskfleet/core";
import Link from "next/link";
import { runCostStatus } from "@/lib/cost-cell";
import type { RunWithProject } from "@/lib/data";
import { deniedLabel } from "@/lib/denied";
import { effortView } from "@/lib/effort";
import {
  billingNote,
  elapsedSince,
  fmtClock,
  fmtDuration,
  fmtInt,
  fmtRelative,
  fmtTime,
  shortModel,
} from "@/lib/format";
import { DEFAULT_HARNESS_NAME } from "@/lib/harness";
import { type MarkLookup, markFor } from "@/lib/marks";
import { AgentNamed } from "./AgentMark";
import { CostCell } from "./CostCell";
import { EffortTag } from "./EffortTag";
import { LinkMark } from "./LinkMark";
import { RunRow } from "./RunRow";
import { RunsOn } from "./RunsOn";
import { StatusBadge } from "./StatusBadge";

/**
 * The one column grid of every run table (DS-25): with `table-layout: fixed` every column
 * starts at the same x in Running and Recent whatever the content. Widths live in
 * globals.css on these classes; a column hidden at a breakpoint hides its `<col>` too.
 */
function RunColumns() {
  return (
    <colgroup>
      <col className="c-status col-status" />
      <col className="c-run" />
      <col className="c-model col-model" />
      <col className="c-duration col-duration" />
      <col className="c-turns col-turns" />
      <col className="c-cost" />
      <col className="c-when col-started" />
    </colgroup>
  );
}

/**
 * One row per run, the whole row a link. The label (core's `runLabel`: the run's
 * title, else the first line of the prompt) is the identity of a run; agent, project and model are secondary.
 * Counters that only matter when debugging (turns, tool calls, tokens) live on
 * the detail page. Columns marked col-* collapse on narrow screens.
 *
 * `ended`: finished runs, so Duration / Ended (wall clock) instead of the live
 * Elapsed / Started (relative).
 */
export function RunTable({
  runs,
  emptyText,
  ended = false,
  marks,
}: {
  runs: RunWithProject[];
  emptyText: string;
  ended?: boolean;
  /** The agent marks (DS-37): a 20 px mark before the agent id of the `where` line. */
  marks?: MarkLookup;
}) {
  if (runs.length === 0) return <div className="empty">{emptyText}</div>;
  // The column says what the listed costs are: billed, API value, or both.
  const cost = { apiUsd: 0, subscriptionUsd: 0 };
  for (const r of runs) {
    if (r.billingType === "api") cost.apiUsd += r.costUsd ?? 0;
    else cost.subscriptionUsd += r.costUsd ?? 0;
  }
  const costColumn = costLabels(cost).column;
  return (
    // the fixed grid has a minimum width (Run keeps 200 px): below it the table scrolls here, not the page
    <div className="runs-scroll">
      <table className="runs">
        <RunColumns />
        <thead>
          <tr>
            <th scope="col" className="col-status">
              Status
            </th>
            <th scope="col">Run</th>
            <th scope="col" className="col-model">
              Runs on
            </th>
            <th scope="col" className="num col-duration">
              {ended ? "Duration" : "Elapsed"}
            </th>
            <th scope="col" className="num col-turns">
              Turns
            </th>
            <th scope="col" className="num">
              {costColumn}
            </th>
            <th scope="col" className="when col-started">
              {ended ? "Ended" : "Started"}
            </th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => {
            const running = r.status === "running";
            const duration = running ? elapsedSince(r.startedAt) : r.durationMs;
            const started = r.startedAt ?? r.createdAt;
            const finished = r.endedAt ?? started;
            const href = `/runs/${r.id}`;
            const issues = `${href}#issues`;
            // The flags are the stored review reasons; the rule itself lives in core.
            const reasons = r.reviewReasons;
            const budget = reasons.includes("budget_exhausted");
            const orphaned = reasons.includes("orphaned");
            const wrapUp = budget ? wrapUpPhase(r) : null;
            const silence = runSilence(r);
            const costStatus = runCostStatus(r);
            return (
              <RunRow key={r.id} href={href}>
                <td className="status col-status">
                  <StatusBadge run={r} />
                </td>
                <td className="what">
                  {/* narrow screens hide the Status column and show the badge here, above the title */}
                  <div className="status-inline">
                    <StatusBadge run={r} />
                  </div>
                  <div className="prompt" title={r.prompt}>
                    <Link href={href}>{runLabel(r)}</Link>
                  </div>
                  <div className="where">
                    {marks ? (
                      <AgentNamed mark={markFor(marks, r.agentId, r.projectId)} size={20}>
                        <Link href={`/?agent=${encodeURIComponent(r.agentId)}`}>{r.agentId}</Link>
                      </AgentNamed>
                    ) : (
                      <Link href={`/?agent=${encodeURIComponent(r.agentId)}`}>{r.agentId}</Link>
                    )}
                    <span className="sep">·</span>
                    <span title={r.projectPath}>{r.projectLabel}</span>
                    {silence && (
                      <span className="flags">
                        <span
                          className={`flag ${silence.level === "critical" ? "bad" : "warn"}`}
                          title={`No stream-json output since ${fmtTime(r.lastEventAt ?? started)}. Informational: the run is not killed.`}
                        >
                          no output for {Math.floor(silence.silentMs / 60_000)} min
                        </span>
                      </span>
                    )}
                    {r.scheduleId && (
                      <span className="flags">
                        <Link
                          href={`/schedules#${r.scheduleId}`}
                          className="flag quiet badge-link"
                          title={r.scheduleId}
                        >
                          scheduled
                        </Link>
                      </span>
                    )}
                    {(r.permissionDenials ?? 0) > 0 && (
                      <span className="flags">
                        <Link
                          href={issues}
                          className="flag warn badge-link"
                          title={
                            (r.deniedTools ?? []).map((d) => deniedLabel(d, "line")).join("\n") ||
                            "A tool call was denied"
                          }
                        >
                          {r.permissionDenials} {r.permissionDenials === 1 ? "denial" : "denials"}
                        </Link>
                      </span>
                    )}
                    {(r.mcp?.allowListedMissing ?? []).length > 0 && (
                      <span className="flags">
                        <Link
                          href={issues}
                          className="flag warn badge-link"
                          title={`Allow-listed but never mounted: ${r.mcp.allowListedMissing.join(", ")}`}
                        >
                          mcp mismatch
                        </Link>
                      </span>
                    )}
                    {r.contextExhausted && (
                      <span className="flags">
                        <Link href={issues} className="flag bad badge-link">
                          context exhausted
                        </Link>
                      </span>
                    )}
                    {budget && (
                      <span className="flags">
                        <Link
                          href={issues}
                          className="flag bad badge-link"
                          title={
                            wrapUp
                              ? "The main pass ran out of budget; a wrap-up pass recorded where it stopped"
                              : "The run ran out of budget mid-action and left no wrap-up trace"
                          }
                        >
                          budget exhausted{wrapUp ? " · wrapped up" : ""}
                        </Link>
                      </span>
                    )}
                    {r.kind === "gate" && (
                      <span className="flags">
                        <span
                          className="flag warn"
                          title="A schedule's gate agent: it only decides whether the tick has work. Its cost counts as gate spend."
                        >
                          gate
                        </span>
                      </span>
                    )}
                    {r.resumedFromRunId && (
                      <span className="flags">
                        <Link
                          href={`/runs/${r.resumedFromRunId}`}
                          className="flag warn badge-link"
                          title={`Retry: this run resumed the session of run ${r.resumedFromRunId} (on_failure: resume_once)`}
                        >
                          resumes
                          <LinkMark />
                        </Link>
                      </span>
                    )}
                    {r.resumedByRunId && (
                      <span className="flags">
                        <Link
                          href={`/runs/${r.resumedByRunId}`}
                          className="flag warn badge-link"
                          title={`This run's session was resumed by run ${r.resumedByRunId} (on_failure: resume_once)`}
                        >
                          retried
                          <LinkMark />
                        </Link>
                      </span>
                    )}
                    {orphaned && (
                      <span className="flags">
                        <Link href={issues} className="flag bad badge-link" title={r.error ?? undefined}>
                          orphaned
                        </Link>
                      </span>
                    )}
                    {r.error && r.status !== "completed" && !budget && !orphaned && (
                      <span className="flags">
                        <Link href={issues} className="flag bad badge-link" title={r.error}>
                          error
                        </Link>
                      </span>
                    )}
                  </div>
                </td>
                <td className="col-model">
                  {/* the harness and account the run was recorded with (runs.harness, runs.account), then
                      the model and the effort it used (runs.effort), never split; no level = no tag */}
                  <RunsOn
                    info={{ name: r.harness || DEFAULT_HARNESS_NAME, missing: null }}
                    model={shortModel(r.modelUsed ?? r.modelRequested)}
                    effort={r.effort}
                    account={r.account ? { name: r.account, missing: null } : null}
                  >
                    <span className="model-effort">
                      <span className="pill model" title={r.modelUsed ?? r.modelRequested ?? "CLI default"}>
                        {shortModel(r.modelUsed ?? r.modelRequested)}
                      </span>
                      <EffortTag view={effortView("run", r.effort, r.agentEffort)} />
                    </span>
                  </RunsOn>
                </td>
                <td className="num col-duration">{fmtDuration(duration)}</td>
                <td className="num col-turns">{fmtInt(r.numTurns)}</td>
                <td className="num" title={billingNote(r.billingType) ?? undefined}>
                  {/* DS-35 Cost/Cell from runs.cost_status: a run that reported no cost is a dash, never $0 */}
                  {costStatus ? <CostCell usd={r.costUsd} status={costStatus} billingType={r.billingType} /> : "–"}
                </td>
                {ended ? (
                  <td className="when col-started" title={fmtTime(finished)}>
                    {/* the agent page lists live runs among the ended ones */}
                    {running ? "now" : fmtClock(finished)}
                  </td>
                ) : (
                  <td className="when col-started" title={fmtTime(started)}>
                    {fmtRelative(started)}
                  </td>
                )}
              </RunRow>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
