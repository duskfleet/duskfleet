/**
 * The agent mark's view (DS-37, issue #639): what `AgentMark` draws for an agent id. The colours
 * come from core's `resolveMarks` (issue #638, stored or defaulted on read); this module only
 * turns them into a plain, serialisable lookup the pages pass to their components.
 */

/** project: its project's ground; none: the night tile; deleted: not defined any more; skipped: its file does not load. */
export type MarkState = "project" | "none" | "deleted" | "skipped";

export interface MarkView {
  state: MarkState;
  /** A project colour name (`identity/ground/*`); null = the night tile (`identity/tile`). */
  ground: string | null;
  /** An agent colour name (`identity/figure/*`). */
  figure: string;
}

/** Every loaded agent's mark by id, every project's ground by id. */
export interface MarkLookup {
  agents: Record<string, MarkView>;
  projects: Record<string, string>;
}

/** The figure a deleted agent is drawn with: its colour row went with it (`forgetAgentColour`). */
export const DELETED_FIGURE = "chalk";

/** What `resolveMarks` returns, reduced to the fields read here. */
export interface ResolvedMarks {
  agents: ReadonlyMap<string, { colour: string; ground: string | null }>;
  projects: ReadonlyMap<string, { colour: string }>;
}

/** The lookup of `resolveMarks`' result; `skipped` = the ids of agent files that do not load. */
export function markLookup(marks: ResolvedMarks, skipped: readonly string[] = []): MarkLookup {
  const agents: Record<string, MarkView> = {};
  for (const [id, m] of marks.agents) {
    agents[id] = { state: m.ground ? "project" : "none", ground: m.ground, figure: m.colour };
  }
  // A skipped id is unavailable even when a builtin of the same id exists (#462).
  for (const id of skipped) agents[id] = { state: "skipped", ground: null, figure: DELETED_FIGURE };
  const projects: Record<string, string> = {};
  for (const [id, p] of marks.projects) projects[id] = p.colour;
  return { agents, projects };
}

/** One swatch of a colour picker: the colour, whether it is the subject's, who else uses it. */
export interface PickerOption {
  colour: string;
  current: boolean;
  usedBy: string[];
}

/**
 * The swatches of a picker in palette order: `others` are the [id, colour] pairs of the subject's
 * siblings (the other projects, or the other agents of the same project), never the subject itself.
 */
export function pickerOptions(
  palette: readonly string[],
  current: string,
  others: ReadonlyArray<readonly [string, string]>,
): PickerOption[] {
  return palette.map((colour) => ({
    colour,
    current: colour === current,
    usedBy: others.filter(([, c]) => c === colour).map(([id]) => id),
  }));
}

/**
 * The mark of `agentId`. An id the config does not hold is a deleted agent (an old run's): the
 * normal mark at 45 %, on the ground of `projectId` when that project is still registered.
 */
export function markFor(lookup: MarkLookup, agentId: string, projectId?: string | null): MarkView {
  if (Object.hasOwn(lookup.agents, agentId)) return lookup.agents[agentId] as MarkView;
  const ground = projectId && Object.hasOwn(lookup.projects, projectId) ? (lookup.projects[projectId] ?? null) : null;
  return { state: "deleted", ground, figure: DELETED_FIGURE };
}
