import {
  type DiffFileStatus,
  FAILURE_LABELS,
  failureLabel,
  harnessFailures,
  REVIEW_REASON_LABELS,
  type Run,
  type RunDiff,
  type RunEvent,
  resumeCommand,
  runLabel,
  wrapUpPhase,
} from "@duskfleet/core";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AgentNamed } from "@/components/AgentMark";
import { AutoRefresh } from "@/components/AutoRefresh";
import { CopyButton } from "@/components/CopyButton";
import { EffortTag } from "@/components/EffortTag";
import { Expandable } from "@/components/Expandable";
import { LinkMark } from "@/components/LinkMark";
import { LogFacts } from "@/components/LogFacts";
import { Prose } from "@/components/Prose";
import { RunsOn } from "@/components/RunsOn";
import { StatusBadge } from "@/components/StatusBadge";
import { adjacentRuns, agentMarks, agentSummary, cli, config, getRun, homeDir, projectLabel } from "@/lib/data";
import { deniedLabel, markDenied } from "@/lib/denied";
import { effortView, runEffortCaption } from "@/lib/effort";
import {
  billingNote,
  elapsedSince,
  fmtCompact,
  fmtCost,
  fmtDuration,
  fmtInt,
  fmtOffset,
  fmtRelative,
  fmtTime,
  shortModel,
  tildePath,
  tildeText,
  WRAP_UP_RESERVE_RULE,
} from "@/lib/format";
import { agentChangedSinceRun, DEFAULT_HARNESS_NAME } from "@/lib/harness";
import { markFor } from "@/lib/marks";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = getRun(id);
  return { title: data ? `${runLabel(data.run, 60)} · Duskfleet` : "Run not found · Duskfleet" };
}

/** Timeline entries shown before "show all N events" (denials, errors and the result are always shown). */
const TIMELINE_LIMIT = 60;

export default async function RunPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ events?: string }>;
}) {
  const { id } = await params;
  const showAll = (await searchParams).events === "all";
  const data = getRun(id);
  if (!data) notFound();
  const { run, events, diff, resumedFrom, resumedBy, agentEffort } = data;
  // The effort the run used (runs.effort) against the agent's own level today.
  const effort = effortView("run", run.effort, agentEffort);
  const effortCaption = runEffortCaption(effort);
  const home = homeDir();
  // Labels and fixes that name a CLI are the run's harness's (#550), Claude Code's for older rows.
  const failureTexts = harnessFailures(run.harness);
  const live = run.status === "running" || run.status === "pending";
  const duration = live ? elapsedSince(run.startedAt) : run.durationMs;
  const denials = run.permissionDenials ?? 0;
  const mcpMissing = run.mcp?.allowListedMissing ?? [];
  // Every missing entry is a claude.ai connector and none mounted: the connectors did not load, not a wrong name.
  const connectorsNeverLoaded =
    mcpMissing.length > 0 &&
    mcpMissing.every((p) => p.startsWith("mcp__claude_ai_")) &&
    !(run.mcp?.mounted ?? []).some((m) => m.name.startsWith("claude.ai "));
  const wrapUp = wrapUpPhase(run);
  const mainPhase = run.phases.find((p) => p.phase === "main") ?? null;
  const reasons = run.reviewReasons; // stored by RunManager when the run ended
  const needsAttention = reasons.length > 0;
  const hasIssues = needsAttention || Boolean(run.error) || run.errorCode !== null || wrapUp !== null;
  // The run's own harness's resume form (claude, copilot, codex, cursor); null without a session.
  const sessionCommand = resumeCommand(run, { dataDir: config().dataDir });
  const resume = sessionCommand ? `cd ${shellQuote(run.projectPath)} && ${sessionCommand}` : null;
  const t0 = new Date(run.startedAt ?? run.createdAt).getTime();
  const fullCommand = `${run.command.binary} ${run.command.argv.map((a) => shellQuote(a, 160)).join(" ")}`;
  const again = [
    cli("run"),
    `--project ${shellQuote(run.projectPath)}`,
    `--agent ${run.agentId}`,
    run.modelRequested ? `--model ${run.modelRequested}` : null,
    run.title ? `--title ${shellQuote(run.title)}` : null,
    `-- ${shellQuote(run.prompt)}`,
  ]
    .filter(Boolean)
    .join(" ");
  const { prev, next } = adjacentRuns(run);
  const project = projectLabel(run);
  // The agent as defined now; null when it was deleted or renamed since the run.
  const agent = agentSummary(run.agentId);
  const agentDescription = agent?.description ?? "";
  // DS-37: the agent mark, at 45 % when the agent was deleted since the run
  const mark = markFor(agentMarks(), run.agentId, run.projectId);
  // The agent's current harness and account against the ones stored on this run (#499).
  const agentChanged =
    agent !== null &&
    agentChangedSinceRun(
      { harness: agent.harness, account: agent.account },
      { harness: run.harness, account: run.account ?? null },
    );
  const started = run.startedAt ?? run.createdAt;
  const tokensIn = run.inputTokens ?? null;
  const tokensOut = run.outputTokens ?? null;
  // One row per event plus the closing result row; the header and "show all" count these.
  const rows = markDenied(events.map(toRow(run, t0, home)), run.deniedTools ?? []);
  const result = resultRow(run, t0);
  if (result) rows.push(result);

  return (
    <>
      {live && <AutoRefresh intervalMs={3000} />}
      <div className="run-head">
        <div className="crumbs">
          <Link href="/">Runs</Link>
          <span className="sep">/</span>
          <AgentNamed mark={mark} size={16}>
            <Link href={`/?agent=${encodeURIComponent(run.agentId)}`}>{run.agentId}</Link>
          </AgentNamed>
          <span className="sep">/</span>
          <span title={run.projectPath}>{project}</span>
          <span className="nav-runs">
            {prev ? (
              <Link
                href={`/runs/${prev.id}`}
                className="chip-link"
                title={`Previous run of ${run.agentId}: ${runLabel(prev, 60)}`}
              >
                <LinkMark direction="left" />
                older
              </Link>
            ) : (
              <span className="chip-link off">
                <LinkMark direction="left" />
                older
              </span>
            )}
            {next ? (
              <Link
                href={`/runs/${next.id}`}
                className="chip-link"
                title={`Next run of ${run.agentId}: ${runLabel(next, 60)}`}
              >
                newer
                <LinkMark />
              </Link>
            ) : (
              <span className="chip-link off">
                newer
                <LinkMark />
              </span>
            )}
          </span>
        </div>
        <h1 title={run.prompt}>{runLabel(run, 110)}</h1>
        <div className="meta-row">
          <StatusBadge run={run} />
          <span className="sep">·</span>
          <AgentNamed mark={mark} size={20}>
            <Link
              href={`/agents#${encodeURIComponent(run.agentId)}`}
              title={
                agent
                  ? `${agent.id}${agent.claudeAgent ? ` → ${agent.claudeAgent}` : ""}`
                  : `${run.agentId} is no longer defined`
              }
            >
              {agent?.name ?? run.agentId}
            </Link>
          </AgentNamed>
          <span className="sep">·</span>
          <span title={run.projectPath}>{project}</span>
          <span className="sep">·</span>
          {/* DS-35: the harness and account the run was recorded with (runs.harness, runs.account),
              then its model and effort */}
          <RunsOn
            info={{ name: run.harness || DEFAULT_HARNESS_NAME, missing: null }}
            model={shortModel(run.modelUsed ?? run.modelRequested)}
            effort={effort.level}
            account={run.account ? { name: run.account, missing: null } : null}
          >
            <span className="model-effort">
              <span className="pill model" title={run.modelUsed ?? run.modelRequested ?? "CLI default"}>
                {shortModel(run.modelUsed ?? run.modelRequested)}
              </span>
              <EffortTag view={effort} detail />
            </span>
          </RunsOn>
          <span className="sep">·</span>
          <span title={fmtTime(started)}>{fmtRelative(started)}</span>
          {run.scheduleId && (
            <>
              <span className="sep">·</span>
              <Link href={`/schedules#${run.scheduleId}`} title={run.scheduleId}>
                scheduled
              </Link>
            </>
          )}
          {hasIssues && (
            <>
              <span className="sep">·</span>
              <a href="#issues" className="to-issues">
                see issues
                <LinkMark direction="down" />
              </a>
            </>
          )}
        </div>
        {agent && agentChanged && (
          <p className="runs-on-changed">
            Agent now runs on{" "}
            <RunsOn
              info={{ name: agent.harness, missing: null }}
              model={agent.model ? shortModel(agent.model) : "default"}
              account={agent.account ? { name: agent.account, missing: null } : null}
            >
              <code>{agent.model ? shortModel(agent.model) : "default"}</code>
            </RunsOn>{" "}
            (changed after this run)
          </p>
        )}
        {effortCaption && <p className="effort-caption">{effortCaption}</p>}
        {agentDescription && <p className="agent-desc">{agentDescription}</p>}
      </div>

      <div className="facts">
        <Fact label="Duration" value={fmtDuration(duration)} />
        <Fact
          label={run.billingType === "subscription" ? "Cost · reported, not billed" : "Cost"}
          value={fmtCost(run.costUsd)}
          title={billingNote(run.billingType) ?? undefined}
        />
        <Fact label="Turns" value={fmtInt(run.numTurns)} />
        <Fact label="Tool calls" value={fmtInt(run.toolCalls)} />
        <Fact
          label="Tokens in / out"
          value={
            tokensIn === null && tokensOut === null
              ? "–"
              : `${tokensIn === null ? "–" : fmtCompact(tokensIn)} / ${tokensOut === null ? "–" : fmtCompact(tokensOut)}`
          }
          title={`input ${fmtInt(tokensIn)} · output ${fmtInt(tokensOut)} · cache read ${fmtInt(run.cacheReadTokens)} · cache write ${fmtInt(run.cacheCreationTokens)}`}
        />
        <Fact
          label="Denials"
          value={live && run.permissionDenials === null ? "–" : String(denials)}
          tone={denials > 0 ? "warn" : undefined}
        />
      </div>

      <div id="issues">
        {resumedFrom && (
          <div className="callout warn">
            <span className="icon">↺</span>
            <div>
              <strong>Retry.</strong> This run resumed the session of{" "}
              <Link href={`/runs/${resumedFrom.id}`}>{runLabel(resumedFrom, 60)}</Link> (
              {resumedFrom.status.replace("_", " ")}
              {resumedFrom.terminationReason ? `, ${resumedFrom.terminationReason}` : ""}), once: a second failure is
              final (<code>on_failure: resume_once</code>).
            </div>
          </div>
        )}
        {resumedBy && (
          <div className="callout warn">
            <span className="icon">↺</span>
            <div>
              <strong>Retried.</strong> The next tick resumed this session as{" "}
              <Link href={`/runs/${resumedBy.id}`}>run {resumedBy.id.slice(0, 8)}</Link> (
              <StatusBadge run={resumedBy} />
              ). Check that run for the outcome.
            </div>
          </div>
        )}
        {needsAttention && (
          <div className="callout warn" style={{ marginBottom: 8 }}>
            <span className="icon">!</span>
            <div>
              <strong>Needs review:</strong> {reasons.map((r) => REVIEW_REASON_LABELS[r]).join(" · ")}.
              {run.status === "timed_out" && (
                <>
                  {" "}
                  The agent&apos;s <code>timeout_minutes</code> elapsed and the process was killed mid-action; nothing
                  may have been recorded.
                </>
              )}
              {reasons.includes("orphaned") && (
                <> Duskfleet restarted while the run was in progress; its process was lost.</>
              )}
              {reasons.includes("budget_exhausted") && !wrapUp && (
                <>
                  {" "}
                  The run hit <code>max_budget_usd</code> mid-action and no wrap-up pass ran (see{" "}
                  <code>wrap_up_reserve_usd</code>): whatever it was doing may be half-done and unrecorded.
                </>
              )}
            </div>
          </div>
        )}
        {denials > 0 && (
          <div className="callout warn">
            <span className="icon">!</span>
            <div>
              <strong>
                {denials} tool call{denials > 1 ? "s were" : " was"} denied.
              </strong>{" "}
              Unattended runs get no prompts, so anything outside the agent's <code>allowed_tools</code> is refused. Add
              the tool if it should have been permitted. The denied calls are{" "}
              <span className="flag warn">highlighted</span> in the timeline below.
              {(run.deniedTools ?? []).length > 0 && (
                <ul className="denied-calls">
                  {(run.deniedTools ?? []).map((d, i) => (
                    <li key={i}>
                      <code>{tildeText(deniedLabel(d, "call"), home)}</code>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
        {mcpMissing.length > 0 && (
          <div className="callout warn">
            <span className="icon">!</span>
            <div>
              <strong>Allow-listed MCP server{mcpMissing.length > 1 ? "s" : ""} never mounted:</strong>{" "}
              {mcpMissing.map((p, i) => (
                <code key={i}>
                  {p}
                  {i < mcpMissing.length - 1 ? ", " : ""}
                </code>
              ))}
              . Mounted in this run:{" "}
              {run.mcp.mounted.length ? run.mcp.mounted.map((m) => m.name).join(", ") : "none reported"}
              {run.mcp.used.length ? <>; used: {run.mcp.used.join(", ")}</> : null}.{" "}
              {connectorsNeverLoaded ? (
                <>
                  No claude.ai connector mounted at all: Claude Code came up without them (it happens; Duskfleet
                  restarts the process once when the init line shows it, and this run still had none). The allow-list is
                  fine; run it again.
                </>
              ) : (
                <>
                  The names differ (e.g. <code>mcp__plugin_*</code> vs <code>mcp__claude_ai_*</code>); fix the agent's{" "}
                  <code>allowed_tools</code>.
                </>
              )}
            </div>
          </div>
        )}
        {run.contextExhausted && (
          <div className="callout bad">
            <span className="icon">!</span>
            <div>
              <strong>Context window exhausted.</strong> The run stopped before finishing. Split the task or give the
              agent a narrower prompt.
            </div>
          </div>
        )}
        {run.errorCode === "auth_required" && (
          <div className="callout bad">
            <span className="icon">!</span>
            <div>
              <strong>{failureTexts.authLabel}.</strong> Every run of {failureTexts.cli} on this machine fails until it
              is: {failureTexts.fixes.auth_required}
              {run.errorDetail?.loginUrl ? (
                <>
                  {" "}
                  or open{" "}
                  <a href={run.errorDetail.loginUrl} target="_blank" rel="noreferrer">
                    the login page
                  </a>
                </>
              ) : null}
              , then run it again.
            </div>
          </div>
        )}
        {run.errorCode === "refusal" && !run.error && (
          <div className="callout warn">
            <span className="icon">!</span>
            <div>
              <strong>{FAILURE_LABELS.refusal}.</strong> The run ended with <code>stop_reason: refusal</code>: check the
              result before relying on it.
            </div>
          </div>
        )}
        {run.error && (
          <div className="callout bad">
            <span className="icon">×</span>
            <div>
              <strong>Error{run.errorCode ? `: ${failureLabel(run.errorCode, failureTexts)}` : ""}.</strong>{" "}
              {run.errorDetail?.retryNotBefore ? <>Resets {fmtTime(run.errorDetail.retryNotBefore)}. </> : null}
              {tildeText(run.error, home)}
            </div>
          </div>
        )}
        {wrapUp && (
          <div className={`callout ${wrapUp.outcome === "completed" ? "warn" : "bad"}`}>
            <span className="icon">!</span>
            <div>
              <strong>
                Budget exhausted
                {mainPhase ? ` after ${fmtCost(mainPhase.costUsd)} of ${fmtCost(mainPhase.budgetUsd)}` : ""}.
              </strong>{" "}
              A wrap-up pass resumed the session with the{" "}
              <span title={WRAP_UP_RESERVE_RULE}>{fmtCost(wrapUp.budgetUsd)} reserve</span> and{" "}
              {wrapUp.outcome === "completed"
                ? "recorded where it stopped"
                : `ended ${wrapUp.outcome.replace("_", " ")}${wrapUp.terminationReason ? ` (${wrapUp.terminationReason})` : ""}`}
              : {fmtCost(wrapUp.costUsd)}, {fmtDuration(wrapUp.durationMs)}, {fmtInt(wrapUp.numTurns)} turn
              {wrapUp.numTurns === 1 ? "" : "s"}.
              {wrapUp.outcome === "completed"
                ? " Its final message is the result below; the task itself was not finished."
                : " The task was not finished and nothing may have been recorded: check the result and the place the agent reports to."}
              <div className="muted">{WRAP_UP_RESERVE_RULE}.</div>
            </div>
          </div>
        )}
      </div>

      <div className="two-col" style={{ marginTop: 24 }}>
        <div>
          <h2 style={{ marginTop: 0 }}>Result</h2>
          {run.resultText ? (
            run.resultText.length > 2500 ? (
              <Expandable>
                <Prose text={run.resultText} />
              </Expandable>
            ) : (
              <Prose text={run.resultText} />
            )
          ) : (
            <div className="prose quiet">
              {live ? "Working… the result appears here when the run finishes." : "The run produced no final text."}
            </div>
          )}

          {diff && <Changes run={run} diff={diff} />}

          <h2 id="timeline">
            Timeline <span className="count">{fmtInt(rows.length)} events</span>
          </h2>
          <Timeline run={run} rows={rows} limit={showAll ? null : TIMELINE_LIMIT} />
        </div>

        <div className="run-side">
          {resume && (
            <div>
              <h2 style={{ marginTop: 0 }}>Resume this session</h2>
              <div className="cmd">
                <pre className="block">{tildeText(resume, home)}</pre>
                <CopyButton text={resume} />
              </div>
            </div>
          )}

          <div>
            <h2 style={{ marginTop: 0 }}>Run again</h2>
            <div className="cmd">
              <pre className="block">{tildeText(again.length > 400 ? again.slice(0, 397) + "…" : again, home)}</pre>
              <CopyButton text={again} />
            </div>
            <div className="side-note">
              Same agent, project and prompt from a terminal. Or ask <code>run_agent</code> over MCP.
              {!run.modelRequested && " No model was pinned: the agent's or the CLI default applies."}
            </div>
          </div>

          <div>
            <h2 style={{ marginTop: 0 }}>
              Prompt <span className="count">{fmtInt(run.prompt.length)} chars</span>
            </h2>
            <blockquote className="quote">{run.prompt}</blockquote>
          </div>

          <details className="tech" open={needsAttention}>
            <summary>Technical details</summary>
            <div className="body">
              <dl className="kv">
                <dt>run id</dt>
                <dd className="mono">{run.id}</dd>
                <dt>session</dt>
                <dd className="mono">{run.claudeSessionId ?? "–"}</dd>
                <dt>project</dt>
                <dd className="mono" title={run.projectPath}>
                  {tildePath(run.projectPath, home)}
                </dd>
                <dt>harness</dt>
                <dd className="mono">
                  {run.harness ?? "claude"}
                  {run.claudeCodeVersion ? ` ${run.claudeCodeVersion}` : ""}
                </dd>
                <dt>permissions</dt>
                <dd className="mono">{run.permissionMode}</dd>
                <dt>model used</dt>
                <dd className="mono">{run.modelUsed ?? "–"}</dd>
                <dt>termination</dt>
                <dd className="mono">{run.terminationReason ?? "–"}</dd>
                <dt>cache read / write</dt>
                <dd className="num">
                  {fmtInt(run.cacheReadTokens)} / {fmtInt(run.cacheCreationTokens)}
                </dd>
                <dt>mcp mounted</dt>
                <dd className="mono">
                  {run.mcp?.mounted?.length
                    ? run.mcp.mounted.map((m) => `${m.name} (${m.status})`).join(", ")
                    : "none reported"}
                </dd>
                <dt>mcp used</dt>
                <dd className="mono">{run.mcp?.used?.length ? run.mcp.used.join(", ") : "–"}</dd>
                <dt>model requested</dt>
                <dd className="mono">{run.modelRequested ?? "agent / CLI default"}</dd>
                <dt>exit code</dt>
                <dd className="mono">{run.exitCode ?? "–"}</dd>
                <dt>started</dt>
                <dd>{fmtTime(started)}</dd>
                <dt>ended</dt>
                <dd>{fmtTime(run.endedAt)}</dd>
                <dt>log</dt>
                <dd className="mono" title={run.logPath ?? undefined}>
                  {tildePath(run.logPath, home)}
                </dd>
                <LogFacts logBytes={run.logBytes} logSha256={run.logSha256} logTruncated={run.logTruncated} />
              </dl>
              <div>
                <div className="muted" style={{ fontSize: 14, marginBottom: 6 }}>
                  Exact command
                </div>
                <div className="cmd">
                  <pre className="block">{tildeText(fullCommand, home)}</pre>
                  <CopyButton text={fullCommand} />
                </div>
              </div>
            </div>
          </details>
        </div>
      </div>
    </>
  );
}

function Fact({ label, value, title, tone }: { label: string; value: string; title?: string; tone?: Tone }) {
  return (
    <div className="fact">
      <div className="label">{label}</div>
      <div className={`value ${tone ?? ""}`} title={title}>
        {value}
      </div>
    </div>
  );
}

type Tone = "ok" | "warn" | "bad";

// ---- changes ------------------------------------------------------------------

const DIFF_STATUS_MARK: Record<DiffFileStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
  type_changed: "T",
  untracked: "?",
};

type DiffTotals = Pick<RunDiff, "filesChanged" | "additions" | "deletions" | "totalsPartial" | "changedFiles">;

const filesSummary = (d: DiffTotals) =>
  `${fmtInt(d.filesChanged)} file${d.filesChanged === 1 ? "" : "s"} · +${fmtInt(d.additions)}${d.totalsPartial ? "+" : ""} −${fmtInt(d.deletions)}`;

/** One line per changed file: status mark, path, line counts. */
function ChangedFiles({ diff }: { diff: DiffTotals }) {
  if (diff.filesChanged === 0) return null;
  return (
    <ul className="changes">
      {diff.changedFiles.map((f) => (
        <li key={`${f.status}:${f.path}`}>
          <span className="st" title={f.status.replace("_", " ")}>
            {DIFF_STATUS_MARK[f.status] ?? "M"}
          </span>
          <span className="file">
            {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
            {f.preexisting && (
              <span className="muted" title="already changed before the run; the lines are the run's own changes">
                {" "}
                (also changed before the run)
              </span>
            )}
          </span>
          <span className="lines">
            {f.uncounted ? (
              <span className="muted" title="past the line-counting caps">
                not counted
              </span>
            ) : f.additions === null ? (
              <span className="muted">binary</span>
            ) : (
              <>
                <span className="add">+{fmtInt(f.additions)}</span>{" "}
                <span className="del">−{fmtInt(f.deletions ?? 0)}</span>
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** What the run changed in its git checkout and in the worktrees it used: one line per file, totals, a link to the patch. */
function Changes({ run, diff }: { run: Run; diff: RunDiff }) {
  const n = diff.filesChanged;
  const worktrees = diff.worktrees ?? [];
  return (
    <>
      <h2 id="changes">
        Changes{" "}
        <span className="count">
          {n === 0 ? (worktrees.length ? "no files changed in the checkout" : "no files changed") : filesSummary(diff)}
        </span>
      </h2>
      <ChangedFiles diff={diff} />
      {worktrees.map((w) => (
        <div key={`${w.path ?? ""}:${w.branch ?? ""}`}>
          <h3 title={`${w.base}..${w.head}`}>
            {w.removed
              ? `branch ${w.branch} (worktree removed)`
              : `worktree ${w.path}${w.branch ? ` (${w.branch})` : ""}`}{" "}
            <span className="count">
              {filesSummary(w)} · {fmtInt(w.commits.length)}
              {w.commitsTruncated ? "+" : ""} commit{w.commits.length === 1 ? "" : "s"}
            </span>
          </h3>
          <ChangedFiles diff={w} />
        </div>
      ))}
      <div className="timeline-foot">
        <span className="muted" title={diff.base}>
          since {diff.base.slice(0, 8)}
          {diff.head && diff.head !== diff.base ? ` (now ${diff.head.slice(0, 8)}, the run committed)` : ""}
        </span>
        {diff.preexisting ? (
          <>
            <span className="sep">·</span>
            <span className="muted">
              {fmtInt(diff.preexisting)} file{diff.preexisting === 1 ? "" : "s"} already changed before the run and left
              as they were, not shown
            </span>
          </>
        ) : null}
        {diff.worktreesPartial && (
          <>
            <span className="sep">·</span>
            <span className="muted">some worktrees or branches could not be read</span>
          </>
        )}
        {diff.filesTruncated && (
          <>
            <span className="sep">·</span>
            <span className="muted">first {fmtInt(diff.changedFiles.length)} files listed</span>
          </>
        )}
        {diff.totalsPartial && (
          <>
            <span className="sep">·</span>
            <span className="muted">totals leave out the untracked entries marked "not counted"</span>
          </>
        )}
        {diff.patchPath && (
          <>
            <span className="sep">·</span>
            <a href={`/runs/${run.id}/diff`} target="_blank" rel="noreferrer">
              open the patch{diff.patchTruncated ? " (incomplete)" : ""}
            </a>
          </>
        )}
      </div>
    </>
  );
}

// ---- timeline ---------------------------------------------------------------

/** Type colours: tool calls sky, result green (amber when it needs review), errors coral, the rest muted. */
type Kind = "tool" | "muted" | Tone;

interface Row {
  key: string;
  offsetMs: number;
  /** Type column: "system", "Read", "Bash", "Figma", "result"… */
  name: string;
  kind: Kind;
  detail: string;
  mono: boolean;
  denied: boolean;
  toolName: string | null;
}

type Entry = { kind: "row"; row: Row } | { kind: "group"; rows: Row[] };
type Shown = Entry | { kind: "gap"; hidden: number };

function Timeline({ run, rows, limit }: { run: Run; rows: Row[]; limit: number | null }) {
  if (rows.length === 0) return <div className="empty">No events recorded.</div>;
  const entries = groupRuns(rows);
  const shown = capEntries(entries, limit);
  const truncated = shown.some((e) => e.kind === "gap");
  const showAll = `/runs/${run.id}?events=all#timeline`;
  return (
    <>
      <ul className="timeline">
        {shown.map((e, i) => {
          if (e.kind === "row") return <TimelineRow key={e.row.key} r={e.row} />;
          if (e.kind === "gap")
            return (
              <li key={`gap${i}`} className="skipped">
                <Link href={showAll} className="muted">
                  … {fmtInt(e.hidden)} more {e.hidden === 1 ? "entry" : "entries"}
                </Link>
              </li>
            );
          const first = e.rows[0] as Row;
          const last = e.rows[e.rows.length - 1] as Row;
          const span = fmtOffset(first.offsetMs) === fmtOffset(last.offsetMs) ? "" : ` → ${fmtOffset(last.offsetMs)}`;
          return (
            <li key={`g${first.key}`} className="group">
              <details>
                <summary>
                  <span className="off">{fmtOffset(first.offsetMs)}</span>
                  <span className={`name ${first.kind}`}>
                    {first.name} <span className="count-tag">×{e.rows.length}</span>
                  </span>
                  <span className="detail plain">
                    {fmtOffset(first.offsetMs)}
                    {span} ·{" "}
                    {e.rows
                      .map((r) => r.detail)
                      .filter(Boolean)
                      .slice(0, 3)
                      .join(", ")}
                    {e.rows.length > 3 ? ", …" : ""}
                  </span>
                </summary>
                <ul>
                  {e.rows.map((r) => (
                    <TimelineRow key={r.key} r={r} />
                  ))}
                </ul>
              </details>
            </li>
          );
        })}
      </ul>
      <div className="timeline-foot">
        {truncated && (
          <>
            <Link href={showAll}>show all {fmtInt(rows.length)} events</Link>
            {run.logPath && <span className="sep">·</span>}
          </>
        )}
        {run.logPath && (
          <a href={`/runs/${run.id}/log`} target="_blank" rel="noreferrer">
            open the JSONL log
          </a>
        )}
      </div>
    </>
  );
}

function TimelineRow({ r }: { r: Row }) {
  return (
    <li
      id={`ev-${r.key}`}
      className={r.denied ? "denied" : undefined}
      title={r.denied ? "This call was denied: the tool is not in the agent's allowed_tools" : undefined}
    >
      <span className="off" title={`+${(Math.max(0, r.offsetMs) / 1000).toFixed(1)}s`}>
        {fmtOffset(r.offsetMs)}
      </span>
      <span className={`name ${r.denied ? "denied" : r.kind}`} title={r.toolName ?? undefined}>
        {r.name}
      </span>
      <span className="what">
        <span
          className={`detail ${r.mono ? "" : "plain"}`}
          tabIndex={r.detail.length > 60 ? 0 : undefined}
          title={r.detail}
        >
          {r.detail}
        </span>
        {r.denied && <span className="flag warn">denied</span>}
      </span>
    </li>
  );
}

/**
 * The first `limit` entries, plus every entry that must stay visible (denied calls,
 * errors, the result row) wherever it is; the hidden stretches become gap markers.
 */
function capEntries(entries: Entry[], limit: number | null): Shown[] {
  if (limit === null || entries.length <= limit) return entries;
  const pinned = (e: Entry) => e.kind === "row" && (e.row.denied || e.row.kind === "bad" || e.row.key === "result");
  const out: Shown[] = [];
  let hidden = 0;
  entries.forEach((e, i) => {
    if (i < limit || pinned(e)) {
      if (hidden > 0) out.push({ kind: "gap", hidden });
      hidden = 0;
      out.push(e);
    } else hidden++;
  });
  if (hidden > 0) out.push({ kind: "gap", hidden });
  return out;
}

/** The run's outcome as a closing row, once it has ended. Same verdict as the status badge. */
function resultRow(run: Run, t0: number): Row | null {
  if (!run.endedAt) return null;
  // the stored verdict, never the rule (see reviewReasons in core)
  const review = run.status === "completed" && run.reviewReasons.length > 0;
  const kind: Kind =
    run.status === "completed" ? (review ? "warn" : "ok") : run.status === "cancelled" ? "muted" : "bad";
  const detail = [
    review ? "needs review" : null,
    run.terminationReason ?? run.status,
    run.exitCode !== null && run.exitCode !== undefined ? `exit ${run.exitCode}` : null,
    run.costUsd !== null && run.costUsd !== undefined ? fmtCost(run.costUsd) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    key: "result",
    offsetMs: new Date(run.endedAt).getTime() - t0,
    name: "result",
    kind,
    detail,
    mono: false,
    denied: false,
    toolName: null,
  };
}

/** Consecutive calls of the same tool (3 or more, none denied) collapse into one expandable row. */
function groupRuns(rows: Row[]): Entry[] {
  const out: Entry[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    let j = i + 1;
    while (j < rows.length && r.toolName && rows[j]!.toolName === r.toolName && !rows[j]!.denied && !r.denied) j++;
    if (j - i >= 3) out.push({ kind: "group", rows: rows.slice(i, j) });
    else for (let k = i; k < j; k++) out.push({ kind: "row", row: rows[k]! });
    i = j;
  }
  return out;
}

function toRow(run: Run, t0: number, home: string) {
  const cwd = run.projectPath;
  return (e: RunEvent): Row => {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    const offsetMs = new Date(e.ts).getTime() - t0;
    const base = {
      key: String(e.id),
      offsetMs,
      kind: "muted" as Kind,
      mono: true,
      denied: false,
      toolName: null as string | null,
    };
    switch (e.type) {
      case "status_change":
        return {
          ...base,
          name: "status",
          detail: p["from"]
            ? `${String(p["from"])} → ${String(p["to"] ?? "?")}`
            : `${String(p["to"] ?? "?")} · run created`,
          mono: false,
        };
      case "init": {
        const servers = Array.isArray(p["mcpServers"]) ? (p["mcpServers"] as unknown[]).map(String) : null;
        const mounted = servers?.filter((s) => s.endsWith("(connected)")).length ?? 0;
        const detail = [
          "session started",
          p["model"] ? shortModel(String(p["model"])) : null,
          run.permissionMode,
          servers && servers.length > 0 ? `${mounted} MCP server${mounted === 1 ? "" : "s"} mounted` : null,
          p["cliVersion"] ? `Claude Code ${String(p["cliVersion"])}` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return { ...base, name: "system", detail, mono: false };
      }
      case "tool_use": {
        const name = String(p["name"] ?? "tool");
        const raw = typeof p["summary"] === "string" ? p["summary"] : "";
        // Paths inside the project read better relative to it; others relative to home.
        const summary = tildeText(raw.split(cwd.endsWith("/") ? cwd : cwd + "/").join(""), home);
        // MCP tools: the server is the type, the tool name leads the detail.
        const m = /^mcp__(?:claude_ai_|plugin_)?(.+?)__(.+)$/.exec(name);
        if (!m) return { ...base, kind: "tool", name, detail: summary, toolName: name };
        const [, server = "", tool = ""] = m;
        return {
          ...base,
          kind: "tool",
          name: server.replace(/_/g, " "),
          detail: summary ? `${tool} ${summary}` : tool,
          toolName: name,
        };
      }
      case "error":
        return {
          ...base,
          kind: "bad",
          name: "error",
          detail: tildeText(String(p["parseError"] ?? p["message"] ?? JSON.stringify(p)), home),
        };
      case "note":
        return {
          ...base,
          name: "note",
          detail: tildeText(String(p["message"] ?? JSON.stringify(p)), home),
          mono: false,
        };
      case "phase": {
        const started = p["status"] === "started";
        const detail = started
          ? [
              "started",
              p["budgetUsd"] !== undefined ? `budget ${fmtCost(Number(p["budgetUsd"]))}` : null,
              p["mainCostUsd"] !== undefined ? `main pass spent ${fmtCost(Number(p["mainCostUsd"]))}` : null,
              p["reason"] ? String(p["reason"]) : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : [
              "ended",
              p["outcome"] ? String(p["outcome"]) : null,
              p["costUsd"] !== undefined ? fmtCost(Number(p["costUsd"])) : null,
              p["durationMs"] !== undefined ? fmtDuration(Number(p["durationMs"])) : null,
            ]
              .filter(Boolean)
              .join(" · ");
        return { ...base, name: String(p["phase"] ?? "phase").replace("_", "-"), detail, mono: false };
      }
      case "diff": {
        const n = Number(p["filesChanged"] ?? 0);
        const detail =
          n === 0
            ? "no files changed"
            : `${fmtInt(n)} file${n === 1 ? "" : "s"} changed · +${fmtInt(Number(p["additions"] ?? 0))} −${fmtInt(Number(p["deletions"] ?? 0))}`;
        return { ...base, name: "git", detail, mono: false };
      }
      default:
        return { ...base, name: String(e.type), detail: JSON.stringify(p) };
    }
  };
}

function shellQuote(arg: string, max?: number): string {
  if (max && arg.length > max) arg = arg.slice(0, max - 3) + "...";
  return /[\s"'$`\\!*?#&|;<>()]/.test(arg) ? `'${arg.replace(/'/g, `'\\''`)}'` : arg;
}
