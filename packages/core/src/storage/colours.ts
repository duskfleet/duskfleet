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

/** The colours of the other agents of `project` (null = the agents with no project). */
function siblingColours(marks: Marks, project: string | null): string[] {
  return [...marks.agents.values()].filter((m) => m.project === project).map((m) => m.colour);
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
  repo.set("project", projectId, assertProjectColour(colour));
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
  repo.set("agent", agentId, assertAgentColour(colour));
  return markColours(repo, config).agents.get(agentId) as AgentMark;
}

/**
 * After an agent file was created (`config` already holds it): stores its colour, `colour` when
 * given (validate it with `assertAgentColour` before the file is written), else a random one no
 * other agent of its project uses, else that project's least-used one. When it is the first agent
 * of its project and the project has no stored colour, the project gets a random one no other
 * project uses (indigo, teal, berry first), else the least used. Never refuses.
 */
export function colourNewAgent(
  repo: ColourRepository,
  config: MarkSubjects,
  agentId: string,
  options: { colour?: string | undefined; rng?: Rng } = {},
): AgentMark {
  const rng = options.rng ?? Math.random;
  // Refused before anything is stored, the project's colour included.
  const asked = options.colour !== undefined ? assertAgentColour(options.colour) : undefined;
  const project = config.agents.get(agentId)?.project ?? null;
  const others = markColours(repo, withoutAgent(config, agentId));
  if (project) {
    const firstAgent = siblingColours(others, project).length === 0;
    if (firstAgent && !repo.stored().projects.has(project)) {
      const used = [...others.projects.values()].filter((p) => p.id !== project).map((p) => p.colour);
      repo.set("project", project, pickProjectColour(used, rng));
    }
  }
  repo.set("agent", agentId, asked ?? pickAgentColour(siblingColours(others, project), rng));
  return markColours(repo, config).agents.get(agentId) as AgentMark;
}

/**
 * After an agent file was updated (`config` already holds the new file). `previous` is the mark
 * read before the write. An explicit `colour` is stored. Otherwise, when the agent moved to
 * another project (or to none), it keeps its colour if no other agent there uses it, else it gets
 * the default of a new agent there. Nothing is written when neither applies.
 */
export function colourUpdatedAgent(
  repo: ColourRepository,
  config: MarkSubjects,
  agentId: string,
  previous: Pick<AgentMark, "colour" | "project"> | undefined,
  options: { colour?: string | undefined; rng?: Rng } = {},
): AgentMark {
  const project = config.agents.get(agentId)?.project ?? null;
  if (options.colour !== undefined) {
    repo.set("agent", agentId, assertAgentColour(options.colour));
  } else if (previous && previous.project !== project) {
    const taken = siblingColours(markColours(repo, withoutAgent(config, agentId)), project);
    const colour = taken.includes(previous.colour)
      ? pickAgentColour(taken, options.rng ?? Math.random)
      : previous.colour;
    repo.set("agent", agentId, colour);
  }
  return markColours(repo, config).agents.get(agentId) as AgentMark;
}

/** Drops the stored colour of an agent id no agent holds any more (deleted, no builtin behind it). */
export function forgetAgentColour(repo: ColourRepository, config: MarkSubjects, agentId: string): boolean {
  return config.agents.has(agentId) ? false : repo.delete("agent", agentId);
}
