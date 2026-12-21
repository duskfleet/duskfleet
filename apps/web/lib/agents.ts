/** What an agent is doing now (DS-21 `Agent/Status`). */
export type AgentState = "running" | "paused" | "review" | "idle";

/**
 * A live run wins; then a bound schedule the scheduler auto-paused; then the stored review
 * verdict of its last finished run; else idle.
 */
export function agentState(s: { running: boolean; autoPaused: boolean; lastNeedsReview: boolean }): AgentState {
  if (s.running) return "running";
  if (s.autoPaused) return "paused";
  if (s.lastNeedsReview) return "review";
  return "idle";
}

/** Why an agent has no dollar cap per run: its runs are free (endpoint account, #667), or its CLI has no cap (#559). */
export function noBudgetReason(harness: string, onEndpoint: boolean): string {
  return onEndpoint ? "local model server: runs cost nothing" : `${harness} cannot stop a run at a dollar budget`;
}

/** Clean % colour: >= 90 ok, 70 to 89 warn, below 70 bad-ink; nothing finished = no colour. */
export function cleanTone(clean: number, finished: number): "" | "ok" | "warn" | "bad" {
  if (finished === 0) return "";
  const pct = Math.round((clean / finished) * 100);
  return pct >= 90 ? "ok" : pct >= 70 ? "warn" : "bad";
}
