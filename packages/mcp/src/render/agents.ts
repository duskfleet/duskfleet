/**
 * `duskfleet agents` and `agents create` for a human (DS-33): one row per agent, the description
 * filling the rest of the line, and the `✓` acknowledgement of the agent just written. The values
 * are what `--json` prints (the agents without their system prompt).
 */
import { type AgentDefinition, type AgentSource, DEFAULT_HARNESS, type SkippedAgentFile } from "@duskfleet/core";
import {
  type Cell,
  type Column,
  emptyState,
  fmtCents,
  jsonLine,
  oneLine,
  type RenderOpts,
  shortModel,
  table,
} from "./primitives.js";
import { GLYPH, paint } from "./theme.js";

/**
 * An agent as the CLI prints it: the definition without its system prompt, with the colours of its
 * mark (issue #638): its own, and its project's (null = no project, the night tile).
 */
export type AgentView = Omit<AgentDefinition, "systemPrompt"> & {
  colour?: string | null;
  projectColour?: string | null;
};

/** `lemon on indigo`; `lemon on night` for an agent with no project; `-` when unknown. */
const colourText = (a: AgentView): string => (a.colour ? `${a.colour} on ${a.projectColour ?? "night"}` : "-");

/** `own` (persona written here) or `link` (runs a project's `.claude/agents/<name>.md`). */
export const agentKind = (a: Pick<AgentView, "claudeAgent">): "own" | "link" => (a.claudeAgent ? "link" : "own");

/** The command that writes a first agent. */
export const AGENT_CREATE = 'duskfleet agents create <id> --model haiku -- "<system prompt>"';

/**
 * The first-agent command for the harnesses this process registered (#557): Claude Code's
 * (`AGENT_CREATE`, a Claude model) when it is one of them or nothing is known, else the first
 * registered one with `--harness` and its own defaults (no `--model`: `haiku` is a Claude model).
 */
export function agentCreateCommand(registered?: readonly string[]): string {
  const harness = !registered?.length || registered.includes(DEFAULT_HARNESS) ? DEFAULT_HARNESS : registered[0];
  return harness === DEFAULT_HARNESS
    ? AGENT_CREATE
    : `duskfleet agents create <id> --harness ${harness} -- "<system prompt>"`;
}

const COLUMNS: readonly Column[] = [
  { header: "ID", width: 20, flex: true },
  { header: "KIND", width: 4, priority: 5 },
  { header: "SOURCE", width: 7, priority: 2 },
  { header: "MODEL", width: 6, priority: 4 },
  { header: "PROJECT", width: 10, priority: 3 },
  { header: "BUDGET", width: 6, align: "right", priority: 1 },
  { header: "TIMEOUT", width: 7, align: "right", priority: 0 },
  { header: "DESCRIPTION", width: 24, fill: true },
];

/** The mark's colours before the description; the first to go on a narrow terminal (--json carries them too). */
const COLOUR_COLUMN: Column = { header: "COLOUR", width: 17, priority: -1 };
const COLUMNS_WITH_COLOUR: readonly Column[] = [...COLUMNS.slice(0, -1), COLOUR_COLUMN, ...COLUMNS.slice(-1)];

const timeoutText = (minutes: number | undefined): string => (minutes === undefined ? "-" : `${minutes}m`);

/** A link with no model of its own runs the project agent's: `agent`; an own one the CLI default. */
function modelText(a: AgentView): string {
  if (a.model) return shortModel(a.model);
  return agentKind(a) === "link" ? "agent" : "default";
}

/** One warning line per agent file the loader skipped: its id is unavailable until the file is fixed. */
export function renderSkippedAgents(skipped: readonly SkippedAgentFile[], opts: RenderOpts): string[] {
  return skipped.map((s) => `${paint("warn", GLYPH.warn, opts)} ${skippedAgentLine(s)}`);
}

/** `agent "x" skipped: <error naming the file>`, shared by `agents` and `doctor`. */
export function skippedAgentLine(s: SkippedAgentFile): string {
  const error = oneLine(s.error);
  return `agent "${s.id}" skipped: ${error.includes(s.sourcePath) ? error : `${s.sourcePath}: ${error}`}`;
}

/** The table, or the empty state naming the command that writes a first agent; then the skipped files. */
export function renderAgents(
  agents: readonly AgentView[],
  opts: RenderOpts,
  skipped: readonly SkippedAgentFile[] = [],
  /** Registered harness names (`agentCreateCommand`); absent = Claude Code's command. */
  harnesses?: readonly string[],
): string[] {
  const create = agentCreateCommand(harnesses);
  const after = skipped.length ? ["", ...renderSkippedAgents(skipped, opts)] : [];
  if (agents.length === 0) return [...emptyState("no agents yet", create, opts), ...after];
  const coloured = agents.some((a) => a.colour);
  const rows = agents.map((a): Cell[] => [
    { text: a.id, role: "accent" },
    // The harness only when it is not the default one: a Claude agent's row reads as before.
    // The named account after `@` (#481): no suffix on the default login.
    `${a.harness && a.harness !== DEFAULT_HARNESS ? `${agentKind(a)}/${a.harness}` : agentKind(a)}${a.account ? `@${a.account}` : ""}`,
    a.source,
    modelText(a),
    a.project ?? "none",
    a.maxBudgetUsd === undefined ? "-" : fmtCents(a.maxBudgetUsd),
    timeoutText(a.timeoutMinutes),
    ...(coloured ? [colourText(a)] : []),
    oneLine(a.description ?? "") || "-",
  ]);
  const columns = coloured ? COLUMNS_WITH_COLOUR : COLUMNS;
  return [...table(columns, rows, opts), ...after, "", jsonLine(opts, `new agent: ${create}`)];
}

export interface AgentCreated {
  created: boolean;
  /** Source of the agent the new file replaced (`--force`), null when the id was free. */
  overrode: AgentSource | null;
  agent: AgentView;
}

/** `agents create`: a `✓` line, the command that runs it, and the file written (with what it replaced). */
export function renderAgentCreated(value: AgentCreated, opts: RenderOpts): string[] {
  const a = value.agent;
  const replaced =
    value.overrode === "builtin"
      ? ` (overrides the builtin "${a.id}": delete this file to restore it)`
      : value.overrode === "user"
        ? ` (replaced the user agent "${a.id}")`
        : "";
  return [
    `${paint("ok", GLYPH.ok, opts)} agent ${paint("accent", a.id, opts)} created`,
    `  ${paint("accent", `duskfleet run --project <id or path> --agent ${a.id} -- "<task>"`, opts)}`,
    `  wrote ${a.sourcePath}${replaced}`,
  ];
}
