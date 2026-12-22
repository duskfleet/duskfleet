/**
 * Harnesses (issue #445): one run path, one adapter per agent CLI. A harness is an `Executor`
 * registered under a name (`claude`, later `codex`, `copilot`) that declares what it can honour
 * (`HarnessCapabilities`). An agent picks one with `harness:` in its frontmatter (default
 * `DEFAULT_HARNESS`).
 *
 * The rule is refuse, never approximate: an agent that sets a field its harness cannot honour is
 * refused at create / update and again at run start, with the field named. These agents run with
 * nobody watching; an allow-list an adapter silently dropped is a permission the owner never granted.
 */
import { type AgentSpec, agentToSpec } from "../config/agent-files.js";
import {
  CLAUDE_PROJECT_AGENTS,
  CODEX_PROJECT_AGENTS,
  COPILOT_PROJECT_AGENTS,
  CURSOR_PROJECT_AGENTS,
  type ProjectAgentFolder,
  projectAgentFile,
} from "../config/project-agent-folder.js";
import {
  type AgentDefinition,
  DEFAULT_HARNESS,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  type PermissionMode,
  type ProjectDefinition,
} from "../config/types.js";
import { copilotRuleRefusal } from "./copilot-rules.js";
import { cursorRuleRefusal } from "./cursor-rules.js";
import type { Executor } from "./types.js";

/** What an adapter can honour. `false` (or a mode left out) makes the agent fields behind it refused. */
export interface HarnessCapabilities {
  /** `allowed_tools` / `disallowed_tools` are enforced by the CLI. */
  toolAllowList: boolean;
  /** `permission_mode` values it accepts. */
  permissionModes: readonly PermissionMode[];
  /** A session can be continued: `on_failure: resume_once`, `resume_budget_usd`, a continued run. */
  resumeSession: boolean;
  /** The CLI stops itself at `max_budget_usd` (and so a `wrap_up_reserve_usd` can be held back). */
  hardBudgetUsd: boolean;
  /**
   * The result carries a cost in dollars. Without it every run is `unpriced` (budgets count it as
   * its cap) and `max_daily_cost_usd`, which sums reported costs, is refused.
   */
  reportsCostUsd: boolean;
  /** Nested agents are reported (subagent rows). Informational: no agent field depends on it. */
  subagents: boolean;
  /** `inherit_mcp` (agent or project) gives the run the user's MCP connectors. */
  mcpInherit: boolean;
  /** `link` agents: `project_agent` (older name `claude_agent`), a persona defined by the project itself. */
  projectAgents: boolean;
  /**
   * A link's body (the Duskfleet file's extra instructions) reaches the run next to the project
   * agent. `false` = a link with a non-empty body is refused (`system_prompt` named), never run
   * without it. Absent = taken (Claude Code: `--append-system-prompt`).
   */
  projectAgentInstructions?: boolean;
  /**
   * Where this harness's agent definitions live in a project repository (issue #494), whether or
   * not a link can run them (`projectAgents`). Every text naming that folder is built from it.
   * Absent (an older test double) = no folder to name.
   */
  projectAgentFolder?: ProjectAgentFolder;
  /** `add_dirs` (agent or project). */
  addDirs: boolean;
  /** `skills:` (a bundle passed as one more directory). */
  skills: boolean;
  /** `effort`. */
  effort: boolean;
  /** `sandbox`, `sandbox_allowed_domains`, `sandbox_weaker_network_isolation`. */
  sandbox: boolean;
  /**
   * `permission_mode` values under which `codex_network: true` (network on, every host) is honoured
   * (issue #488). Absent or empty = the field is refused on this harness.
   */
  networkModes?: readonly PermissionMode[];
  /**
   * Why one `allowed_tools` / `disallowed_tools` entry is refused, or null when the CLI takes it
   * as written. Absent = every entry is accepted (Claude Code validates its own rules).
   */
  toolRule?: (rule: string) => string | null;
  /**
   * The CLI picks a fresh session's id itself (issue #554: Codex's `thread.started`, Cursor's
   * `init`): until that event the run holds a placeholder, never shown as its session. Absent = the
   * CLI takes the id Duskfleet passes (Claude Code, Copilot `--session-id`). Informational, no
   * agent field depends on it, so not in `HARNESS_CAPABILITY_KEYS`.
   */
  cliPicksSessionId?: boolean;
  /**
   * The CLI has no fence at all: no allow-list, no read-only mode, no sandbox (issue #668, Freehand).
   * Its agents can do anything the user can: create / update warn, `doctor` lists them, and the
   * read-only guided first run is not offered on it. No agent field depends on it (each one that
   * would promise a limit is refused by the capability it needs), so not in `HARNESS_CAPABILITY_KEYS`.
   */
  unfenced?: boolean;
  /**
   * Named accounts (issue #481): the variable that points the CLI at a login directory, set from an
   * account's `home` (Claude Code `CLAUDE_CONFIG_DIR`, Copilot `COPILOT_HOME`, Codex `CODEX_HOME`).
   * Absent = an account with `home` is refused on this harness.
   */
  accountHomeEnv?: string;
  /** An account's `env` names may be passed to the run. Absent = an account with `env` is refused. */
  accountEnv?: boolean;
  /**
   * Variables that put a run on another credential or provider than the login (Claude Code:
   * ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, a base URL, Bedrock / Vertex).
   * A run with an account gets them only when the account's `env` names them.
   */
  credentialOverrideEnv?: readonly string[];
}

/** Capability names, in the order `doctor` and the docs list them. */
export const HARNESS_CAPABILITY_KEYS = [
  "toolAllowList",
  "permissionModes",
  "resumeSession",
  "hardBudgetUsd",
  "reportsCostUsd",
  "subagents",
  "mcpInherit",
  "projectAgents",
  "addDirs",
  "skills",
  "effort",
  "sandbox",
  "networkModes",
] as const satisfies readonly (keyof HarnessCapabilities)[];

/**
 * Claude Code honours every field (they were designed around it). `bypassPermissions` stays in the
 * list: the executor refuses it unless `claude.allow_bypass_permissions` is set, as before.
 */
export const CLAUDE_CAPABILITIES: HarnessCapabilities = Object.freeze({
  toolAllowList: true,
  permissionModes: PERMISSION_MODES,
  resumeSession: true,
  hardBudgetUsd: true,
  reportsCostUsd: true,
  subagents: true,
  mcpInherit: true,
  projectAgents: true,
  projectAgentFolder: CLAUDE_PROJECT_AGENTS,
  addDirs: true,
  skills: true,
  effort: true,
  sandbox: true,
  // Verified on Claude Code 2.1.347 with `claude auth status --json` (docs/development.md).
  accountHomeEnv: "CLAUDE_CONFIG_DIR",
  accountEnv: true,
  // Every variable that would authenticate or route the run elsewhere than the account's login.
  credentialOverrideEnv: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
  ],
});

/** Name of the GitHub Copilot CLI harness (issue #446). */
export const COPILOT_HARNESS = "copilot";

/**
 * GitHub Copilot CLI (1.0.112, docs/harnesses.md): its own tool rules (`toolRule`), deny by
 * default in a non-interactive run (`dontAsk`; `acceptEdits` adds `write`), resumable sessions, no
 * dollars (every run `unpriced`), none of the Claude-only fields. `addDirs` stays false: Copilot's
 * `--add-dir` also trusts that directory's skills and agents, not the same promise. Links (#466,
 * 1.0.114): `copilot --agent <name>` runs the project's `.github/agents/<name>.agent.md`; nothing
 * else carries instructions next to it, so a link with a body is refused.
 */
export const COPILOT_CAPABILITIES: HarnessCapabilities = Object.freeze({
  toolAllowList: true,
  permissionModes: ["dontAsk", "acceptEdits"] as const,
  resumeSession: true,
  hardBudgetUsd: false,
  reportsCostUsd: false,
  subagents: false,
  mcpInherit: false,
  projectAgents: true,
  projectAgentInstructions: false,
  projectAgentFolder: COPILOT_PROJECT_AGENTS,
  addDirs: false,
  skills: false,
  effort: true,
  sandbox: false,
  toolRule: copilotRuleRefusal,
  // `copilot help environment` (1.0.126): COPILOT_HOME moves config and signed-in accounts;
  // COPILOT_GITHUB_TOKEN, GH_TOKEN and GITHUB_TOKEN take precedence over stored credentials
  // (docs/harnesses.md): an account run gets one only when the account's env names it.
  accountHomeEnv: "COPILOT_HOME",
  accountEnv: true,
  credentialOverrideEnv: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
});

/** Name of the Codex CLI harness (issue #50). */
export const CODEX_HARNESS = "codex";

/**
 * Codex CLI (codex-cli 0.167.1, docs/harnesses.md): no tool allow-list, only a sandbox mode
 * (`dontAsk` = read-only, `acceptEdits` = workspace-write, network off), no dollars (every run
 * `unpriced`), no project-defined agents (nothing in the CLI loads one from a project folder).
 * Resumable (#485): `codex exec resume` with `-c sandbox_mode` keeps the agent's sandbox on the
 * resumed turn; `resume_budget_usd` stays refused (no `hardBudgetUsd`). `codex_network: true`
 * (#488) only with `acceptEdits`: what `read-only` plus network means in Codex was never checked.
 */
export const CODEX_CAPABILITIES: HarnessCapabilities = Object.freeze({
  toolAllowList: false,
  permissionModes: ["dontAsk", "acceptEdits"] as const,
  resumeSession: true,
  hardBudgetUsd: false,
  reportsCostUsd: false,
  subagents: false,
  mcpInherit: false,
  projectAgents: false,
  projectAgentFolder: CODEX_PROJECT_AGENTS,
  addDirs: false,
  skills: false,
  effort: true,
  sandbox: false,
  networkModes: ["acceptEdits"] as const,
  cliPicksSessionId: true,
  // A separate CODEX_HOME is verified (fixtures README, `codex-home-patch`).
  accountHomeEnv: "CODEX_HOME",
  accountEnv: true,
  // An API key passed through globally would beat the login stored under CODEX_HOME.
  credentialOverrideEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
});

/** Name of the Cursor Agent CLI harness (issue #467). */
export const CURSOR_HARNESS = "cursor";

/**
 * Cursor Agent CLI (2026.11.19 / 2026.11.22, docs/harnesses.md): its own permission rules
 * (`toolRule`), written into a per-agent `cli-config.json` (`dontAsk` adds a `Write(**)` deny,
 * `acceptEdits` lets the project be edited), every MCP tool denied, resumable sessions, `--add-dir`,
 * subagent rows from its task tool, no dollars (every run `unpriced`). Its project agents
 * (`.cursor/agents/`) only run as subagents, so no link. No sandbox (`--sandbox enabled` protected
 * nothing observable), no effort, no skills.
 */
export const CURSOR_CAPABILITIES: HarnessCapabilities = Object.freeze({
  toolAllowList: true,
  permissionModes: ["dontAsk", "acceptEdits"] as const,
  resumeSession: true,
  hardBudgetUsd: false,
  reportsCostUsd: false,
  subagents: true,
  mcpInherit: false,
  projectAgents: false,
  projectAgentFolder: CURSOR_PROJECT_AGENTS,
  addDirs: true,
  skills: false,
  effort: false,
  sandbox: false,
  toolRule: cursorRuleRefusal,
  cliPicksSessionId: true,
});

/** Name of the Freehand CLI harness (issue #668). */
export const FREEHAND_HARNESS = "freehand";

/**
 * Freehand (0.1.6, docs/harnesses.md), unfenced by owner decision: one `bash` tool, no tool rules, no
 * read-only mode, no sandbox. `acceptEdits` is the only `permission_mode` taken; the restrictive ones
 * (`dontAsk`, `plan`, ...) are refused. Resumable sessions, efforts, dollars from its own price table
 * (a model it does not know = `unpriced`), no hard budget (its `max_cost_usd` is dropped for a new
 * session), no option for extra directories.
 */
export const FREEHAND_CAPABILITIES: HarnessCapabilities = Object.freeze({
  toolAllowList: false,
  permissionModes: ["acceptEdits"] as const,
  resumeSession: true,
  hardBudgetUsd: false,
  reportsCostUsd: true,
  subagents: false,
  mcpInherit: false,
  projectAgents: false,
  addDirs: false,
  skills: false,
  effort: true,
  sandbox: false,
  cliPicksSessionId: true,
  unfenced: true,
});

/** What choosing `harness: freehand` grants (issue #668, docs/security.md "Freehand agents"). */
export const FREEHAND_UNFENCED_GRANT =
  "harness freehand has no fence: no allow-list, no read-only mode, no sandbox, no approval prompt. Every command of this agent's runs can do anything the user who runs Duskfleet can: read and write any file, use the network, push with the gh login and SSH keys. Only the run timeout stops it (no dollar budget). Prefer a dedicated machine user, a container or a VM (docs/security.md)";

/**
 * What `codex_network: true` grants (issue #488), verified by hand on codex-cli 0.167.1
 * (docs/security.md "Codex agents and the network").
 */
export const CODEX_NETWORK_GRANT =
  "codex_network: true gives every command of this agent's runs the network, every host (Codex has no host allow-list and no tool allow-list), acting with the credentials of the user who runs Duskfleet: the gh keyring login, SSH keys, git credential helpers. It can push to every repository that login can. Prefer a dedicated machine user or a scoped login, and isolated worktrees (docs/security.md)";

/**
 * Codex drops every variable whose name contains KEY, SECRET or TOKEN from the environment of the
 * commands a run executes (verified on codex-cli 0.167.1, #488; no `shell_environment_policy`
 * override tried brought one back).
 */
const CODEX_DROPPED_ENV = /KEY|SECRET|TOKEN/i;

/**
 * Advice that never refuses the write, for create / update and `agents create`: what a Codex
 * agent's `codex_network` grants, the `env_passthrough` names Codex does not hand to commands, and
 * that a Freehand agent has no fence at all.
 */
export function harnessGrantWarnings(
  agent: Pick<AgentDefinition, "harness" | "codexNetwork" | "envPassthrough">,
): string[] {
  if (harnessOf(agent) === FREEHAND_HARNESS) return [FREEHAND_UNFENCED_GRANT];
  if (harnessOf(agent) !== CODEX_HARNESS) return [];
  const warnings: string[] = [];
  if (agent.codexNetwork) warnings.push(CODEX_NETWORK_GRANT);
  const dropped = (agent.envPassthrough ?? []).filter((name) => CODEX_DROPPED_ENV.test(name));
  if (dropped.length)
    warnings.push(
      `env_passthrough ${dropped.join(", ")}: Codex removes variables whose name contains KEY, SECRET or TOKEN from the environment of the commands it runs, so ${dropped.length === 1 ? "this one has" : "these have"} no effect inside a Codex run (docs/agents.md "Codex agents")`,
    );
  return warnings;
}

/** The harnesses Duskfleet ships an adapter for, in the order `doctor` lists them. */
export const SHIPPED_HARNESSES: readonly string[] = [
  DEFAULT_HARNESS,
  COPILOT_HARNESS,
  CODEX_HARNESS,
  CURSOR_HARNESS,
  FREEHAND_HARNESS,
];

/** The capabilities of a harness by name; undefined = no executor registered under that name. */
export type HarnessLookup = (name: string) => HarnessCapabilities | undefined;

/** What create / update check against when the caller has no registry at hand: the harnesses that ship. */
export const builtinHarnesses: HarnessLookup = (name) =>
  name === DEFAULT_HARNESS
    ? CLAUDE_CAPABILITIES
    : name === COPILOT_HARNESS
      ? COPILOT_CAPABILITIES
      : name === CODEX_HARNESS
        ? CODEX_CAPABILITIES
        : name === CURSOR_HARNESS
          ? CURSOR_CAPABILITIES
          : name === FREEHAND_HARNESS
            ? FREEHAND_CAPABILITIES
            : undefined;

/**
 * Why an effort override (`run_agent { effort }`, a schedule's `effort`, `gate.agent.effort`;
 * issue #497) cannot be used with `agent`, or null when it can or is not set: a value outside
 * EFFORT_LEVELS, or a harness whose capabilities lack `effort` (named by `field`, never dropped).
 * An unknown harness is left to `harnessRefusal`, which names it.
 */
export function effortRefusal(
  effort: unknown,
  field: string,
  agent: Pick<AgentDefinition, "id" | "harness">,
  harnesses: HarnessLookup = builtinHarnesses,
): string | null {
  if (effort === undefined || effort === null) return null;
  if (typeof effort !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(effort))
    return `${field} must be one of ${EFFORT_LEVELS.join(", ")}`;
  const name = harnessOf(agent);
  const caps = harnesses(name);
  if (caps && !caps.effort) return `agent "${agent.id}": ${field} is not supported by harness ${name}`;
  return null;
}

/**
 * Why a dollar budget for one run (a gate's `budget_usd`, a schedule's `resume_budget_usd`;
 * issue #531) cannot be used with `agent`, or null when it can or is not set: a harness whose
 * capabilities lack `hardBudgetUsd` (named by `field`, never dropped). The same refusal as
 * `RunManager.startRun`, moved to create / update so the schedule never stores it. The value's
 * own range is the caller's check. An unknown harness is left to `harnessRefusal`.
 */
export function harnessBudgetRefusal(
  budget: unknown,
  field: string,
  agent: Pick<AgentDefinition, "id" | "harness">,
  harnesses: HarnessLookup = builtinHarnesses,
): string | null {
  if (budget === undefined || budget === null) return null;
  const name = harnessOf(agent);
  const caps = harnesses(name);
  if (caps && !caps.hardBudgetUsd)
    return `agent "${agent.id}": ${field} is not supported by harness ${name} (it cannot stop a run at a dollar budget)`;
  return null;
}

/** The agent's harness name (`harness:`, else the default). */
export function harnessOf(agent: { harness?: string | undefined }): string {
  return agent.harness ?? DEFAULT_HARNESS;
}

type FitFields = Pick<
  AgentSpec,
  | "harness"
  | "allowed_tools"
  | "disallowed_tools"
  | "permission_mode"
  | "on_failure"
  | "resume_budget_usd"
  | "max_budget_usd"
  | "wrap_up_reserve_usd"
  | "max_daily_cost_usd"
  | "inherit_mcp"
  | "claude_agent"
  | "add_dirs"
  | "skills"
  | "effort"
  | "sandbox"
  | "sandbox_allowed_domains"
  | "sandbox_weaker_network_isolation"
  | "codex_network"
  | "system_prompt"
>;

/**
 * Why the agent cannot run on its harness, or null when it fits: an unknown harness, or the first
 * field it sets that the harness does not declare. `project` (run start only) adds the project's
 * `inherit_mcp` / `add_dirs`, which reach the run too.
 */
export function harnessRefusal(
  spec: FitFields,
  harnesses: HarnessLookup,
  project?: Pick<ProjectDefinition, "id" | "inheritMcp" | "addDirs"> | null,
): string | null {
  const name = harnessOf(spec);
  const caps = harnesses(name);
  if (!caps) return `unknown harness "${name}": no executor is registered under that name`;
  const refuse = (field: string) => `${field} is not supported by harness ${name}`;
  if (spec.allowed_tools !== undefined && !caps.toolAllowList) return refuse("allowed_tools");
  if (spec.disallowed_tools !== undefined && !caps.toolAllowList) return refuse("disallowed_tools");
  if (caps.toolRule) {
    for (const [field, rules] of [
      ["allowed_tools", spec.allowed_tools],
      ["disallowed_tools", spec.disallowed_tools],
    ] as const) {
      for (const rule of rules ?? []) {
        const why = caps.toolRule(rule);
        if (why) return `${field} entry "${rule}" ${why}`;
      }
    }
  }
  if (spec.permission_mode !== undefined && !caps.permissionModes.includes(spec.permission_mode))
    return `permission_mode ${spec.permission_mode} is not supported by harness ${name} (accepted: ${caps.permissionModes.join(", ") || "none"})`;
  if (spec.on_failure === "resume_once" && !caps.resumeSession) return refuse("on_failure: resume_once");
  if (spec.resume_budget_usd !== undefined && !(caps.resumeSession && caps.hardBudgetUsd))
    return refuse("resume_budget_usd");
  if (spec.max_budget_usd !== undefined && !caps.hardBudgetUsd) return refuse("max_budget_usd");
  if (spec.wrap_up_reserve_usd !== undefined && !caps.hardBudgetUsd) return refuse("wrap_up_reserve_usd");
  // The daily cost cap sums reported costs: without them it would read 0 and never refuse.
  if (spec.max_daily_cost_usd !== undefined && !caps.reportsCostUsd) return refuse("max_daily_cost_usd");
  if (spec.inherit_mcp === true && !caps.mcpInherit) return refuse("inherit_mcp");
  if (spec.claude_agent !== undefined && !caps.projectAgents) return linkRefusal(name, harnesses);
  // A link's body is extra instructions for the project agent: refused where the CLI cannot take both.
  if (spec.claude_agent !== undefined && spec.system_prompt?.trim() && caps.projectAgentInstructions === false)
    return linkBodyRefusal(name, caps, spec.claude_agent);
  if (spec.add_dirs?.length && !caps.addDirs) return refuse("add_dirs");
  if (spec.skills?.length && !caps.skills) return refuse("skills");
  if (spec.effort !== undefined && !caps.effort) return refuse("effort");
  if (spec.sandbox === true && !caps.sandbox) return refuse("sandbox");
  if (spec.sandbox_allowed_domains !== undefined && !caps.sandbox) return refuse("sandbox_allowed_domains");
  if (spec.sandbox_weaker_network_isolation !== undefined && !caps.sandbox)
    return refuse("sandbox_weaker_network_isolation");
  if (spec.codex_network === true) {
    const modes = caps.networkModes ?? [];
    if (!modes.length) return refuse("codex_network");
    // The schema's default mode when the spec leaves it out.
    const mode = spec.permission_mode ?? "acceptEdits";
    if (!modes.includes(mode))
      return `codex_network needs permission_mode ${modes.join(" or ")} on harness ${name} (this agent has ${mode}): the network is not offered to a read-only agent`;
  }
  if (project?.inheritMcp && !caps.mcpInherit) return `${refuse("inherit_mcp")} (set by project ${project.id})`;
  if (project?.addDirs?.length && !caps.addDirs) return `${refuse("add_dirs")} (set by project ${project.id})`;
  return null;
}

/**
 * What to do instead of a link on a harness that cannot run one (issue #494): an own agent on that
 * harness, or the default harness when the project really defines an agent for it. Names the
 * harness's own folder, never another harness's.
 */
function linkRemedy(name: string, caps: HarnessCapabilities, harnesses: HarnessLookup): string {
  const own = caps.projectAgentFolder ? ` (its agents live in ${projectAgentFile(caps.projectAgentFolder)})` : "";
  const parts = [
    `Duskfleet cannot start a ${name} session as a project agent${own}`,
    `use kind "own" on harness ${name}, the persona goes in system_prompt`,
  ];
  const claude = harnesses(DEFAULT_HARNESS);
  if (name !== DEFAULT_HARNESS && claude?.projectAgents && claude.projectAgentFolder)
    parts.push(
      `or harness: ${DEFAULT_HARNESS} if the project defines a Claude Code agent in ${projectAgentFile(claude.projectAgentFolder)}`,
    );
  return `${parts.join("; ")}.`;
}

/** How errors name a link's field: `project_agent`, with its older name `claude_agent` (#466). */
export const LINK_FIELD = "project_agent (claude_agent)";

/**
 * Why a link (`claude_agent`) cannot run on harness `name`, with the remedy; null when it can, or
 * when the harness is unknown (`harnessRefusal` names that). The one message for create, update,
 * `agents create` and `startRun`.
 */
export function linkRefusal(name: string, harnesses: HarnessLookup): string | null {
  const caps = harnesses(name);
  if (!caps || caps.projectAgents) return null;
  // Both names of the link field (#466): a caller may have passed either (#557).
  return `${LINK_FIELD} is not supported by harness ${name}: ${linkRemedy(name, caps, harnesses)}`;
}

/**
 * A link with a body on a harness whose CLI takes nothing next to the project agent (#466, Copilot
 * 1.0.114): the field named, and where the instructions can go instead.
 */
export function linkBodyRefusal(name: string, caps: HarnessCapabilities, projectAgent: string): string {
  const file = caps.projectAgentFolder ? projectAgentFile(caps.projectAgentFolder, projectAgent) : "the project agent";
  return `system_prompt (the agent file's body) is not supported next to project_agent by harness ${name}: the run is ${file} and nothing else reaches it. Move the instructions into that file, or leave the body empty`;
}

/** The folder a harness's project agents live in; undefined for an unknown harness or one that names none. */
export function projectAgentFolderOf(name: string, harnesses: HarnessLookup): ProjectAgentFolder | undefined {
  return harnesses(name)?.projectAgentFolder;
}

/**
 * The folder a link's project agent is read from: its harness's (`projectAgentFolderOf`), Claude
 * Code's for a harness that names none. For the read-side helpers of `agent-files.ts`.
 */
export function linkFolder(
  agent: { harness?: string | undefined },
  harnesses: HarnessLookup = builtinHarnesses,
): ProjectAgentFolder {
  return projectAgentFolderOf(harnessOf(agent), harnesses) ?? CLAUDE_PROJECT_AGENTS;
}

/**
 * One line per harness: where its project agents live and whether a link can run them, for the
 * server instructions and the create / list tool descriptions. `names` = the harnesses to describe.
 */
export function projectAgentGuidance(names: readonly string[], harnesses: HarnessLookup): string {
  const lines: string[] = [];
  for (const name of names) {
    const caps = harnesses(name);
    if (!caps?.projectAgentFolder) continue;
    const file = projectAgentFile(caps.projectAgentFolder);
    lines.push(caps.projectAgents ? `${name}: ${file}` : `${name}: ${file}, kind 'own' only (no link yet)`);
  }
  return lines.join("; ");
}

/** Throws `harnessRefusal`'s reason, prefixed with the agent id. Create / update and `startRun` call it. */
export function assertAgentFitsHarness(
  agent: AgentDefinition | (FitFields & { id: string }),
  harnesses: HarnessLookup,
  project?: Pick<ProjectDefinition, "id" | "inheritMcp" | "addDirs"> | null,
): void {
  const spec: FitFields = "sourcePath" in agent ? agentToSpec(agent) : agent;
  const reason = harnessRefusal(spec, harnesses, project);
  if (reason) throw new Error(`agent "${agent.id}": ${reason}`);
}

/**
 * The executors this process can spawn, by harness name. `RunManager` picks one per run from the
 * agent's harness; `doctor` lists them all. A bare executor without `harness` / `capabilities` (an
 * older test double) is taken as the Claude harness.
 */
export class HarnessRegistry {
  private readonly byName = new Map<string, Executor>();

  constructor(executors: Executor | readonly Executor[]) {
    for (const executor of Array.isArray(executors) ? executors : [executors as Executor]) {
      const name = executor.harness ?? DEFAULT_HARNESS;
      if (this.byName.has(name)) throw new Error(`two executors registered for harness "${name}"`);
      this.byName.set(name, executor);
    }
  }

  /** Harness names, registration order. */
  names(): string[] {
    return [...this.byName.keys()];
  }

  get(name: string): Executor | undefined {
    return this.byName.get(name);
  }

  capabilities(name: string): HarnessCapabilities | undefined {
    const executor = this.byName.get(name);
    if (!executor) return undefined;
    return executor.capabilities ?? (name === DEFAULT_HARNESS ? CLAUDE_CAPABILITIES : undefined);
  }

  /** The registry as a `HarnessLookup` for `assertAgentFitsHarness`. */
  readonly lookup: HarnessLookup = (name) => this.capabilities(name);
}

/**
 * The session id a run that just started really has, or null while it is the placeholder of a
 * harness that picks its own (issue #554): a fresh Codex or Cursor session gets its id from the
 * stream's first event. A resumed or continued run passes a known id, so it is shown.
 */
export function startedSessionId(
  run: {
    harness?: string;
    claudeSessionId: string | null;
    resumedFromRunId: string | null;
    continuedFromRunId: string | null;
  },
  harnesses: HarnessLookup,
): string | null {
  if (!run.claudeSessionId) return null;
  if (run.resumedFromRunId || run.continuedFromRunId) return run.claudeSessionId;
  return harnesses(run.harness ?? DEFAULT_HARNESS)?.cliPicksSessionId ? null : run.claudeSessionId;
}
