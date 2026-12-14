/**
 * The reasoning effort shown next to the model (DS-36, issue #593). Pure: the pages pass the
 * stored levels (agent `effort:`, schedule `effort`, `runs.effort`), the tag only renders this.
 */

/** Where the level is shown: an agent (its own level), a schedule (its level, else the agent's), a run (`runs.effort`). */
export type EffortScope = "agent" | "schedule" | "run";

export interface EffortView {
  /** The level as stored (`low` … `max`); null = none set, the CLI's default. */
  level: string | null;
  /** `set`: the level the agent asks; `override`: a schedule or run level that differs from it; `default`: none. */
  style: "set" | "override" | "default";
  /** Tooltip and accessible name: "effort high", "effort max, overridden for this run (agent: high)", "effort default". */
  label: string;
  /** The agent's own level when `style` is `override` (null = the agent sets none). */
  agentLevel: string | null;
}

/**
 * `own`: the agent's level (scope agent), the schedule's level (scope schedule) or the run's
 * (scope run); null = none. `agent`: the agent's own level, null = none, undefined = the agent is
 * not loaded (nothing to compare with: never an override).
 */
export function effortView(scope: EffortScope, own: string | null | undefined, agent?: string | null): EffortView {
  const ownLevel = own || null;
  const agentLevel = agent === undefined ? undefined : agent || null;
  const level = scope === "schedule" ? (ownLevel ?? agentLevel ?? null) : ownLevel;
  if (!level) return { level: null, style: "default", label: "effort default", agentLevel: null };
  const overridden = scope !== "agent" && ownLevel !== null && agentLevel !== undefined && ownLevel !== agentLevel;
  if (!overridden) return { level, style: "set", label: `effort ${level}`, agentLevel: null };
  const by = scope === "schedule" ? "overridden by this schedule" : "overridden for this run";
  return {
    level,
    style: "override",
    label: `effort ${level}, ${by} (agent: ${agentLevel ?? "none"})`,
    agentLevel: agentLevel ?? null,
  };
}

/** The run page's caption under the header meta, only for an override: null otherwise. */
export function runEffortCaption(view: EffortView): string | null {
  if (view.style !== "override") return null;
  const agent = view.agentLevel ? `the agent asks ${view.agentLevel}` : "the agent sets none";
  return `Effort ${view.level} for this run (override); ${agent}.`;
}
