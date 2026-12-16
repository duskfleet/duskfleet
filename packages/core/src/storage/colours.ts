/**
 * The stored colours of the agent mark (`mark_colours`, migration 37, issue #638) and the writes
 * on them: a project's ground, an agent's figure, the defaults a create stores and the rule for an
 * agent moved to another project. Every caller (MCP tools, CLI, dashboard) goes through these.
 * What is not stored gets a deterministic default on read (`resolveMarks`).
 */

import type { DatabaseSync } from "node:sqlite";
import {
  type AgentMark,
  assertAgentColour,
  assertProjectColour,
  type MarkSubjects,
  type Marks,
  type ProjectMark,
  pickAgentColour,
  pickProjectColour,
  type Rng,
  resolveMarks,
  type StoredColours,
} from "../config/colours.js";

export type MarkKind = "project" | "agent";

export class ColourRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** Every stored value, by kind and subject id. */
  stored(): StoredColours {
    const rows = this.db.prepare("SELECT kind, subject_id, colour FROM mark_colours").all() as Array<{
      kind: MarkKind;
      subject_id: string;
      colour: string;
    }>;
    const projects = new Map<string, string>();
    const agents = new Map<string, string>();
    for (const r of rows) (r.kind === "project" ? projects : agents).set(r.subject_id, r.colour);
    return { projects, agents };
  }

  /** Inserts or replaces one value. The caller validated it against its palette. */
  set(kind: MarkKind, subjectId: string, colour: string, at = new Date().toISOString()): void {
    this.db
      .prepare(
        "INSERT INTO mark_colours (kind, subject_id, colour, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (kind, subject_id) DO UPDATE SET colour = excluded.colour, updated_at = excluded.updated_at",
      )
      .run(kind, subjectId, colour, at);
  }

  /** Removes one value (the subject falls back to its default); true when a row went. */
  delete(kind: MarkKind, subjectId: string): boolean {
    return (
      Number(
        this.db.prepare("DELETE FROM mark_colours WHERE kind = ? AND subject_id = ?").run(kind, subjectId).changes,
      ) > 0
    );
  }
}

/** Every agent and project of the config with its colour: stored, or the default on read. */
export function markColours(repo: ColourRepository, config: MarkSubjects): Marks {
  return resolveMarks(config, repo.stored());
}

/** The config without one agent: its own default must not count against itself. */
function withoutAgent(config: MarkSubjects, agentId: string): MarkSubjects {
  const agents = new Map(config.agents);
  agents.delete(agentId);
  return { projects: config.projects, agents };
}

/** The config with one agent bound to `project` (null = none): what was shown before it moved. */
function withAgentAt(config: MarkSubjects, agentId: string, project: string | null): MarkSubjects {
  const agents = new Map(config.agents);
  agents.set(agentId, project ? { project } : {});
  return { projects: config.projects, agents };
}

/** The colours of the other agents of `project` (null = the agents with no project). */
function siblingColours(marks: Marks, project: string | null): string[] {
  return [...marks.agents.values()].filter((m) => m.project === project).map((m) => m.colour);
}

/**
 * Stores the shown (read default) colour of every unstored agent of `project`'s group in `marks`.
 * A read default depends on the colours its siblings take, so a row written for one agent of the
 * group would shift the others' displayed colour: they are pinned first, as they were shown.
 */
function pinAgents(repo: ColourRepository, marks: Marks, project: string | null): void {
  for (const m of marks.agents.values()) if (m.project === project && !m.stored) repo.set("agent", m.id, m.colour);
}

/** Same as `pinAgents` for the projects: run before a project row is written. */
function pinProjects(repo: ColourRepository, marks: Marks): void {
  for (const m of marks.projects.values()) if (!m.stored) repo.set("project", m.id, m.colour);
}

/** Sets a project's colour (a name of PROJECT_COLOURS, else refused with the list). */
export function setProjectColour(
  repo: ColourRepository,
  config: MarkSubjects,
  projectId: string,
  colour: string,
): ProjectMark {
  if (!config.projects.has(projectId)) {
    throw new Error(`unknown project "${projectId}". Known: ${[...config.projects.keys()].join(", ") || "(none)"}`);
  }
  const value = assertProjectColour(colour);
  pinProjects(repo, markColours(repo, config));
  repo.set("project", projectId, value);
  return markColours(repo, config).projects.get(projectId) as ProjectMark;
}

/** Sets an agent's colour (a name of AGENT_COLOURS, else refused with the list). Builtins included. */
export function setAgentColour(
  repo: ColourRepository,
  config: MarkSubjects,
  agentId: string,
  colour: string,
): AgentMark {
  if (!config.agents.has(agentId)) {
    throw new Error(`unknown agent "${agentId}". Known: ${[...config.agents.keys()].join(", ") || "(none)"}`);
  }
  const value = assertAgentColour(colour);
  pinAgents(repo, markColours(repo, config), config.agents.get(agentId)?.project ?? null);
  repo.set("agent", agentId, value);
  return markColours(repo, config).agents.get(agentId) as AgentMark;
}

/**
 * After an agent file was created (`config` already holds it): stores its colour, `colour` when
 * given (validate it with `assertAgentColour` before the file is written), else a random one no
 * other agent of its project uses, else that project's least-used one. When it is the first agent
 * of its project and the project has no stored colour, the project gets a random one no other
 * project uses (indigo, teal, berry first), else the least used. Never refuses.
 *
 * `previous` is the mark shown before the write when the id already existed (an overwrite, or
 * `agents create --force`): then the agent is not new, and its colour follows `colourUpdatedAgent`
 * (kept unless `colour` is given or it moved onto a sibling's colour), never re-rolled.
 * Unstored siblings (and projects, when a project row is written) are pinned first (`pinAgents`).
 */
export function colourNewAgent(
  repo: ColourRepository,
  config: MarkSubjects,
  agentId: string,
  options: {
    colour?: string | undefined;
    rng?: Rng;
    previous?: Pick<AgentMark, "colour" | "project" | "stored"> | undefined;
  } = {},
): AgentMark {
  if (options.previous) return colourUpdatedAgent(repo, config, agentId, options.previous, options);
  const rng = options.rng ?? Math.random;
  // Refused before anything is stored, the project's colour included.
  const asked = options.colour !== undefined ? assertAgentColour(options.colour) : undefined;
  const project = config.agents.get(agentId)?.project ?? null;
  // What was shown before this agent existed: the pins keep it.
  const others = markColours(repo, withoutAgent(config, agentId));
  if (project) {
    const firstAgent = siblingColours(others, project).length === 0;
    if (firstAgent && !repo.stored().projects.has(project)) {
      const used = [...others.projects.values()].filter((p) => p.id !== project).map((p) => p.colour);
      const picked = pickProjectColour(used, rng);
      pinProjects(repo, others);
      repo.set("project", project, picked);
    }
  }
  const picked = asked ?? pickAgentColour(siblingColours(others, project), rng);
  pinAgents(repo, others, project);
  repo.set("agent", agentId, picked);
  return markColours(repo, config).agents.get(agentId) as AgentMark;
}

/**
 * After an agent file was updated (`config` already holds the new file). `previous` is the mark
 * read before the write. An explicit `colour` is stored. Otherwise, when the agent moved to
 * another project (or to none), it keeps its colour if no other agent there uses it, else it gets
 * the default of a new agent there. When it stayed and had no row, the colour it was shown with is
 * stored. Unstored siblings of both groups are pinned first, as they were shown.
 */
export function colourUpdatedAgent(
  repo: ColourRepository,
  config: MarkSubjects,
  agentId: string,
  previous: (Pick<AgentMark, "colour" | "project"> & { stored?: boolean | undefined }) | undefined,
  options: { colour?: string | undefined; rng?: Rng } = {},
): AgentMark {
  const project = config.agents.get(agentId)?.project ?? null;
  const asked = options.colour !== undefined ? assertAgentColour(options.colour) : undefined;
  const moved = previous !== undefined && previous.project !== project;
  if (asked === undefined && !moved && (!previous || previous.stored !== false)) {
    return markColours(repo, config).agents.get(agentId) as AgentMark;
  }
  const others = markColours(repo, withoutAgent(config, agentId));
  let colour: string;
  if (asked !== undefined) colour = asked;
  else if (moved) {
    const taken = siblingColours(others, project);
    colour = taken.includes(previous.colour) ? pickAgentColour(taken, options.rng ?? Math.random) : previous.colour;
  } else colour = (previous as { colour: string }).colour;
  // The group it left loses a member: its unstored agents keep what they were shown with it.
  if (moved && previous)
    pinAgents(repo, markColours(repo, withAgentAt(config, agentId, previous.project)), previous.project);
  pinAgents(repo, others, project);
  repo.set("agent", agentId, colour);
  return markColours(repo, config).agents.get(agentId) as AgentMark;
}

/**
 * Drops the stored colour of an agent id no agent holds any more (deleted, no builtin behind it).
 * `before` is the config read before the delete: the unstored agents of the group it left are
 * pinned to the colour they were shown with, since a missing member shifts their read default.
 */
export function forgetAgentColour(
  repo: ColourRepository,
  config: MarkSubjects,
  agentId: string,
  before?: MarkSubjects,
): boolean {
  if (config.agents.has(agentId)) return false;
  if (before?.agents.has(agentId)) {
    const shown = markColours(repo, before);
    shown.agents.delete(agentId);
    pinAgents(repo, shown, before.agents.get(agentId)?.project ?? null);
  }
  return repo.delete("agent", agentId);
}
