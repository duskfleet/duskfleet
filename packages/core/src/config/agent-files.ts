/**
 * Reading and writing agent definition files.
 *
 * Agents are Markdown files with YAML frontmatter, the same format Claude Code
 * uses for its own agents. They live in two places:
 *
 *   - config/agents/      "builtin": versioned with the repo (examples, defaults)
 *   - <user_agents_dir>/  "user":    created at runtime (MCP tools, by hand);
 *                                    defaults to <data_dir>/agents, git-ignored
 *
 * A user agent with the same id as a builtin one overrides it. Only the user
 * directory is ever written by code; the repo stays untouched.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { ENV_PASSTHROUGH_PATTERN } from "../execution/child-env.js";
import { SANDBOX_DOMAIN_MESSAGE, SANDBOX_DOMAIN_PATTERN } from "../execution/sandbox.js";
import {
  CLAUDE_PROJECT_AGENTS,
  COPILOT_PROJECT_AGENTS,
  type ProjectAgentFolder,
  projectAgentFile,
  projectAgentSuffix,
} from "./project-agent-folder.js";
import { SKILL_NAME_MESSAGE, SKILL_NAME_PATTERN } from "./skills.js";
import {
  type AgentDefinition,
  DEFAULT_HARNESS,
  EFFORT_LEVELS,
  ON_FAILURE_POLICIES,
  PERMISSION_MODES,
} from "./types.js";

export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-_]*$/;

/**
 * An agent's `model`: one schema for written specs and loaded files, so a whitespace-only value
 * never reaches the CLI as `--model "   "` (#619).
 */
export const modelSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, "model must not be blank");

/** Per-agent concurrency limit: a whole number of runs, at least 1. */
export const maxConcurrentSchema = z
  .number({ error: "max_concurrent must be a whole number >= 1" })
  .int("max_concurrent must be a whole number >= 1")
  .min(1, "max_concurrent must be a whole number >= 1");

/**
 * Longest run timeout the executors can honour, in minutes (issue #502): the timer is a
 * `setTimeout` of `minutes * 60000` ms, and Node clamps anything above 2^31 - 1 ms to 1 ms,
 * which would end the run at once. 35791 minutes is about 24.8 days.
 */
export const MAX_TIMEOUT_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

/** A run timeout in minutes (`timeout_minutes`, `claude.default_timeout_minutes`): > 0, at most MAX_TIMEOUT_MINUTES. */
export function timeoutMinutesSchema(field: string) {
  const message = `${field} must be a number > 0 and <= ${MAX_TIMEOUT_MINUTES} (about 24.8 days, the longest timer Node can hold)`;
  return z.number({ error: message }).positive(message).max(MAX_TIMEOUT_MINUTES, message);
}

/** Per-agent daily run cap (UTC day): a whole number of runs, at least 1. */
export const maxDailyRunsSchema = z
  .number({ error: "max_daily_runs must be a whole number >= 1" })
  .int("max_daily_runs must be a whole number >= 1")
  .min(1, "max_daily_runs must be a whole number >= 1");

/** Per-agent daily spend cap (UTC day), in USD. */
export const maxDailyCostUsdSchema = z
  .number({ error: "max_daily_cost_usd must be a number > 0" })
  .positive("max_daily_cost_usd must be a number > 0");

/** `env_passthrough` (global and per agent): exact variable names or `PREFIX_*`. */
export const envPassthroughSchema = z.array(
  z
    .string()
    .regex(ENV_PASSTHROUGH_PATTERN, "env_passthrough entries are variable names or PREFIX_* (letters, digits, _)"),
);

/** `skills:` (agent frontmatter): names of Duskfleet skills, resolved in data/skills then config/skills. */
export const skillsSchema = z.array(z.string().regex(SKILL_NAME_PATTERN, SKILL_NAME_MESSAGE));

/** `sandbox_allowed_domains:` (agent frontmatter): exact host names a sandboxed run may reach. */
export const sandboxAllowedDomainsSchema = z.array(z.string().regex(SANDBOX_DOMAIN_PATTERN, SANDBOX_DOMAIN_MESSAGE));

/**
 * `harness:` (agent frontmatter): a harness name. Whether an executor is registered under it is
 * checked on create / update and at run start (`assertAgentFitsHarness`), never on load.
 */
export const harnessNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "harness must be lowercase letters, digits, - or _ (e.g. claude)");

/**
 * `account:` (agent frontmatter, issue #481): the name of one of `accounts:` in duskfleet.yaml. Whether
 * it exists and belongs to the agent's harness is checked on create / update and at run start
 * (`accountRefusal`), never on load.
 */
export const accountNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "account must be lowercase letters, digits, - or _ (e.g. claude-personal)");

/** The name of an account in `accounts:` (duskfleet.yaml). */
export const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9-_]*$/;

/** An account's `env` entry: one exact variable name (no `PREFIX_*`: an account names its credential). */
export const ACCOUNT_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Refusal when an agent file or a create / update sets both names of the link field (issue #466). */
export const BOTH_PROJECT_AGENT_FIELDS =
  "set project_agent or claude_agent, not both: claude_agent is the older name of the same field";

/** Everything an agent file can contain, flattened (frontmatter + body), before the alias is folded. */
const agentSpecInputSchema = z.object({
  id: z.string().regex(AGENT_ID_PATTERN, "agent id must be lowercase letters, digits, - or _"),
  name: z.string().min(1).optional(),
  description: z.string().default(""),
  model: modelSchema.optional(),
  permission_mode: z.enum(PERMISSION_MODES).default("acceptEdits"),
  allowed_tools: z.array(z.string().min(1)).optional(),
  disallowed_tools: z.array(z.string().min(1)).optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
  timeout_minutes: timeoutMinutesSchema("timeout_minutes").optional(),
  max_budget_usd: z.number().positive().optional(),
  wrap_up_reserve_usd: z.number().nonnegative().optional(),
  on_failure: z.enum(ON_FAILURE_POLICIES).optional(),
  resume_budget_usd: z.number().positive().optional(),
  inherit_mcp: z.boolean().optional(),
  add_dirs: z.array(z.string().min(1)).optional(),
  /** The project's agent a link runs, whatever the harness (issue #466). */
  project_agent: z.string().min(1).optional(),
  /** The older name of `project_agent`, still what files are written with (same field, same hash). */
  claude_agent: z.string().min(1).optional(),
  project: z.string().min(1).optional(),
  max_concurrent: maxConcurrentSchema.optional(),
  isolated: z.boolean().optional(),
  max_daily_runs: maxDailyRunsSchema.optional(),
  max_daily_cost_usd: maxDailyCostUsdSchema.optional(),
  env_passthrough: envPassthroughSchema.optional(),
  skills: skillsSchema.optional(),
  sandbox: z.boolean().optional(),
  sandbox_allowed_domains: sandboxAllowedDomainsSchema.optional(),
  sandbox_weaker_network_isolation: z.boolean().optional(),
  codex_network: z.boolean().optional(),
  harness: harnessNameSchema.optional(),
  account: accountNameSchema.optional(),
  system_prompt: z.string().default(""),
});

/**
 * An agent spec: `project_agent` is folded into `claude_agent`, the one field the definition loads
 * (`AgentDefinition.claudeAgent`), so a link given with either name is the same agent with the same
 * `agent_hash`. Both set is refused.
 */
export const agentSpecSchema = agentSpecInputSchema
  .refine((s) => s.project_agent === undefined || s.claude_agent === undefined, {
    message: BOTH_PROJECT_AGENT_FIELDS,
    path: ["project_agent"],
  })
  .transform(({ project_agent, ...rest }) =>
    project_agent === undefined ? rest : { ...rest, claude_agent: project_agent },
  );
export type AgentSpec = z.output<typeof agentSpecSchema>;

/**
 * Parses raw fields into a spec, like `agentSpecSchema.parse`, but a refusal is one line,
 * `<field>: <message>` per problem joined with "; " (the loader's form), never the ZodError's
 * JSON issue list (#509). `label` renames a field for the caller (the CLI names its flags); a
 * message that starts with the field's own name drops it, so the field is not named twice.
 */
export function parseAgentSpec(fields: unknown, label: (field: string) => string = (field) => field): AgentSpec {
  const parsed = agentSpecSchema.safeParse(fields);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => {
    const [head, ...rest] = issue.path.map(String);
    if (head === undefined) return issue.message;
    const message = issue.message.startsWith(`${head} `) ? issue.message.slice(head.length + 1) : issue.message;
    return `${[label(head), ...rest].join(".")}: ${message}`;
  });
  throw new Error(problems.join("; "));
}

export function agentFilePath(dir: string, id: string): string {
  if (!AGENT_ID_PATTERN.test(id)) throw new Error(`invalid agent id "${id}"`);
  return path.join(dir, `${id}.md`);
}

/** Serialises a spec to the Markdown + frontmatter format the loader reads. */
export function renderAgentMarkdown(spec: AgentSpec): string {
  const { system_prompt, ...frontmatter } = spec;
  const clean = Object.fromEntries(Object.entries(frontmatter).filter(([, v]) => v !== undefined));
  return `---\n${stringifyYaml(clean).trimEnd()}\n---\n${system_prompt.trim()}\n`;
}

/** Writes (creates or replaces) `<dir>/<id>.md`. Returns the file path. */
export function writeAgentFile(dir: string, spec: AgentSpec): string {
  const file = agentFilePath(dir, spec.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, renderAgentMarkdown(spec), "utf8");
  return file;
}

/** Removes `<dir>/<id>.md`. Returns false when it did not exist. */
export function deleteAgentFile(dir: string, id: string): boolean {
  const file = agentFilePath(dir, id);
  if (!existsSync(file)) return false;
  unlinkSync(file);
  return true;
}

/** Refuses a path that is not a `.md` file directly inside `dir`. */
function assertAgentFileIn(dir: string, file: string, verb: string): void {
  if (path.dirname(path.resolve(file)) !== path.resolve(dir) || !file.endsWith(".md")) {
    throw new Error(`refusing to ${verb} ${file}: not an agent file in ${dir}`);
  }
}

/**
 * Removes one agent file by path, for a file whose name need not match the id it declares (a
 * file the loader skipped, #462, or a hand-named user file, #508). Only a `.md` file directly
 * inside `dir` is removed. False when it did not exist.
 */
export function deleteAgentFileAt(dir: string, file: string): boolean {
  assertAgentFileIn(dir, file, "delete");
  if (!existsSync(file)) return false;
  unlinkSync(file);
  return true;
}

/**
 * Writes a spec into one agent file by path (#508): the file a user agent was loaded from, whose
 * name need not be `<id>.md`. Only a `.md` file directly inside `dir`. Returns the file path.
 */
export function writeAgentFileAt(dir: string, file: string, spec: AgentSpec): string {
  assertAgentFileIn(dir, file, "write");
  agentFilePath(dir, spec.id); // validates the id
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, renderAgentMarkdown(spec), "utf8");
  return file;
}

/** Inverse of the loader: a loaded definition back to a writable spec (used by update_agent). */
export function agentToSpec(a: AgentDefinition): AgentSpec {
  const spec: AgentSpec = {
    id: a.id,
    name: a.name,
    description: a.description,
    permission_mode: a.permissionMode,
    system_prompt: a.systemPrompt,
  };
  if (a.model !== undefined) spec.model = a.model;
  if (a.allowedTools !== undefined) spec.allowed_tools = a.allowedTools;
  if (a.disallowedTools !== undefined) spec.disallowed_tools = a.disallowedTools;
  if (a.effort !== undefined) spec.effort = a.effort;
  if (a.timeoutMinutes !== undefined) spec.timeout_minutes = a.timeoutMinutes;
  if (a.maxBudgetUsd !== undefined) spec.max_budget_usd = a.maxBudgetUsd;
  if (a.wrapUpReserveUsd !== undefined) spec.wrap_up_reserve_usd = a.wrapUpReserveUsd;
  if (a.onFailure !== undefined) spec.on_failure = a.onFailure;
  if (a.resumeBudgetUsd !== undefined) spec.resume_budget_usd = a.resumeBudgetUsd;
  if (a.inheritMcp !== undefined) spec.inherit_mcp = a.inheritMcp;
  if (a.addDirs !== undefined) spec.add_dirs = a.addDirs;
  if (a.claudeAgent !== undefined) spec.claude_agent = a.claudeAgent;
  if (a.project !== undefined) spec.project = a.project;
  if (a.maxConcurrent !== undefined) spec.max_concurrent = a.maxConcurrent;
  if (a.isolated !== undefined) spec.isolated = a.isolated;
  if (a.maxDailyRuns !== undefined) spec.max_daily_runs = a.maxDailyRuns;
  if (a.maxDailyCostUsd !== undefined) spec.max_daily_cost_usd = a.maxDailyCostUsd;
  if (a.envPassthrough !== undefined) spec.env_passthrough = a.envPassthrough;
  if (a.skills !== undefined) spec.skills = a.skills;
  if (a.sandbox !== undefined) spec.sandbox = a.sandbox;
  if (a.sandboxAllowedDomains !== undefined) spec.sandbox_allowed_domains = a.sandboxAllowedDomains;
  if (a.sandboxWeakerNetworkIsolation !== undefined)
    spec.sandbox_weaker_network_isolation = a.sandboxWeakerNetworkIsolation;
  if (a.codexNetwork !== undefined) spec.codex_network = a.codexNetwork;
  if (a.harness !== undefined) spec.harness = a.harness;
  if (a.account !== undefined) spec.account = a.account;
  return spec;
}

/**
 * `sandbox_allowed_domains` only means something with `sandbox: true`: without it the run has no
 * sandbox and every host is reachable, so a list there would read as a restriction that is not
 * applied. Create / update refuse it. Same for `sandbox_weaker_network_isolation`: it loosens a
 * sandbox that would not exist.
 */
export function assertSandboxSpec(
  spec: Pick<AgentSpec, "sandbox" | "sandbox_allowed_domains" | "sandbox_weaker_network_isolation">,
): void {
  if (spec.sandbox_allowed_domains?.length && spec.sandbox !== true) {
    throw new Error(
      "sandbox_allowed_domains needs sandbox: true: without the sandbox the run can reach every host, so the list would restrict nothing.",
    );
  }
  if (spec.sandbox_weaker_network_isolation === true && spec.sandbox !== true) {
    throw new Error(
      "sandbox_weaker_network_isolation needs sandbox: true: it loosens the sandbox's network isolation, and without the sandbox there is none.",
    );
  }
}

/** An agent defined by a project in its harness's folder (Claude Code: `.claude/agents/<name>.md`). */
export interface ProjectAgentInfo {
  name: string;
  description: string;
  tools: string[] | null;
  model: string | null;
  path: string;
  /** Why the frontmatter did not parse (the file is still listed by name); null when it did or there is none. */
  frontmatterError: string | null;
}

/**
 * Lists the agents a project defines in a harness's folder (default: Claude Code's
 * `.claude/agents/`, what `claude --agent <name>` (AgentDefinition.claudeAgent) can adopt).
 */
export function listProjectAgents(
  projectPath: string,
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): ProjectAgentInfo[] {
  const dir = path.join(projectPath, ...folder.dir.split("/"));
  if (!existsSync(dir)) return [];
  const suffix = projectAgentSuffix(folder);
  const out: ProjectAgentInfo[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(suffix) && f.length > suffix.length)
    .sort()) {
    const full = path.join(dir, file);
    if (folder.format === "toml") {
      out.push(tomlProjectAgent(full, file));
      continue;
    }
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(full, "utf8"));
    let fm: Record<string, unknown> = {};
    let frontmatterError: string | null = null;
    try {
      const parsed = match ? parseYaml(match[1] ?? "") : null;
      if (parsed && typeof parsed === "object") fm = parsed as Record<string, unknown>;
    } catch (err) {
      // unreadable frontmatter: still list the file by name
      frontmatterError = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "invalid YAML";
    }
    const name = typeof fm["name"] === "string" ? fm["name"] : file.slice(0, -suffix.length);
    const toolsRaw = fm["tools"];
    const tools = Array.isArray(toolsRaw)
      ? toolsRaw.map(String)
      : typeof toolsRaw === "string"
        ? toolsRaw
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : null;
    out.push({
      name,
      description: typeof fm["description"] === "string" ? fm["description"] : "",
      tools,
      model: typeof fm["model"] === "string" ? fm["model"] : null,
      path: full,
      frontmatterError,
    });
  }
  return out;
}

/**
 * A Codex agent file (`.codex/agents/*.toml`): only the top-level `name`, `description` and `model`
 * string keys are read (no TOML dependency). The `name` field identifies the agent, not the file
 * name; a file without one is listed by file name with the reason.
 */
function tomlProjectAgent(full: string, file: string): ProjectAgentInfo {
  const top = tomlTopLevelLines(readFileSync(full, "utf8")).join("\n");
  const key = (k: string): string | null => {
    const m = new RegExp(`^\\s*${k}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')\\s*(?:#.*)?$`, "m").exec(top);
    if (!m) return null;
    if (m[2] !== undefined) return m[2];
    try {
      return JSON.parse(`"${m[1] ?? ""}"`) as string;
    } catch {
      return m[1] ?? "";
    }
  };
  const name = key("name");
  return {
    name: name ?? file.replace(/\.toml$/, ""),
    description: key("description") ?? "",
    tools: null,
    model: key("model"),
    path: full,
    frontmatterError: name === null ? 'no top-level name = "..." key: Codex identifies an agent by it' : null,
  };
}

/**
 * The lines of a TOML file's top-level region, string-aware: the region ends at the first `[` or
 * `[[` table header outside a string, and the lines inside a multi-line string (`"""` or `'''`)
 * are left out, so neither a Markdown `[ ] todo` nor a `name = "x"` inside developer_instructions
 * is taken for a header or a key. The line that opens a multi-line string is kept.
 */
function tomlTopLevelLines(text: string): string[] {
  const out: string[] = [];
  let open: '"""' | "'''" | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (open === null) {
      if (/^\s*\[/.test(line)) break;
      out.push(line);
    }
    let i = 0;
    while (i < line.length) {
      if (open !== null) {
        const close = tomlMultiClose(line, i, open);
        if (close < 0) break;
        i = close + 3;
        open = null;
        continue;
      }
      const c = line[i];
      if (c === "#") break;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        open = line.startsWith('"""', i) ? '"""' : "'''";
        i += 3;
        continue;
      }
      if (c === '"') {
        i++;
        while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1;
        i++;
        continue;
      }
      if (c === "'") {
        const end = line.indexOf("'", i + 1);
        i = end < 0 ? line.length : end + 1;
        continue;
      }
      i++;
    }
  }
  return out;
}

/** Index of the delimiter that closes a multi-line TOML string on this line from `from`, or -1. */
function tomlMultiClose(line: string, from: number, delim: '"""' | "'''"): number {
  if (delim === "'''") return line.indexOf("'''", from);
  let j = from;
  while (j < line.length) {
    if (line[j] === "\\") j += 2;
    else if (line.startsWith('"""', j)) return j;
    else j++;
  }
  return -1;
}

/** What `linkToolGaps` found: allow-list entries the project agent does not declare, or why it could not tell. */
export interface LinkToolGaps {
  /** `allowed_tools` entries, verbatim, that no entry of the project agent's `tools:` covers. */
  missing: string[];
  /** Set when the check was skipped (unparsable frontmatter); `missing` is then empty. */
  skipped: string | null;
}

/** The tool a rule names: the text before `(` (`Bash(gh issue view:*)` is `Bash`). */
function toolName(rule: string): string {
  const open = rule.indexOf("(");
  return (open === -1 ? rule : rule.slice(0, open)).trim();
}

/** `mcp__<server>` or `mcp__<server>__<tool>` split in two; null for a non-MCP tool. `__*` counts as the server. */
function mcpParts(name: string): { server: string; tool: string | null } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const sep = rest.indexOf("__");
  if (sep === -1) return { server: rest, tool: null };
  const tool = rest.slice(sep + 2);
  return { server: rest.slice(0, sep), tool: tool === "" || tool === "*" ? null : tool };
}

function covers(declared: string, allowed: string): boolean {
  if (declared === allowed) return true;
  const d = mcpParts(declared);
  const a = mcpParts(allowed);
  if (!d || !a || d.server !== a.server) return false;
  // A server covers each of its tools and a tool covers its server entry; two tools never cover each other.
  return d.tool === null || a.tool === null || d.tool === a.tool;
}

/**
 * A link has two tool lists kept in sync by hand: its own `allowed_tools` and the project agent's
 * `tools:`. An allowed tool the project agent does not declare is not available to the run. This
 * returns those entries, compared by tool name (rule arguments ignored) and MCP names by server. A
 * project agent without `tools:` inherits every tool: nothing is missing. Advisory only: callers warn,
 * never refuse.
 */
export function linkToolGaps(
  allowedTools: readonly string[] | undefined,
  projectAgent: Pick<ProjectAgentInfo, "tools" | "frontmatterError">,
  /** Whose folder the project agent was read from: Copilot's `tools:` use Copilot's names. */
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): LinkToolGaps {
  // Nothing to check: no note either, even when the project agent does not parse.
  if (!allowedTools || allowedTools.length === 0) return { missing: [], skipped: null };
  if (projectAgent.frontmatterError) {
    return { missing: [], skipped: `its frontmatter does not parse (${projectAgent.frontmatterError})` };
  }
  if (projectAgent.tools === null) return { missing: [], skipped: null };
  const declared = projectAgent.tools.map(toolName).filter(Boolean);
  if (folder.dir === COPILOT_PROJECT_AGENTS.dir) {
    // Copilot matches tool names case-insensitively, and `*` enables every tool.
    const lower = declared.map((d) => d.toLowerCase());
    if (lower.includes("*")) return { missing: [], skipped: null };
    const gaps = allowedTools.filter((rule) => {
      const names = COPILOT_DECLARED_FOR_RULE[toolName(rule).toLowerCase()];
      return names !== undefined && !lower.some((d) => names.includes(d));
    });
    return { missing: gaps, skipped: null };
  }
  const missing = allowedTools.filter((rule) => {
    const name = toolName(rule);
    return !declared.some((d) => covers(d, name));
  });
  return { missing, skipped: null };
}

/**
 * Copilot: the `tools:` names of an agent file that make a rule kind's tool exist (issue #466,
 * 1.0.114: `execute` gives the shell tool, `tools: ["read"]` leaves none). Rule kinds left out
 * (`url`, `memory`) are not checked.
 */
const COPILOT_DECLARED_FOR_RULE: Readonly<Record<string, readonly string[]>> = Object.freeze({
  shell: ["execute", "shell"],
  write: ["edit", "write"],
  read: ["read"],
});

/** `linkToolGaps` for a link, with the project agent file it was checked against. */
export interface LinkToolCheck extends LinkToolGaps {
  /** `<project>/.claude/agents/<name>.md`. */
  file: string;
}

/**
 * `linkToolGaps` for a link (`claude_agent` set) against its project agent. Null for an own agent,
 * an unknown project, or a project agent that cannot be found (create refuses that; doctor's
 * other checks and the run's pre-flight report it).
 */
export function linkToolCheck(
  spec: { claude_agent?: string | undefined; allowed_tools?: readonly string[] | undefined },
  projectPath: string | null,
  /** The agent's harness's folder (`linkFolder`); Claude Code's when omitted. */
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): LinkToolCheck | null {
  if (!spec.claude_agent || !projectPath) return null;
  const projectAgent = findProjectAgent(projectPath, spec.claude_agent, folder);
  if (!projectAgent) return null;
  return { file: projectAgent.path, ...linkToolGaps(spec.allowed_tools, projectAgent, folder) };
}

/**
 * The warnings `create_agent` / `update_agent` return for a link: one per allow-list entry its
 * project agent does not declare, or one saying the check was skipped. Empty when there is nothing to say.
 */
export function linkToolWarnings(
  spec: { claude_agent?: string | undefined; allowed_tools?: readonly string[] | undefined },
  projectPath: string | null,
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): string[] {
  const check = linkToolCheck(spec, projectPath, folder);
  if (!check) return [];
  if (check.skipped) return [`allowed_tools not checked against ${check.file}: ${check.skipped}`];
  return check.missing.map(
    (rule) =>
      `allowed_tools entry "${rule}" is not in the tools: of ${check.file}: the run will not have it (add it there, or drop it here)`,
  );
}

/** Where an effective agent field comes from: the Duskfleet file, or a link's project agent. */
export type AgentFieldSource = "agent" | "project agent";

/** A link's description and model as listed: its own when set, else the project agent's. */
export interface EffectiveAgentFields {
  description: string;
  /** Null when neither file has a description. */
  descriptionSource: AgentFieldSource | null;
  model: string | null;
  /** Null when neither file sets a model (the run uses the CLI default). */
  modelSource: AgentFieldSource | null;
  /** The project agent's own `model:`, null for an own agent or when it sets none. */
  projectAgentModel: string | null;
}

/**
 * Read-time fallback for a link (issue #459): `description` is the Duskfleet file's when
 * non-empty, else the project agent's; `model` the Duskfleet file's when set, else the project
 * agent's. Nothing is written and `AgentDefinition` is untouched, so `agentDefinitionHash` (and
 * continued sessions) do not move. An own agent, or a link whose project path is unknown or whose
 * project agent is missing, gets its own values only. The project agent is matched like the
 * executor does (`listProjectAgents` name), so unparsable frontmatter contributes nothing.
 */
export function effectiveAgentFields(
  agent: Pick<AgentDefinition, "description" | "model" | "claudeAgent">,
  projectPath: string | null,
  /** The agent's harness's folder (`linkFolder`); Claude Code's when omitted. */
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): EffectiveAgentFields {
  const projectAgent =
    agent.claudeAgent && projectPath ? findProjectAgent(projectPath, agent.claudeAgent, folder) : undefined;
  const ownDescription = agent.description.trim() ? agent.description : "";
  const description = ownDescription || projectAgent?.description || "";
  // `model: inherit` in a project agent means "the caller's model": no model of its own.
  const projectAgentModel =
    projectAgent?.model && projectAgent.model.trim().toLowerCase() !== "inherit" ? projectAgent.model : null;
  const model = agent.model ?? projectAgentModel;
  return {
    description,
    descriptionSource: ownDescription ? "agent" : description ? "project agent" : null,
    model,
    modelSource: agent.model !== undefined ? "agent" : model ? "project agent" : null,
    projectAgentModel,
  };
}

/**
 * The project agent named `name` in a harness's folder, undefined when the folder cannot be read
 * (`.claude/agents` a plain file, a directory named `x.md`, an unreadable file): a listing never
 * fails on a project.
 */
function findProjectAgent(
  projectPath: string,
  name: string,
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): ProjectAgentInfo | undefined {
  try {
    return listProjectAgents(projectPath, folder).find((a) => a.name === name);
  } catch {
    return undefined;
  }
}

/** The folder a link's project agent lives in: its `project`'s path, null when unbound or unknown. */
export function linkProjectPath(
  agent: Pick<AgentDefinition, "claudeAgent" | "project">,
  projects: ReadonlyMap<string, { path: string }>,
): string | null {
  if (!agent.claudeAgent || !agent.project) return null;
  return projects.get(agent.project)?.path ?? null;
}

/**
 * The file of the project agent `name` in a harness's folder: `<dir>/<name><suffix>` when the
 * folder names files after the agent (Claude Code, Copilot), else the listed file whose `name` it
 * is (Codex). Null when it cannot be told.
 */
function projectAgentFilePath(projectPath: string, folder: ProjectAgentFolder, name: string): string | null {
  if (folder.file.startsWith("<name>")) return path.join(projectPath, ...projectAgentFile(folder, name).split("/"));
  return findProjectAgent(projectPath, name, folder)?.path ?? null;
}

/**
 * Short content hash of `<project>/.claude/agents/<name>.md` (or the project agent file of another
 * harness's `folder`), so a recorded subagent invocation or a link's persona can be tied to the
 * exact file that ran. Null when the name is not a project agent (builtins such as `claude` or
 * `Explore`, or a name chosen in frontmatter).
 */
export function projectAgentDefinitionHash(
  projectPath: string,
  name: string,
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const file = projectAgentFilePath(projectPath, folder, name);
  if (!file || !existsSync(file)) return null;
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
  } catch {
    return null;
  }
}

/**
 * Short hash of what an agent run is made of (`runs.agent_hash`): the loaded spec (every field
 * except where it was loaded from, keys sorted, so moving or reformatting the file keeps the hash)
 * and, for a link, the content of its project agent file (`<project>/.claude/agents/<name>.md` for
 * Claude Code; `folder` is the agent's harness's), the persona that actually runs. Two runs with
 * the same hash ran the same agent; an edit to either part changes it. `project_agent:` and
 * `claude_agent:` load into the same field, so either name gives the same hash.
 */
export function agentDefinitionHash(
  agent: AgentDefinition,
  projectPath: string,
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): string {
  const { source: _source, sourcePath: _sourcePath, ...spec } = agent;
  // An explicit `harness: claude` is the same agent as no harness line: same hash, so a
  // continuation (continueMismatch) still resumes the session of an existing agent.
  if (spec.harness === DEFAULT_HARNESS) delete spec.harness;
  const h = createHash("sha256").update(stableJson(spec));
  if (agent.claudeAgent) {
    h.update("\0");
    const file = projectAgentFilePath(projectPath, folder, agent.claudeAgent);
    try {
      if (!file) throw new Error("not found");
      h.update(readFileSync(file));
    } catch {
      h.update("(missing)");
    }
  }
  return h.digest("hex").slice(0, 12);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The two kinds of Duskfleet agent. The distinction is explicit in the MCP
 * tools because mixing them up produces agents that look fine and do nothing:
 *
 *  - "own":  the persona is defined here (the Markdown body is the system prompt).
 *  - "link": the persona is an agent the target project already defines in
 *            `.claude/agents/<name>.md`; this file only adds the unattended
 *            envelope (permissions, allow-list, budget, MCP, extra instructions).
 */
export type AgentKind = "own" | "link";

export function agentKind(a: { claudeAgent?: string | undefined } | { claude_agent?: string | undefined }): AgentKind {
  const linked = "claudeAgent" in a ? a.claudeAgent : (a as { claude_agent?: string }).claude_agent;
  return linked ? "link" : "own";
}

/**
 * `wrap_up_reserve_usd` may take at most half of the budget (`max_budget_usd`, or the
 * config default when the agent sets none). The run would silently cap a larger value
 * (budgetPlan), so create/update reject it instead of reporting a different number.
 */
export function assertWrapUpReserve(
  spec: Pick<AgentSpec, "max_budget_usd" | "wrap_up_reserve_usd">,
  defaultMaxBudgetUsd: number,
): void {
  if (spec.wrap_up_reserve_usd === undefined) return;
  const total = spec.max_budget_usd ?? defaultMaxBudgetUsd;
  if (spec.wrap_up_reserve_usd > total / 2) {
    throw new Error(
      `wrap_up_reserve_usd (${spec.wrap_up_reserve_usd}) cannot exceed half of the budget (${spec.max_budget_usd !== undefined ? "max_budget_usd" : "default max budget"} ${total}, so at most ${Math.floor((total / 2) * 100 + 1e-6) / 100}). Lower it, raise max_budget_usd, or use 0 to disable the wrap-up pass.`,
    );
  }
}

/**
 * Checks that a spec is a well-formed agent of the declared kind:
 *  own  → system_prompt non-empty, no claude_agent
 *  link → claude_agent and project set, and the project really defines that agent
 */
export function assertAgentKind(
  kind: AgentKind,
  spec: AgentSpec,
  resolveProjectPath: (projectId: string) => string | null,
  /** The agent's harness's folder (`projectAgentFolderOf`); Claude Code's when omitted. */
  folder: ProjectAgentFolder = CLAUDE_PROJECT_AGENTS,
): void {
  if (kind === "own") {
    if (spec.claude_agent)
      throw new Error(
        `kind "own" cannot have claude_agent (that makes it a link). Use kind "link" or drop claude_agent.`,
      );
    if (!spec.system_prompt?.trim())
      throw new Error(
        `kind "own" needs a system_prompt: it is the agent's persona. Use kind "link" to reuse a project agent instead.`,
      );
    return;
  }
  if (!spec.claude_agent)
    throw new Error(
      `kind "link" needs claude_agent: the name of an agent in the project's ${folder.dir}/ (see list_project_agents).`,
    );
  if (!spec.project) {
    throw new Error(
      `kind "link" needs the folder that defines the agent: pass project_path (absolute path with ${projectAgentFile(folder, spec.claude_agent)}) or a registered project id.`,
    );
  }
  const projectPath = resolveProjectPath(spec.project);
  if (!projectPath) throw new Error(`unknown project "${spec.project}"`);
  const available = listProjectAgents(projectPath, folder).map((a) => a.name);
  if (!available.includes(spec.claude_agent)) {
    throw new Error(
      `project "${spec.project}" defines no agent "${spec.claude_agent}" in ${folder.dir}/ (available: ${available.join(", ") || "none"}). Pick one from list_project_agents, or use kind "own".`,
    );
  }
}
