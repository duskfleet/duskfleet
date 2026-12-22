import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
/**
 * Small local CLI. Same orchestration layer as the MCP server, useful for
 * testing without an MCP client.
 *
 *   duskfleet init [--yes] [--mcp claude-code|claude-desktop|copilot|codex]   # guided setup (init.ts)
 *   duskfleet agents
 *   duskfleet agents create <id> [--model <m>] [--budget <usd>] [...] [--force] -- "<system prompt>"
 *   duskfleet projects
 *   duskfleet run --project <id or path> [--agent <id>] [--model <m>] [--effort <level>] [--json [--full]] -- "<prompt>"
 *   (every command takes --json and --verbose; run, runs, run-info, agents, projects, schedules and
 *   budgets print a human view without --json)
 *   duskfleet run --first [--project <absolute path>] [--harness <name>]   # the guided first run of init (first-run.ts)
 *   duskfleet runs [--status <s>] [--limit <n>]
 *   duskfleet run-info <run_id> [--events]
 *   duskfleet repair-subagents # backfill subagent rows of finished runs from their logs
 *   duskfleet schedules
 *   duskfleet schedules run-now <id or name>   # stamp run_requested_at; the lease holder fires it next tick
 *   duskfleet budgets [set <global | agent <id> | project <id>> --amount <usd> [--warn <pct>] [--no-hard-stop] [--unpriced count|allow] | delete <id>]
 *   duskfleet tools           # MCP tool catalogue (names, descriptions, input schemas)
 *   duskfleet dashboard [--port <n>] [--no-open] [--no-install]   # install @duskfleet/web on demand, start it
 *   duskfleet serve            # long-running scheduler process (what the service runs)
 *   duskfleet install-service [--print] [--no-keep-awake]   # register `serve` with launchd / systemd --user / Task Scheduler (macOS: under caffeinate)
 *   duskfleet uninstall-service
 *   duskfleet mcp register --target claude-code|claude-desktop|copilot|codex [--dry-run] [--yes]   # preview, backup, write
 *   duskfleet mcp status       # which MCP hosts have a duskfleet entry, what it runs, which database it opens
 *   duskfleet doctor         # also reports the service and who holds the scheduler lease
 *   duskfleet doctor --probe   # plus one real hello run on haiku (costs cents): auth, blocking hooks
 *   duskfleet --version        # handled in cli.ts, before the Node version check
 */
import { parseArgs, styleText } from "node:util";
import {
  AGENT_COLOURS,
  AGENT_ID_PATTERN,
  assertAgentIdFree,
  type BudgetInput,
  budgetLabel,
  CODEX_HARNESS,
  COPILOT_HARNESS,
  ConfigNotFoundError,
  CURSOR_HARNESS,
  colourNewAgent,
  costTotals,
  costTotalsLine,
  createAgentFromFields,
  type DataSource,
  DEFAULT_HARNESS,
  EFFORT_LEVELS,
  type EffortLevel,
  effectiveAgentFields,
  effectivePath,
  findRepoRoot,
  harnessGrantWarnings,
  harnessOf,
  isAgentColour,
  type LogLevel,
  linkFolder,
  linkProjectPath,
  linkToolCheck,
  loadConfig,
  markColours,
  mcpServerConfig,
  PERMISSION_MODES,
  parseHolder,
  pathDefaulted,
  RUN_STATUSES,
  type RunStatus,
  resolveConfigDir,
  runCostLabel,
  runLabel,
  SHIPPED_HARNESSES,
  sandboxSupport,
  setDefaultLogLevel,
  startedSessionId,
  subagentView,
  summarizeRun,
} from "@duskfleet/core";
import { shippedHarnessLabels } from "./agent-clis.js";
import { type App, bootstrap } from "./bootstrap.js";
import { commandHelp, isCommand, unknownCommandText, wantsHelp } from "./cli-help.js";
import { assertPortFree, ensureWeb, findWeb, parsePort, startDashboard } from "./dashboard.js";
import { runFirstRun, stdinPrompter } from "./first-run.js";
import { harnessReport } from "./harness-report.js";
import { runInit } from "./init.js";
import {
  applyDesktop,
  COPILOT_POLICY_NOTE,
  dataDirWarnings,
  desktopConfigPath,
  HOST_TITLE,
  type HostCliTarget,
  hostBinaries,
  hostBinEnv,
  isHostCliTarget,
  MCP_TARGETS,
  type McpServerEntry,
  type McpTarget,
  mcpStatus,
  planClaudeCode,
  planDesktop,
  planHostCli,
  runClaudeCodeAdd,
  withDirs,
} from "./mcp-register.js";
import { PROBE_COST_NOTE, type ProbeReport, probeNotRun, runProbe } from "./probe.js";
import {
  accountsReport,
  agentCreateCommand,
  agentKind,
  type DoctorReport,
  linkModelOverrides,
  linkToolsReport,
  type RenderOpts,
  renderAgentCreated,
  renderAgents,
  renderBudgetSet,
  renderBudgets,
  renderDoctor,
  renderMcpStatus,
  renderProjects,
  renderRunInfo,
  renderRunResult,
  renderRuns,
  renderScheduleRequested,
  renderSchedules,
  renderServiceInstalled,
  renderServiceUninstalled,
  runReportLines,
  sandboxReport,
  scheduleRequestedLine,
  skippedAgentLine,
  trimmedRun,
} from "./render/index.js";
import {
  exportedDataDir,
  installService,
  keepAwakeStatus,
  renderService,
  type ServiceTarget,
  serveSleepWarning,
  serviceDirs,
  serviceStatus,
  uninstallService,
} from "./service.js";
import { buildToolCatalog } from "./tools-catalog.js";
import { packageVersion } from "./version.js";
import { guardRunInterrupt, signalExitCode } from "./wait-run.js";

/** Set once from the global `--json` flag, before any command runs. */
let jsonOutput = false;

/**
 * How human output is drawn on this stdout: colour as Node decides it for the stream (a terminal,
 * NO_COLOR / FORCE_COLOR honoured), width from COLUMNS, else the terminal's, else 100.
 */
function renderOpts(): RenderOpts {
  const color = styleText("red", "x", { stream: process.stdout, validateStream: true }) !== "x";
  const fromEnv = Number(process.env["COLUMNS"]);
  const width = Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : process.stdout.columns || 100;
  return { color, width };
}

/**
 * A command's result on stdout: JSON with `--json` or when the command has no human renderer,
 * else `render(value)`. The renderer gets the very value JSON would print.
 */
function print<T>(value: T, render?: (value: T, opts: RenderOpts) => string[]): void {
  if (jsonOutput || !render) {
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
    return;
  }
  const lines = render(value, renderOpts());
  // An empty view (no agents: the hint is on stderr) prints nothing, not a blank line.
  if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
}

/** Last line of the usage, and of any command that fails because no config was found. */
const INIT_HINT = "First time here? Run: npx duskfleet init";

/** Usage on stderr with exit 2 (a wrong invocation), or on stdout with exit 0 when asked for (`--help`). */
function usage(asked = false): never {
  // Built from the registries (#557): a new harness or MCP host needs no edit here.
  const harnesses = SHIPPED_HARNESSES.join("|");
  const targets = MCP_TARGETS.join("|");
  (asked ? process.stdout : process.stderr).write(
    [
      "Duskfleet - A fleet of agents for your own machine.",
      "",
      "Usage:",
      `  duskfleet init [--yes] [--mcp ${targets}] [--harness ${harnesses}]`,
      "  duskfleet agents",
      `  duskfleet agents create <id> [--harness ${harnesses}] [--model <m>] [--effort <level>] [--budget <usd>] [--permission-mode <mode>]`,
      "                          [--allowed-tools <a,b>] [--disallowed-tools <a,b>] [--timeout <minutes>]",
      '                          [--description <text>] [--colour <name>] [--force] (-- "<system prompt>" | --prompt-file <file>)',
      "  duskfleet projects",
      '  duskfleet run --project <id or path> [--agent <id>] [--model <m>] [--effort <level>] [--json [--full]] -- "<prompt>"',
      `  duskfleet run --first [--project <absolute path>] [--harness ${harnesses}]`,
      "  duskfleet runs [--status <status>] [--limit <n>] [--agent <id>]",
      "  duskfleet run-info <run_id> [--events]",
      "  duskfleet repair-subagents",
      "  duskfleet schedules",
      "  duskfleet schedules run-now <schedule id or name>",
      "  duskfleet budgets",
      "  duskfleet budgets set <global | agent <id> | project <id>> --amount <usd> [--warn <percent>] [--no-hard-stop] [--unpriced count|allow]",
      "  duskfleet budgets delete <budget id>",
      "  duskfleet tools",
      "  duskfleet dashboard [--port 4777] [--no-open] [--no-install]",
      "  duskfleet serve",
      "  duskfleet install-service [--print] [--no-keep-awake]",
      "  duskfleet uninstall-service",
      `  duskfleet mcp register --target ${targets} [--dry-run] [--yes]`,
      "  duskfleet mcp status",
      "  duskfleet doctor [--probe]",
      "  duskfleet --help",
      "  duskfleet --version",
      "",
      `Agents run on ${shippedHarnessLabels()}: any one of them is enough.`,
      "",
      "Any command takes --verbose: info logs on stderr (default: warnings and errors only,",
      "except serve). DUSKFLEET_LOG_LEVEL=debug|info|warn|error overrides both.",
      "Any command takes --json: stdout is the command's JSON, for scripts (run, runs, run-info,",
      "agents, projects, schedules and budgets print a human view by default; NO_COLOR or a pipe",
      "turn its colours off).",
      "",
      INIT_HINT,
      "",
    ].join("\n"),
  );
  process.exit(asked ? 0 : 2);
}

/** A wrong invocation of one command: what is wrong, then that command's usage, on stderr with exit 2. */
function commandUsage(command: string, problem: string): never {
  process.stderr.write(`error: ${problem}\n\n${commandHelp(command)}`);
  process.exit(2);
}

interface AgentCreateDefaults {
  /** Absent = the harness has no dollar cap (`hardBudgetUsd`): no max_budget_usd is written. */
  maxBudgetUsd?: number;
  permissionMode: string;
  timeoutMinutes: number;
  /** Absent = the harness takes no tool rules (`toolAllowList`): no allowed_tools is written. */
  allowedTools?: readonly string[];
}

/**
 * Defaults of `agents create` when a flag is not given, per harness (#489), each with only fields
 * that harness honours. Claude Code: what makes the README Quick start safe with only
 * `--model haiku` (a small budget, no prompts, file tools plus the common test runners). Copilot:
 * no dollar budget, its own rules (read, write, the same test runners; Copilot matches a shell
 * command by its first subcommand, so `npm run` is left out: it would allow every script).
 * Codex: no budget, no tool rules, the workspace-write sandbox (`acceptEdits`, network off), the
 * closest to the Claude default (edit files, run the tests).
 */
const AGENT_CREATE_DEFAULTS: Readonly<Record<string, AgentCreateDefaults>> = {
  [DEFAULT_HARNESS]: {
    maxBudgetUsd: 0.5,
    permissionMode: "dontAsk",
    timeoutMinutes: 10,
    allowedTools: [
      "Read",
      "Grep",
      "Glob",
      "Edit",
      "Write",
      "Bash(npm test:*)",
      "Bash(npm run test:*)",
      "Bash(npx vitest:*)",
      "Bash(npx jest:*)",
      "Bash(pytest:*)",
      "Bash(python -m pytest:*)",
      "Bash(cargo test:*)",
      "Bash(go test:*)",
      "Bash(make test:*)",
    ],
  },
  [COPILOT_HARNESS]: {
    permissionMode: "dontAsk",
    timeoutMinutes: 10,
    allowedTools: [
      "read",
      "write",
      "shell(npm test)",
      "shell(npx vitest)",
      "shell(npx jest)",
      "shell(pytest)",
      "shell(cargo test)",
      "shell(go test)",
      "shell(make test)",
    ],
  },
  [CODEX_HARNESS]: { permissionMode: "acceptEdits", timeoutMinutes: 10 },
  // Cursor: no budget, no rules. dontAsk denies Write(**) and a shell command without a rule is
  // rejected, so the default agent reads only; only a bare command name (`Shell(git)`) was ever
  // verified as a rule, so no test-runner rule is guessed here (add them with --allowed-tools).
  [CURSOR_HARNESS]: { permissionMode: "dontAsk", timeoutMinutes: 10 },
};

const CLOSER: Record<string, string> = { "(": ")", "{": "}" };

/** True when every `(` and `{` in `rule` is closed by its own kind, in order (#534). */
function balanced(rule: string): boolean {
  const open: string[] = [];
  for (const ch of rule) {
    if (ch === "(" || ch === "{") open.push(CLOSER[ch] as string);
    else if ((ch === ")" || ch === "}") && open.pop() !== ch) return false;
  }
  return open.length === 0;
}

/**
 * `--allowed-tools` / `--disallowed-tools` to rules (#534): split on commas outside parentheses
 * and braces, so `Bash(git log --format=%h,%s:*)` or `Edit(src/**\/*.{ts,tsx})` stays one rule,
 * and refuse an entry whose parentheses or braces are unbalanced, naming it, before any file is
 * written: a split rule would no longer match what the user meant.
 */
function toolRules(flag: string, value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "(" || ch === "{") depth++;
    else if (ch === ")" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  const rules = parts.map((s) => s.trim()).filter(Boolean);
  for (const rule of rules) {
    if (!balanced(rule)) throw new Error(`--${flag}: "${rule}" has unbalanced parentheses or braces`);
  }
  return rules;
}

function numberFlag(name: string, value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) throw new Error(`--${name} must be a number, got "${value}"`);
  return n;
}

/** Permission modes `agents create` may write: bypassPermissions stays a hand-edited choice. */
const CLI_PERMISSION_MODES: readonly string[] = PERMISSION_MODES.filter((m) => m !== "bypassPermissions");

/** The `agents create` flag that sets an agent field, to name it in a schema refusal (#509). */
const AGENT_CREATE_FLAGS: Readonly<Record<string, string>> = {
  id: "agent id",
  description: "--description",
  harness: "--harness",
  permission_mode: "--permission-mode",
  allowed_tools: "--allowed-tools",
  disallowed_tools: "--disallowed-tools",
  timeout_minutes: "--timeout",
  max_budget_usd: "--budget",
  model: "--model",
  effort: "--effort",
  system_prompt: "system prompt",
};

function agentCreateFlag(field: string): string {
  return Object.hasOwn(AGENT_CREATE_FLAGS, field) ? (AGENT_CREATE_FLAGS[field] as string) : field;
}

/** `agents create <id> [flags] -- "<system prompt>"` to the raw fields of a kind `own` agent. */
function parseAgentCreate(args: string[]): {
  id: string;
  fields: Record<string, unknown>;
  force: boolean;
  colour: string | undefined;
} {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      effort: { type: "string" },
      budget: { type: "string" },
      "permission-mode": { type: "string" },
      "allowed-tools": { type: "string" },
      "disallowed-tools": { type: "string" },
      timeout: { type: "string" },
      description: { type: "string" },
      "prompt-file": { type: "string" },
      harness: { type: "string" },
      colour: { type: "string" },
      force: { type: "boolean", default: false },
    },
  });
  const [id, ...words] = positionals;
  if (!id) commandUsage("agents", 'agents create needs an agent id: agents create <id> -- "<system prompt>"');
  // Named here, like --harness, rather than as the schema's issue list (#509).
  if (!AGENT_ID_PATTERN.test(id)) {
    commandUsage(
      "agents",
      `agent id must be lowercase letters, digits, - or _, starting with a letter or digit, got "${id}"`,
    );
  }
  const permissionMode = values["permission-mode"];
  // bypassPermissions is a valid mode this command refuses with its own message, below.
  if (
    permissionMode !== undefined &&
    permissionMode !== "bypassPermissions" &&
    !CLI_PERMISSION_MODES.includes(permissionMode)
  ) {
    commandUsage(
      "agents",
      `--permission-mode must be one of ${CLI_PERMISSION_MODES.join(", ")}, got "${permissionMode}"`,
    );
  }
  const harness = values.harness ?? DEFAULT_HARNESS;
  // Own keys only: a plain-object lookup would let --harness toString or __proto__ through.
  const defaults = Object.hasOwn(AGENT_CREATE_DEFAULTS, harness) ? AGENT_CREATE_DEFAULTS[harness] : undefined;
  if (!defaults) {
    commandUsage("agents", `--harness must be one of ${SHIPPED_HARNESSES.join(", ")}, got "${values.harness}"`);
  }
  // Same rule as create_agent: bypassPermissions stays a hand-edited, config-gated choice.
  if (values["permission-mode"] === "bypassPermissions") {
    throw new Error("--permission-mode bypassPermissions cannot be set here; edit the agent file by hand");
  }
  const inline = words.join(" ").trim();
  if (inline && values["prompt-file"])
    throw new Error("give the system prompt after -- or with --prompt-file, not both");
  const systemPrompt = values["prompt-file"] ? readFileSync(values["prompt-file"], "utf8") : inline;
  if (!systemPrompt.trim()) {
    throw new Error(
      'agents create needs a system prompt: the persona of the agent, after -- ("...") or in a file with --prompt-file',
    );
  }
  // A flag the harness cannot honour is still written: createAgentFromFields refuses it by name.
  const allowed =
    values["allowed-tools"] !== undefined ? toolRules("allowed-tools", values["allowed-tools"]) : defaults.allowedTools;
  const budget = values.budget !== undefined ? numberFlag("budget", values.budget) : defaults.maxBudgetUsd;
  const fields: Record<string, unknown> = {
    id,
    description: values.description ?? "",
    ...(harness !== DEFAULT_HARNESS ? { harness } : {}),
    permission_mode: values["permission-mode"] ?? defaults.permissionMode,
    ...(allowed !== undefined ? { allowed_tools: [...allowed] } : {}),
    timeout_minutes: values.timeout !== undefined ? numberFlag("timeout", values.timeout) : defaults.timeoutMinutes,
    ...(budget !== undefined ? { max_budget_usd: budget } : {}),
    system_prompt: systemPrompt,
  };
  if (values.model) fields["model"] = values.model;
  // Validated (EFFORT_LEVELS, the harness's capability) by the one create path, like create_agent.
  if (values.effort !== undefined) fields["effort"] = values.effort;
  if (values["disallowed-tools"] !== undefined)
    fields["disallowed_tools"] = toolRules("disallowed-tools", values["disallowed-tools"]);
  // Not a file field: stored next to the file (mark_colours), refused here with the allowed names.
  const colour = values.colour;
  if (colour !== undefined && !isAgentColour(colour)) {
    commandUsage("agents", `--colour must be one of ${AGENT_COLOURS.join(", ")}, got "${colour}"`);
  }
  return { id, fields, force: values.force, colour };
}

/**
 * `run --project`: a registered id stays an id, an absolute or `~` path is passed as is, and a
 * relative path (`.`, `..`, anything with a separator, or a bare name that is a directory here) is
 * resolved from the shell's directory. Only the CLI does this: the MCP server's and the scheduler's
 * cwd mean nothing to the caller, so core keeps requiring absolute paths there.
 */
function resolveCliProject(raw: string, registered: (id: string) => boolean, cwd = process.cwd()): string {
  const value = raw.trim(); // as core does: " /abs/proj" is still absolute, not relative to cwd
  if (registered(value) || value.startsWith("~") || path.isAbsolute(value)) return value;
  const candidate = path.resolve(cwd, value);
  const relativePath = value === "." || value === ".." || /[\\/]/.test(value) || /^[A-Za-z]:/.test(value);
  if (relativePath) return candidate;
  try {
    return statSync(candidate).isDirectory() ? candidate : value;
  } catch {
    return value; // not a directory here: core reads it as a project id ("unknown project ...")
  }
}

/** What the service runs: this node, this dist/cli.js, this repo (or config), the resolved claude binary. */
function serviceTarget(
  claudeBin: string | null,
  dataDir: string,
  configDir: string,
  dataSource: DataSource,
): ServiceTarget {
  // The bin is dist/cli.js (the Node version check); this module sits next to it.
  const cliEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
  // An installed package has no repo root above its cli.js: the unit then carries the config dir.
  const dirs = serviceDirs(findRepoRoot(cliEntry), configDir);
  return {
    platform: process.platform,
    repoRoot: dirs.repoRoot,
    configDir: dirs.configDir,
    // DUSKFLEET_DATA / XDG_* live only in this shell: the unit carries the resolved directory,
    // or the service opens another database.
    dataDir: exportedDataDir(dataDir, dataSource, configDir),
    nodeBin: process.execPath,
    cliEntry,
    logPath: path.join(dataDir, "logs", "serve.log"),
    claudeBin,
  };
}

/** Ask y/N on a terminal; anything but a terminal (a script, CI) needs --yes instead. */
async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    process.stderr.write("not a terminal: pass --yes to apply the change without asking (nothing was changed)\n");
    return false;
  }
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/**
 * `mcp register`: print exactly what changes (the `claude mcp add` command, or the diff of the
 * Claude Desktop entry), stop there on --dry-run, else confirm (or --yes), back up, write.
 * Returns the exit code.
 */
async function mcpRegister(
  app: Awaited<ReturnType<typeof bootstrap>>,
  target: McpTarget,
  dryRun: boolean,
  yes: boolean,
): Promise<number> {
  // dist/index.js sits next to this module. Same renderer as the dashboard's /mcp page.
  const { entry, form } = mcpServerConfig({
    nodeBin: process.execPath,
    serverEntry: path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js"),
    claudeBin: app.executor?.binary ?? null,
    config: app.config,
    version: packageVersion(),
  });
  const out = (s: string) => process.stdout.write(`${s}\n`);
  out(
    form === "npx"
      ? `server command: npx, pinned to duskfleet@${packageVersion()} (this CLI runs from npx's temporary cache)`
      : "server command: node + the absolute path of this install's MCP server",
  );
  // Every host should drive this install's database (issue #477): say which one, before asking.
  out(`config: ${app.config.configDir}\ndata: ${app.config.dataDir}`);
  if (isHostCliTarget(target)) return registerHostCli(app, target, entry, dryRun, yes);

  if (target === "claude-code") {
    // Registering in Claude Code runs `claude mcp add`: without the CLI there is nothing to run
    // (a Codex-only or Copilot-only machine, #489). Refuse before printing a plan.
    if (!app.executor) {
      process.stderr.write(
        "Registering in Claude Code needs the Claude Code CLI (claude), which was not found; nothing was changed.\nInstall Claude Code, or register with Claude Desktop instead: --target claude-desktop\n",
      );
      return 1;
    }
    const plan = planClaudeCode(entry);
    if (plan.upToDate) {
      out(`Claude Code already has "duskfleet" with this command; nothing to do.`);
      return 0;
    }
    if (plan.conflict) {
      const envList = Object.entries(plan.conflict.env).map(([k, v]) => `${k}=${v}`);
      process.stderr.write(
        `Claude Code already has a user-scope "duskfleet" entry running ${[plan.conflict.command, ...plan.conflict.args].join(" ")} (env: ${envList.length ? envList.join(" ") : "none"}), which differs from this one.\nRemove it first (claude mcp remove duskfleet), then run this again.\n`,
      );
      return 1;
    }
    out(`will run:\n  ${plan.display}`);
    if (dryRun) return 0;
    if (!yes && !(await confirm("Run it?"))) return 1;
    return runClaudeCodeAdd(app.executor.binary, plan.args);
  }

  const plan = planDesktop(desktopConfigPath(), entry);
  if (!plan.changed) {
    out(`${plan.path} already has this "duskfleet" entry; nothing to do.`);
    return 0;
  }
  out(plan.diff);
  if (dryRun) {
    out("dry run: nothing was written");
    return 0;
  }
  if (!yes && !(await confirm(`Write ${plan.path}${plan.exists ? " (a .bak copy is made first)" : ""}?`))) return 1;
  const { backup } = applyDesktop(plan);
  if (backup) out(`backup: ${backup}`);
  out(`written: ${plan.path}\nRestart Claude Desktop to load the duskfleet tools.`);
  return 0;
}

type DuskFleetConfig = App["config"];

/** This install's config when it loads (`mcp status` also works before `init`, without one). */
function installConfig(): DuskFleetConfig | null {
  try {
    return loadConfig(resolveConfigDir(import.meta.url));
  } catch {
    return null;
  }
}

/**
 * Every host's entry with the config and data directories it resolves to, and one warning per
 * host that opens another database than this install (issue #477). `mcp status` and `doctor`.
 */
function mcpHostsReport(config: DuskFleetConfig | null) {
  const binaries = hostBinaries({ copilot: config?.copilot?.binary, codex: config?.codex?.binary });
  const dataDir = config?.dataDir ?? null;
  const statuses = withDirs(mcpStatus(undefined, undefined, undefined, binaries), dataDir);
  return { statuses, warnings: dataDirWarnings(statuses, dataDir) };
}

/** What `doctor` keeps of `mcpHostsReport`: the registered hosts and the warnings. */
function mcpHostsSummary(r: ReturnType<typeof mcpHostsReport>): NonNullable<DoctorReport["mcpHosts"]> {
  return { registered: r.statuses.filter((s) => s.registered).map((s) => s.target), warnings: r.warnings };
}

/**
 * `mcp register --target copilot|codex` (issue #477): the host CLI's own `mcp add`, printed
 * first; an entry that differs is refused with the `mcp remove` command. Returns the exit code.
 */
async function registerHostCli(
  app: Awaited<ReturnType<typeof bootstrap>>,
  target: HostCliTarget,
  base: McpServerEntry,
  dryRun: boolean,
  yes: boolean,
): Promise<number> {
  const out = (s: string) => process.stdout.write(`${s}\n`);
  const configured = app.config[target]?.binary ?? null;
  const binary = hostBinaries({ [target]: configured })[target];
  const title = HOST_TITLE[target];
  if (!binary) {
    process.stderr.write(
      `${title} not found: install it, or point ${target === "copilot" ? "COPILOT_BIN" : "CODEX_BIN"} or ${target}.binary in duskfleet.yaml at it; nothing was changed.\n`,
    );
    return 1;
  }
  const entry = { ...base, env: { ...base.env, ...hostBinEnv(target, binary, configured) } };
  const plan = planHostCli(target, binary, entry);
  if (plan.upToDate) {
    out(`${title} already has "duskfleet" with this command; nothing to do.`);
    return 0;
  }
  if (plan.conflict) {
    const envList = Object.entries(plan.conflict.env).map(([k, v]) => `${k}=${v}`);
    process.stderr.write(
      `${title} already has a "duskfleet" entry running ${[plan.conflict.command, ...plan.conflict.args].join(" ")} (env: ${envList.length ? envList.join(" ") : "none"}), which differs from this one.\nRemove it first (${target} mcp remove duskfleet), then run this again.\n`,
    );
    return 1;
  }
  out(`will run:\n  ${plan.display}`);
  if (dryRun) return 0;
  if (!yes && !(await confirm("Run it?"))) return 1;
  const code = runClaudeCodeAdd(binary, plan.args);
  if (code !== 0) return code;
  out(`registered in ${title}: start a new ${target} session to load the duskfleet tools.`);
  if (target === "copilot") out(`Note: ${COPILOT_POLICY_NOTE}.`);
  return 0;
}

/**
 * The arguments without the global flags `--verbose` and `--json`, and which of them were there.
 * Taken out wherever they stand before a `--` (after it, everything is the prompt), so every
 * command accepts them.
 */
function takeGlobalFlags(args: string[]): { args: string[]; verbose: boolean; json: boolean } {
  const end = args.indexOf("--");
  const head = end === -1 ? args : args.slice(0, end);
  const tail = end === -1 ? [] : args.slice(end);
  const kept = head.filter((a) => a !== "--verbose" && a !== "--json");
  return { args: [...kept, ...tail], verbose: head.includes("--verbose"), json: head.includes("--json") };
}

/**
 * Log level of a CLI invocation when DUSKFLEET_LOG_LEVEL is not set (the variable always wins):
 * `serve` keeps `info`, its log is the record; a one-shot command shows warnings and errors only,
 * `--verbose` brings `info` back.
 */
function cliLogLevel(command: string | undefined, verbose: boolean): LogLevel {
  return command === "serve" || verbose ? "info" : "warn";
}

async function main(): Promise<void> {
  const { args, verbose, json } = takeGlobalFlags(process.argv.slice(2));
  jsonOutput = json;
  const [command, ...rest] = args;
  setDefaultLogLevel(cliLogLevel(command, verbose));
  if (!command) usage();
  // Before bootstrap: help must work without a config (a fresh `npx duskfleet --help`).
  if (command === "--help" || command === "-h" || command === "help") usage(true);
  if (!isCommand(command)) {
    process.stderr.write(unknownCommandText(command));
    process.exit(2);
  }
  // Also before any config load: `<command> --help` prints that command's usage.
  if (wantsHelp(rest)) {
    process.stdout.write(commandHelp(command));
    process.exit(0);
  }
  if (command === "tools") {
    print(await buildToolCatalog());
    return;
  }
  // Read-only and config-free: works before `init`.
  if (command === "mcp" && rest[0] === "status" && rest.length === 1) {
    const { statuses, warnings } = mcpHostsReport(installConfig());
    print(statuses, (v, o) => renderMcpStatus(v, o, warnings));
    return;
  }
  // Needs the config (data and config paths), not the database: the dashboard opens it itself.
  if (command === "dashboard") {
    const { values } = parseArgs({
      args: rest,
      options: {
        port: { type: "string" },
        "no-open": { type: "boolean", default: false },
        "no-install": { type: "boolean", default: false },
      },
    });
    const port = parsePort(values.port);
    const config = loadConfig(resolveConfigDir(import.meta.url));
    const log = (line: string) => process.stderr.write(`duskfleet dashboard: ${line}\n`);
    const version = packageVersion();
    await assertPortFree(port); // before a first install that can take a minute; checked again at start
    const entry = values["no-install"]
      ? findWeb(config.dataDir, version)
      : ensureWeb(config.dataDir, version, log).entry;
    // The MCP server next to this CLI: the dashboard's /mcp page shows the entry for it, and its
    // copy-paste commands use the form of this install (`duskfleet`, npx or the checkout's npm run cli).
    const mcpEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
    process.exit(
      await startDashboard({ entry, port, configDir: config.configDir, mcpEntry, open: !values["no-open"], log }),
    );
  }
  // Before bootstrap: init is what writes the config bootstrap needs.
  if (command === "init") {
    const { values } = parseArgs({
      args: rest,
      options: {
        yes: { type: "boolean", short: "y", default: false },
        mcp: { type: "string" },
        harness: { type: "string" },
      },
    });
    if (values.harness !== undefined && !SHIPPED_HARNESSES.includes(values.harness)) {
      commandUsage("init", `--harness must be one of ${SHIPPED_HARNESSES.join(", ")}, got "${values.harness}"`);
    }
    const code = await runInit({
      yes: values.yes,
      mcp: (values.mcp as McpTarget | undefined) ?? null,
      harness: values.harness ?? null,
      entryFileUrl: import.meta.url,
      registerMcp: async (target) => {
        // Claude Desktop needs no agent CLI (#490); mcpRegister refuses claude-code without one.
        const app = await bootstrap(import.meta.url, { role: "cli", allowNoHarness: true });
        try {
          // init --yes, or the user just picked the target: no second confirmation.
          return await mcpRegister(app, target, false, true);
        } finally {
          app.close();
        }
      },
      firstRun: async (usable) => {
        const app = await bootstrap(import.meta.url, { role: "cli" });
        const prompter = stdinPrompter();
        try {
          return await runFirstRun(
            app,
            { askToStart: true, usable, harness: values.harness ?? null, askHarness: process.stdin.isTTY === true },
            prompter,
          );
        } finally {
          prompter.close();
          app.close();
        }
      },
    });
    process.exit(code);
  }

  // Each command opens the config and database once its arguments are checked, so a wrong
  // invocation is named (exit 2) before any config load, with or without a config.
  let opened: Awaited<ReturnType<typeof bootstrap>> | null = null;
  const open = async () => {
    opened ??= await bootstrap(import.meta.url, {
      role: command === "serve" ? "serve" : "cli",
      // mcp register starts no run: Claude Desktop needs no agent CLI (#490).
      allowNoHarness: command === "mcp",
    });
    return opened;
  };
  const done = (code = 0) => {
    opened?.close();
    process.exit(code);
  };

  switch (command) {
    case "install-service": {
      const { values } = parseArgs({
        args: rest,
        options: {
          print: { type: "boolean", default: false },
          "keep-awake": { type: "boolean", default: false },
          "no-keep-awake": { type: "boolean", default: false },
        },
      });
      if (values["keep-awake"] && values["no-keep-awake"]) {
        commandUsage("install-service", "--keep-awake and --no-keep-awake exclude each other");
      }
      const app = await open();
      const target = {
        ...serviceTarget(app.executor?.binary ?? null, app.config.dataDir, app.config.configDir, app.config.dataSource),
        // Every registered harness's binary, not only Claude Code's (#490): without Claude Code,
        // serve would otherwise not find a Codex or Copilot outside the unit's PATH and crash-loop.
        copilotBin: app.harnesses.get("copilot")?.binary ?? null,
        codexBin: app.harnesses.get("codex")?.binary ?? null,
        cursorBin: app.harnesses.get(CURSOR_HARNESS)?.binary ?? null,
        // macOS only, default on: serve runs under caffeinate -i -s
        keepAwake: !values["no-keep-awake"],
      };
      if (values.print) {
        const unit = renderService(target);
        process.stderr.write(`# ${unit.unitPath}\n`);
        process.stdout.write(unit.content);
        process.stderr.write(`\n# install: ${unit.installCommands.join(" && ")}\n`);
        return done();
      }
      const { unit, ran } = installService(target);
      const status = serviceStatus(process.platform);
      print(
        {
          installed: true as const,
          platform: unit.platform,
          label: unit.label,
          unitPath: unit.unitPath,
          logPath: target.logPath,
          keepAwake: unit.keepAwake,
          ran,
          status,
          notes: unit.notes,
        },
        renderServiceInstalled,
      );
      return done(status.running === false ? 1 : 0);
    }
    case "uninstall-service": {
      // Takes no option (#545): `--print` or `--dry-run` must not remove the service unread.
      parseArgs({ args: rest, options: {} });
      // Needs no config: removing the unit works after the config is gone.
      const r = uninstallService(process.platform);
      print({ uninstalled: true as const, ...r }, renderServiceUninstalled);
      return done();
    }
    case "mcp": {
      const [sub, ...args] = rest;
      if (sub !== "register") {
        commandUsage("mcp", sub ? `unknown mcp subcommand: ${sub}` : "mcp needs a subcommand: register or status");
      }
      const { values } = parseArgs({
        args,
        options: {
          target: { type: "string" },
          "dry-run": { type: "boolean", default: false },
          yes: { type: "boolean", default: false },
        },
      });
      const target = values.target as McpTarget | undefined;
      if (!target || !MCP_TARGETS.includes(target)) {
        throw new Error(`mcp register needs --target ${MCP_TARGETS.join(" or ")}`);
      }
      const app = await open();
      return done(await mcpRegister(app, target, values["dry-run"], values.yes));
    }
    case "agents": {
      const [sub, ...args] = rest;
      if (sub === "create") {
        const { id, fields, force, colour } = parseAgentCreate(args);
        const app = await open();
        const config = app.config;
        const existing = assertAgentIdFree(config, id, force, "--force", null);
        // --force keeps the colour the agent was shown with (unless --colour is given): never re-rolled.
        const previous = existing ? markColours(app.runs.colours, config).agents.get(id) : undefined;
        const agent = createAgentFromFields(
          "own",
          fields,
          config,
          () => app.runs.reloadConfig(),
          app.harnesses.lookup,
          agentCreateFlag,
        );
        const mark = colourNewAgent(app.runs.colours, app.runs.reloadConfig(), id, { colour, previous });
        const { systemPrompt: _p, ...rest } = agent;
        const shown = { ...rest, colour: mark.colour, projectColour: mark.ground };
        // Human: the acknowledgement on stdout says it. --json: on stderr, stdout stays the object.
        if (jsonOutput) {
          process.stderr.write(
            `agent "${id}" written to ${agent.sourcePath}\nnext: duskfleet run --project <id or path> --agent ${id} -- "<task>"\n`,
          );
        }
        print({ created: true, overrode: existing?.source ?? null, agent: shown }, renderAgentCreated);
        // What a Codex agent's codex_network / env_passthrough grant (#488): on stderr, never a refusal.
        for (const w of harnessGrantWarnings(agent)) process.stderr.write(`warning: ${w}\n`);
        return done();
      }
      if (sub) commandUsage("agents", `unknown agents subcommand: ${sub}`);
      const app = await open();
      // Each agent's colour and its project's (issue #638): stored, or the default on read.
      const marks = markColours(app.runs.colours, app.config);
      // A link that leaves description / model out lists the project agent's (issue #459).
      const agents = [...app.config.agents.values()].map(({ systemPrompt: _p, ...a }) => {
        const mark = marks.agents.get(a.id);
        const effective = effectiveAgentFields(
          a,
          linkProjectPath(a, app.config.projects),
          linkFolder(a, app.harnesses.lookup),
        );
        return {
          ...a,
          description: effective.description,
          descriptionSource: effective.descriptionSource,
          ...(effective.model !== null ? { model: effective.model } : {}),
          modelSource: effective.modelSource,
          harness: harnessOf(a),
          colour: mark?.colour ?? null,
          projectColour: mark?.ground ?? null,
        };
      });
      // Human: the empty state is on stdout. --json: the hint on stderr, stdout stays `[]`.
      // The hint names a harness this process registered (#557): no Claude model without Claude Code.
      const registered = app.harnesses.names();
      if (agents.length === 0 && jsonOutput) {
        process.stderr.write(
          `no agents yet: Duskfleet ships none. Create your first one with\n  ${agentCreateCommand(registered)}\n`,
        );
      }
      // Agent files that do not load: after the table; --json keeps stdout the array, so on stderr.
      const skipped = app.config.skippedAgents ?? [];
      if (jsonOutput) for (const s of skipped) process.stderr.write(`${skippedAgentLine(s)}\n`);
      print(agents, (value, opts) => renderAgents(value, opts, skipped, registered));
      return done();
    }
    case "projects": {
      const app = await open();
      const agents = [...app.config.agents.values()];
      print(
        { allowedProjectRoots: app.config.allowedProjectRoots, projects: [...app.config.projects.values()] },
        (value, opts) => renderProjects(value, agents, opts),
      );
      return done();
    }
    case "doctor": {
      const { values: doctorFlags } = parseArgs({
        args: rest,
        options: { probe: { type: "boolean", default: false } },
      });
      const app = await open();
      let version: string | null = null;
      let error: string | null = null;
      // Claude Code not found while another agent CLI is (#489): optional, not an error, and out of
      // the exit code (bootstrap throws when no CLI at all is found).
      const claudeOptional = app.executor ? null : (app.claudeMissing ?? "Claude Code binary not found");
      if (app.executor) {
        try {
          version = await app.executor.version();
        } catch (err) {
          error = String(err);
        }
      }
      const service = serviceStatus(process.platform);
      const lease = app.scheduler.status().lease;
      const leaseLive = lease ? new Date(lease.expiresAt).getTime() > Date.now() : false;
      const holder = lease && leaseLive ? parseHolder(lease.holder) : null;
      const scheduler = {
        enabled: app.config.scheduler.enabled,
        ticking: leaseLive,
        holder: holder ? { role: holder.role, host: holder.host, pid: holder.pid, expiresAt: lease!.expiresAt } : null,
        service,
        // macOS: whether the service wraps serve in caffeinate, and when the Mac sleeps otherwise.
        keepAwake: process.platform === "darwin" ? keepAwakeStatus() : null,
        advice: !app.config.scheduler.enabled
          ? "scheduler.enabled is false in duskfleet.yaml: nothing fires"
          : service.running
            ? null
            : service.advice
              ? `${service.detail}: install-service cannot work here. ${service.advice}`
              : service.supported
                ? `schedules fire only while an MCP host keeps the server alive${leaseLive ? "" : " (nothing is ticking right now)"}; run "duskfleet install-service" to run them unattended`
                : service.detail,
        // One schedule per agent: create / update refuse a second one, but older databases may hold some.
        duplicateSchedules: app.scheduler.duplicateAgents().map((d) => ({
          agentId: d.agentId,
          schedules: d.schedules.map((s) => ({ id: s.id, name: s.name })),
          warning: `agent "${d.agentId}" has ${d.schedules.length} schedules; one schedule per agent, delete all but one (dashboard Schedules page or the delete_schedule MCP tool)`,
        })),
      };
      // Opt-in live run: the only part of doctor that costs money, so say so before spending it.
      let probe: ProbeReport | null = null;
      if (doctorFlags.probe && !app.executor) {
        process.stderr.write(
          "doctor --probe skipped: the probe runs Claude Code, which is not installed (nothing was spent)\n",
        );
        probe = probeNotRun(
          "skipped",
          "Claude Code not installed",
          "the probe runs a Claude Code session; install Claude Code to probe it",
        );
      } else if (doctorFlags.probe && error) {
        process.stderr.write("doctor --probe skipped: claude --version failed, fix that first (nothing was spent)\n");
        probe = probeNotRun(
          "skipped",
          "claude --version failed",
          "the probe did not run because claude --version failed; fix the binary (see error) and probe again",
        );
      } else if (doctorFlags.probe) {
        process.stderr.write(`${PROBE_COST_NOTE}...\n`);
        try {
          probe = await runProbe(app.executor!, app.config.claude);
          // Ctrl-C / kill: the paid child is cancelled and the temp dir gone; no report.
          if (probe.outcome === "interrupted") return done(130);
        } catch (err) {
          probe = probeNotRun(
            "error",
            String(err),
            "the probe could not run (see probe.error); this is a local problem, not a Claude result",
          );
        }
      }
      const report: DoctorReport = {
        node: process.version,
        claudeBinary: app.executor?.binary ?? "claude",
        claudeVersion: version,
        // What the claude lookup and every run use; defaulted = the inherited PATH was missing or
        // minimal (GUI-launched host) and the usual install directories were put in front.
        path: effectivePath(process.env["PATH"]),
        pathDefaulted: pathDefaulted(process.env["PATH"]),
        error,
        claudeOptional,
        configDir: app.config.configDir,
        // env (DUSKFLEET_CONFIG) > repo (config/ found walking up) > user (user-level directory)
        configSource: app.location.source,
        configLookup: app.location.lookup,
        dataDir: app.config.dataDir,
        // env (DUSKFLEET_DATA) > config (data_dir, or ../data next to a repo config) > user
        dataSource: app.config.dataSource,
        agents: [...app.config.agents.keys()],
        // Agent files the loader skipped (#462): the rest of the config loaded without them.
        skippedAgents: (app.config.skippedAgents ?? []).map((s) => ({
          id: s.id,
          source: s.source,
          sourcePath: s.sourcePath,
          error: s.error,
          advice: skippedAgentLine(s),
        })),
        // Links whose own model differs from the project agent's: the Duskfleet value wins.
        linkModelOverrides: linkModelOverrides(app.config.agents.values(), app.config.projects),
        scheduler,
        // Claude Code's native sandbox on this host, and the agents that need it (sandbox: true).
        sandbox: sandboxReport(
          sandboxSupport(),
          [...app.config.agents.values()].filter((a) => a.sandbox).map((a) => a.id),
        ),
        // One line per registered harness (binary, version or why it is missing) and the agents on
        // a harness nobody registered. The claude version above is reused, not asked twice.
        harnesses: await harnessReport(app, { version, error }),
        // Named accounts (#481): harness, where the credentials come from, whether that place exists.
        accounts: accountsReport(app.config, app.harnesses.lookup, existsSync),
        // Link agents: allowed_tools entries the project agent's tools: does not declare (advice only).
        linkTools: linkToolsReport(
          [...app.config.agents.values()]
            .filter((a) => a.claudeAgent)
            .map((a) => ({
              agentId: a.id,
              check: linkToolCheck(
                { claude_agent: a.claudeAgent, allowed_tools: a.allowedTools },
                linkProjectPath(a, app.config.projects),
                linkFolder(a, app.harnesses.lookup),
              ),
            })),
        ),
        // Runs of this UTC month that ended without a cost, per budget: under unpriced_policy count
        // each stands in at the cap it started with (runs.max_budget_usd, else the agent's or the default cap).
        unpricedRuns: app.runs.unpricedRunsByBudget().map(({ budget, runs }) => ({
          budget: budgetLabel(budget),
          budgetId: budget.id,
          unpricedPolicy: budget.unpricedPolicy,
          state: budget.state,
          spentUsd: budget.spentUsd,
          countedUsd: budget.countedUsd,
          amountUsd: budget.amountUsd,
          runs: runs.map((r) => ({ id: r.id, agentId: r.agentId, standInUsd: r.standInUsd })),
          advice:
            budget.unpricedPolicy === "allow"
              ? `unpriced_policy is allow: these ${runs.length} run(s) do not count`
              : `${runs.length} run(s) without a recorded cost count against the ${budgetLabel(budget)} budget, each at the cap it ran with (max_budget_usd, else claude.default_max_budget_usd); set unpriced_policy: allow on the budget to ignore them`,
        })),
        // Rows whose owning process was gone, failed by this process's startup sweep: `running`
        // ones (orphans) and `pending` ones (the process died between the insert and the spawn).
        orphans: {
          recovered: app.recoveredAtStartup.map((run) => ({
            id: run.id,
            agentId: run.agentId,
            was: run.status,
            owner: run.owner,
            createdAt: run.createdAt,
          })),
          advice: app.recoveredAtStartup.length
            ? `marked ${app.recoveredAtStartup.length} run(s) failed with the orphaned error: their owning process is gone`
            : null,
        },
        // MCP hosts with a duskfleet entry, and those that open another database (issue #477).
        mcpHosts: mcpHostsSummary(mcpHostsReport(app.config)),
        ...(doctorFlags.probe ? { probe } : {}),
      };
      print(report, renderDoctor);
      return done(error || (probe && !probe.ok) ? 1 : 0);
    }
    case "run": {
      // --no-wait was removed (#541): the CLI's shutdown killed the run as it exited. Name the
      // replacement instead of parseArgs' generic "unknown option".
      const dashDash = rest.indexOf("--");
      const flags = dashDash === -1 ? rest : rest.slice(0, dashDash);
      if (flags.some((arg) => arg === "--no-wait" || arg.startsWith("--no-wait="))) {
        commandUsage(
          "run",
          "--no-wait was removed: a run lives only as long as the CLI that started it. To fire an agent from a script or a git hook, give it a schedule and call `duskfleet schedules run-now <id or name>`",
        );
      }
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          project: { type: "string", short: "p" },
          "project-id": { type: "string" },
          agent: { type: "string", short: "a" },
          model: { type: "string", short: "m" },
          effort: { type: "string" },
          title: { type: "string" },
          full: { type: "boolean", default: false },
          first: { type: "boolean", default: false },
          harness: { type: "string" },
        },
      });
      if (values.harness !== undefined && !values.first) {
        throw new Error("--harness belongs to run --first (or agents create); a run uses its agent's harness");
      }
      if (values.first) {
        // The guided first run of init, again: fixed agent, model and prompt (first-run.ts).
        if (
          positionals.length ||
          values.agent ||
          values.model ||
          values.effort !== undefined ||
          values.title !== undefined ||
          values["project-id"] ||
          values.full
        ) {
          throw new Error(
            "run --first takes only --project <absolute path> and --harness <name>; agent, model and prompt are fixed",
          );
        }
        const app = await open();
        // --json (#571): stdout is the ended run's JSON, as `run --json` prints it; every human
        // line and question of the step goes to stderr.
        const prompter = stdinPrompter(jsonOutput ? process.stderr : process.stdout);
        try {
          return done(
            await runFirstRun(
              app,
              {
                askToStart: false,
                projectPath: values.project,
                harness: values.harness ?? null,
                askHarness: process.stdin.isTTY === true,
                onRunEnded: jsonOutput ? (run) => print(trimmedRun(run)) : undefined,
              },
              prompter,
            ),
          );
        } finally {
          prompter.close();
        }
      }
      const prompt = positionals.join(" ").trim();
      if (!prompt) commandUsage("run", 'run needs a prompt after --: run --project <id or path> -- "<prompt>"');
      if (!values.project && !values["project-id"]) {
        commandUsage("run", "run needs a project: --project <id or path>");
      }

      const app = await open();
      const input: Parameters<typeof app.runs.startRun>[0] = { prompt };
      // --project takes a registered id or a path, relative ones resolved from the shell directory
      // (core decides id vs path); --project-id is the explicit form.
      if (values.project) input.projectPath = resolveCliProject(values.project, (id) => app.config.projects.has(id));
      if (values["project-id"]) input.projectId = values["project-id"];
      if (values.agent) input.agentId = values.agent;
      if (values.model) input.model = values.model;
      if (values.effort !== undefined) {
        // Checked again by startRun (with the harness's capability); here for a usage error first.
        if (!(EFFORT_LEVELS as readonly string[]).includes(values.effort))
          commandUsage("run", `--effort must be one of ${EFFORT_LEVELS.join(", ")}, got "${values.effort}"`);
        input.effort = values.effort as EffortLevel;
      }
      if (values.title !== undefined) input.title = values.title;

      // Ctrl-C / SIGTERM / SIGHUP cancel the run and wait for its child (#611); the record is
      // printed as usual (status cancelled) and the exit code is the signal's (130 for Ctrl-C).
      // Installed before startRun: a signal while the child is being spawned cancels it once started.
      const guard = guardRunInterrupt(app.runs);
      let run: Awaited<ReturnType<typeof app.runs.startRun>>;
      try {
        run = await app.runs.startRun(input);
      } catch (err) {
        guard.dispose();
        throw err;
      }
      // Codex and Cursor pick a fresh session's id themselves: no session shown until the run has it (#554).
      const session = startedSessionId(run, app.harnesses.lookup);
      process.stderr.write(`run ${run.id} started${session ? ` (session ${session})` : ""}\nlog: ${run.logPath}\n`);
      const waited = await guard.wait(run.id, 24 * 60 * 60 * 1000);
      run = waited.run;
      // --full implies JSON: the untrimmed record. --json: the trimmed one, and for a run that did
      // not end clean the cause and fix first, on stderr, as before. Else the human result on stdout.
      if (values.full || jsonOutput) {
        const report = runReportLines(run);
        if (report) process.stderr.write(`${report.join("\n")}\n`);
        jsonOutput = true;
        print(values.full ? run : trimmedRun(run));
      } else {
        print(run, renderRunResult);
      }
      if (waited.interrupted) return done(signalExitCode(waited.interrupted));
      return done(run.status === "completed" ? 0 : 1);
    }
    case "runs": {
      const { values } = parseArgs({
        args: rest,
        options: { status: { type: "string" }, limit: { type: "string" }, agent: { type: "string" } },
      });
      if (values.status && !(RUN_STATUSES as readonly string[]).includes(values.status)) {
        commandUsage("runs", `unknown status "${values.status}": one of ${RUN_STATUSES.join(", ")}`);
      }
      // Whole numbers from 1 only: anything else used to reach SQLite as `LIMIT ?` (#529).
      if (values.limit !== undefined && !/^\s*[1-9]\d*\s*$/.test(values.limit)) {
        commandUsage("runs", `--limit must be a whole number from 1, got "${values.limit}"`);
      }
      const app = await open();
      const filter: Parameters<typeof app.runs.listRuns>[0] = {};
      if (values.status) filter.status = values.status as RunStatus;
      if (values.limit) filter.limit = Number(values.limit);
      if (values.agent) filter.agentId = values.agent;
      const runs = app.runs.listRuns(filter);
      const narrowed = [
        values.status ? `status=${values.status}` : "",
        values.agent ? `agent=${values.agent}` : "",
        values.limit ? `limit=${values.limit}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      // Human: the total is the footer of the table. --json: on stderr, so stdout stays the array scripts parse.
      print(runs.map(summarizeRun), (summaries, opts) => renderRuns(summaries, opts, narrowed || undefined));
      if (jsonOutput && runs.length > 0) process.stderr.write(`${costTotalsLine(costTotals(runs))}\n`);
      return done();
    }
    case "schedules": {
      const [sub, target] = rest;
      if (sub === "run-now") {
        if (!target) commandUsage("schedules", "schedules run-now needs a schedule id or name");
        const app = await open();
        // Only stamps run_requested_at: the lease holder (normally the service) fires the
        // schedule on its next tick. Nothing is spawned here, so this is the command to call
        // from a git hook or any script that must return at once (a `run` lives only as long as
        // the CLI that started it).
        const schedule = app.scheduler.requestRun(target);
        if (!schedule) {
          process.stderr.write(`schedule not found: ${target}\n`);
          return done(1);
        }
        const { lease, pause } = app.scheduler.status();
        const leaseLive = lease ? new Date(lease.expiresAt).getTime() > Date.now() : false;
        const ticker = leaseLive ? { holder: lease!.holder, tickSeconds: app.config.scheduler.tickSeconds } : null;
        // Human: the confirmation line is the output. --json: it stays on stderr, stdout is the row.
        // A pause_scheduler in force holds run-now requests too: say so, never "within 30s" (#570).
        if (jsonOutput) {
          process.stderr.write(
            `${scheduleRequestedLine(schedule, ticker, { color: false, width: Number.POSITIVE_INFINITY }, pause)}\n`,
          );
        }
        print(schedule, (s, opts) => renderScheduleRequested(s, ticker, opts, pause));
        return done();
      }
      if (sub) commandUsage("schedules", `unknown schedules subcommand: ${sub}`);
      const app = await open();
      print({ scheduler: app.scheduler.status(), schedules: app.scheduler.listWithLastRun() }, renderSchedules);
      return done();
    }
    case "budgets": {
      const [sub, ...args] = rest;
      if (sub === "set") {
        const { values, positionals } = parseArgs({
          args,
          allowPositionals: true,
          options: {
            amount: { type: "string" },
            warn: { type: "string" },
            "no-hard-stop": { type: "boolean", default: false },
            unpriced: { type: "string" },
          },
        });
        const [scope, scopeId] = positionals;
        if (!scope) commandUsage("budgets", "budgets set needs a scope: global, agent <id> or project <id>");
        if (!values.amount) commandUsage("budgets", "budgets set needs --amount <usd>");
        const app = await open();
        const input: BudgetInput = { scope: scope as BudgetInput["scope"], amountUsd: Number(values.amount) };
        if (scopeId) input.scopeId = scopeId;
        if (values.warn) input.warnPercent = Number(values.warn);
        if (values["no-hard-stop"]) input.hardStop = false;
        if (values.unpriced) input.unpricedPolicy = values.unpriced as NonNullable<BudgetInput["unpricedPolicy"]>;
        print(app.runs.setBudget(input), renderBudgetSet);
        return done();
      }
      if (sub === "delete") {
        const id = args[0];
        if (!id) commandUsage("budgets", "budgets delete needs a budget id");
        const app = await open();
        if (!app.runs.deleteBudget(id)) {
          process.stderr.write(`budget not found: ${id}\n`);
          return done(1);
        }
        print({ deleted: true }, () => [`budget ${id} deleted`]);
        return done();
      }
      if (sub) commandUsage("budgets", `unknown budgets subcommand: ${sub}`);
      const app = await open();
      print(app.runs.budgetStatuses(), renderBudgets);
      return done();
    }
    case "serve": {
      // Keeps the scheduler ticking without any MCP host. Safe next to the MCP server:
      // only the lease holder fires. Stop with SIGINT/SIGTERM.
      const app = await open();
      app.scheduler.start();
      process.stderr.write(
        `duskfleet serve: scheduler ticking every ${app.config.scheduler.tickSeconds}s (holder ${app.scheduler.status().holder}); Ctrl-C to stop\n`,
      );
      const sleepWarning = serveSleepWarning(process.platform, process.ppid);
      if (sleepWarning) process.stderr.write(`${sleepWarning}\n`);
      // The scheduler's own interval is unref'd (it must not keep the MCP server alive) and a
      // pending promise does not hold the event loop either, so without a ref'd handle this
      // process exited with 0 right after its first tick and launchd restarted it every 10 s
      // (it never held the lease long enough to fire anything). This handle is what keeps
      // `serve` alive until SIGINT/SIGTERM.
      const keepAlive = setInterval(() => {}, 60_000);
      const stop = () => {
        clearInterval(keepAlive);
        app.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      await new Promise(() => {}); // run forever
      return;
    }
    case "run-info": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { events: { type: "boolean", default: false } },
      });
      const given = positionals[0];
      if (!given) commandUsage("run-info", "run-info needs a run id");
      const app = await open();
      // Lists show the first 8 characters of an id: a unique prefix names the run too.
      let run = app.runs.getRun(given);
      if (!run) {
        const matches = app.runs.runIdsWithPrefix(given);
        if (matches.length > 1) {
          process.stderr.write(`run id prefix is ambiguous: ${given} (give more characters)\n`);
          return done(1);
        }
        run = matches[0] ? app.runs.getRun(matches[0]) : null;
      }
      if (!run) {
        process.stderr.write(`run not found: ${given}\n`);
        return done(1);
      }
      const id = run.id;
      const def = app.config.agents.get(run.agentId);
      const subagents = app.runs.agents(id).map((s) => subagentView(s)); // same names as get_run
      const diff = app.runs.diff(id); // same field as get_run
      const artifacts = app.runs.artifacts(id).map(({ kind, value, source }) => ({ kind, value, source })); // same field as get_run
      const costLabel = runCostLabel(run.billingType); // same field as get_run
      const label = runLabel(run); // same field as get_run
      const projectAgentChange = app.runs.projectAgentChange(run); // same field as get_run
      const events = values.events ? app.runs.events(id) : undefined;
      // The renderer reads the same pieces the JSON flattens into one object.
      print(
        events
          ? { ...run, label, costLabel, projectAgentChange, diff, artifacts, subagents, events }
          : { ...run, label, costLabel, projectAgentChange, diff, artifacts, subagents },
        (_v, opts) =>
          renderRunInfo(
            {
              run,
              label,
              costLabel,
              projectAgentChange,
              diff,
              artifacts,
              subagents,
              agent: def ? { kind: agentKind(def), source: def.source } : null,
              ...(events ? { events } : {}),
            },
            opts,
          ),
      );
      return done();
    }
    case "repair-subagents": {
      // One-shot backfill of subagent rows recorded by an older parser, from each finished run's log.
      const app = await open();
      print(await app.runs.repairSubagents());
      return done();
    }
    default:
      usage();
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
  if (err instanceof ConfigNotFoundError) process.stderr.write(`${INIT_HINT}\n`);
  process.exit(1);
});
