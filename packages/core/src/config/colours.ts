/**
 * The agent mark's colours (DS-37, issue #638): every project has a ground colour, every agent a
 * figure colour, each a name from a fixed palette (no free hex: the dashboard owns the values, and
 * every figure keeps 4:1 contrast on every ground). Pure logic: the palettes, the validation, the
 * default picks and `resolveMarks`, which gives every agent and project a colour on read. What a
 * user or a create stored lives in the `mark_colours` table (storage/colours.ts); a subject with
 * no row gets a deterministic default here, and nothing is written behind the user's back.
 */

/** Ground colours of projects. An agent with no project stands on the night tile, which is none of these. */
export const PROJECT_COLOURS = ["indigo", "plum", "teal", "navy", "berry", "moss"] as const;
export type ProjectColour = (typeof PROJECT_COLOURS)[number];

/** Figure colours of agents. Every one is allowed on every project colour. */
export const AGENT_COLOURS = ["chalk", "lemon", "lime", "aqua", "periwinkle", "lilac", "orchid", "blush"] as const;
export type AgentColour = (typeof AGENT_COLOURS)[number];

/** While one of these is free, a new project gets one of them. */
export const PREFERRED_PROJECT_COLOURS: readonly ProjectColour[] = ["indigo", "teal", "berry"];

/** A number in [0, 1): `Math.random` for a create, `seededRng(id)` for a default on read. */
export type Rng = () => number;

export const isProjectColour = (v: unknown): v is ProjectColour =>
  typeof v === "string" && (PROJECT_COLOURS as readonly string[]).includes(v);

export const isAgentColour = (v: unknown): v is AgentColour =>
  typeof v === "string" && (AGENT_COLOURS as readonly string[]).includes(v);

/** The value, or an error that lists the allowed names. */
export function assertProjectColour(v: string): ProjectColour {
  if (!isProjectColour(v)) throw new Error(`unknown project colour "${v}": use one of ${PROJECT_COLOURS.join(", ")}`);
  return v;
}

/** The value, or an error that lists the allowed names. */
export function assertAgentColour(v: string): AgentColour {
  if (!isAgentColour(v)) throw new Error(`unknown agent colour "${v}": use one of ${AGENT_COLOURS.join(", ")}`);
  return v;
}

/**
 * The least-used palette value among `used` (a colour nobody uses counts 0), ties broken by `rng`.
 * Among unused values, `preferred` ones win while one of them is free. Never refuses: a full
 * palette gives the least-used value.
 */
export function pickColour<T extends string>(
  palette: readonly T[],
  used: readonly string[],
  rng: Rng,
  preferred: readonly T[] = [],
): T {
  const counts = new Map<string, number>(palette.map((c) => [c, 0]));
  for (const u of used) {
    const n = counts.get(u);
    if (n !== undefined) counts.set(u, n + 1);
  }
  const min = Math.min(...counts.values());
  let candidates = palette.filter((c) => counts.get(c) === min);
  if (min === 0) {
    const favoured = candidates.filter((c) => preferred.includes(c));
    if (favoured.length) candidates = favoured;
  }
  const i = Math.min(candidates.length - 1, Math.floor(rng() * candidates.length));
  return candidates[i] as T;
}

/** A project's colour: one no other project uses (indigo, teal, berry first), else the least used. */
export const pickProjectColour = (used: readonly string[], rng: Rng = Math.random): ProjectColour =>
  pickColour(PROJECT_COLOURS, used, rng, PREFERRED_PROJECT_COLOURS);

/** An agent's colour: one no sibling (same project, or no project) uses, else the least used. */
export const pickAgentColour = (used: readonly string[], rng: Rng = Math.random): AgentColour =>
  pickColour(AGENT_COLOURS, used, rng);

/** A fixed sequence per id (FNV-1a seed, mulberry32): the read default of an id is the same on every read. */
export function seededRng(id: string): Rng {
  let seed = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    seed ^= id.charCodeAt(i);
    seed = Math.imul(seed, 0x01000193);
  }
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The rows of `mark_colours`, by subject id. Values outside the palettes are ignored on read. */
export interface StoredColours {
  projects: ReadonlyMap<string, string>;
  agents: ReadonlyMap<string, string>;
}

export interface ProjectMark {
  id: string;
  colour: ProjectColour;
  /** false = no stored value: the deterministic default of `resolveMarks`. */
  stored: boolean;
  /** The other projects with the same ground ("used: <project>"). */
  sharedWith: string[];
}

export interface AgentMark {
  id: string;
  colour: AgentColour;
  /** false = no stored value: the deterministic default of `resolveMarks`. */
  stored: boolean;
  /** The project the agent is bound to; null = none, its ground is the night tile. */
  project: string | null;
  /** Its project's colour; null for an agent with no project (the night tile). */
  ground: ProjectColour | null;
  /** The other agents of the same project (or of no project) with the same figure ("shared with <name>"). */
  sharedWith: string[];
}

export interface Marks {
  projects: Map<string, ProjectMark>;
  agents: Map<string, AgentMark>;
}

/** What `resolveMarks` reads of the config: project ids, agent ids and their bound project. */
export interface MarkSubjects {
  projects: ReadonlyMap<string, unknown>;
  agents: ReadonlyMap<string, { project?: string | undefined }>;
}

/**
 * Stored values first, then a default for each id without one, in id order, each avoiding the
 * colours already taken in its group (stored or defaulted before it) as far as the palette allows.
 */
function settle<T extends string>(
  ids: readonly string[],
  stored: (id: string) => T | undefined,
  pick: (used: readonly string[], rng: Rng) => T,
): Map<string, { colour: T; stored: boolean }> {
  const found = new Map<string, { colour: T; stored: boolean }>();
  const used: string[] = [];
  for (const id of ids) {
    const s = stored(id);
    if (s === undefined) continue;
    found.set(id, { colour: s, stored: true });
    used.push(s);
  }
  for (const id of [...ids].sort()) {
    if (found.has(id)) continue;
    const colour = pick(used, seededRng(id));
    found.set(id, { colour, stored: false });
    used.push(colour);
  }
  return new Map(ids.map((id) => [id, found.get(id) as { colour: T; stored: boolean }]));
}

function push<K>(map: Map<K, string[]>, key: K, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** For each id, the other ids of the same colour. */
function sharing(colours: ReadonlyMap<string, { colour: string }>): Map<string, string[]> {
  const byColour = new Map<string, string[]>();
  for (const [id, { colour }] of colours) push(byColour, colour, id);
  return new Map([...colours].map(([id, { colour }]) => [id, (byColour.get(colour) ?? []).filter((o) => o !== id)]));
}

/**
 * Every project and every agent of the config with its colour: the stored one when it is a palette
 * value, else a deterministic default (`seededRng` of the id) that avoids its siblings' colours as
 * far as it can. A pure read: an existing checkout with nothing stored gets a colour for everything.
 */
export function resolveMarks(config: MarkSubjects, stored: StoredColours): Marks {
  const projectIds = [...config.projects.keys()];
  const projectColours = settle(
    projectIds,
    (id) => {
      const v = stored.projects.get(id);
      return isProjectColour(v) ? v : undefined;
    },
    pickProjectColour,
  );
  const projectShares = sharing(projectColours);
  const projects = new Map<string, ProjectMark>(
    projectIds.map((id) => {
      const p = projectColours.get(id) as { colour: ProjectColour; stored: boolean };
      return [id, { id, colour: p.colour, stored: p.stored, sharedWith: projectShares.get(id) ?? [] }];
    }),
  );

  // Agents are siblings within one project, or among the agents with no project.
  const groups = new Map<string | null, string[]>();
  for (const [id, a] of config.agents) push(groups, a.project ?? null, id);
  const agentColours = new Map<string, { colour: AgentColour; stored: boolean }>();
  const agentShares = new Map<string, string[]>();
  for (const ids of groups.values()) {
    const settled = settle(
      ids,
      (id) => {
        const v = stored.agents.get(id);
        return isAgentColour(v) ? v : undefined;
      },
      pickAgentColour,
    );
    for (const [id, c] of settled) agentColours.set(id, c);
    for (const [id, others] of sharing(settled)) agentShares.set(id, others);
  }
  const agents = new Map<string, AgentMark>(
    [...config.agents].map(([id, a]) => {
      const c = agentColours.get(id) as { colour: AgentColour; stored: boolean };
      const project = a.project ?? null;
      return [
        id,
        {
          id,
          colour: c.colour,
          stored: c.stored,
          project,
          ground: project ? (projects.get(project)?.colour ?? null) : null,
          sharedWith: agentShares.get(id) ?? [],
        },
      ];
    }),
  );
  return { projects, agents };
}
