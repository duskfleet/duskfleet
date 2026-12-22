/**
 * `duskfleet doctor` for a human (DS-33): a `doctor · n warnings · n errors` header, then one check
 * per line (glyph, a 16-column name, the value) in a fixed order: node, claude, PATH, config, data,
 * agents, scheduler, schedules, unpriced runs, orphans, sandbox, harnesses, accounts (only when some are
 * defined or named), link tools (only with link
 * agents), probe. Advice lines are indented under their
 * check. A missing binary is the only error. Pure: the exit code stays the CLI's business.
 */
import {
  type AgentDefinition,
  accountRefusal,
  type BudgetState,
  type ConfigSource,
  type DataSource,
  type DuskFleetConfig,
  type EndpointProbe,
  effectiveAgentFields,
  endpointModels,
  type HarnessLookup,
  linkFolder,
  linkProjectPath,
  probeEndpoint,
  type SandboxSupport,
} from "@duskfleet/core";
import type { ProbeReport } from "../probe.js";
import type { KeepAwakeStatus, ServiceStatus } from "../service.js";
import { agentCreateCommand } from "./agents.js";
import { fmtCents, fmtCost, fmtDuration, jsonLine, oneLine, type RenderOpts } from "./primitives.js";
import { GLYPH, paint } from "./theme.js";

export interface DoctorReport {
  node: string;
  claudeBinary: string;
  claudeVersion: string | null;
  path: string;
  pathDefaulted: boolean;
  error: string | null;
  /**
   * Claude Code was not found but another agent CLI is registered (#489): the lookup error, shown
   * as optional, never an error nor in the exit code. Null (or absent in older reports) otherwise.
   */
  claudeOptional?: string | null;
  configDir: string;
  configSource: ConfigSource;
  configLookup: { env: string | null; repo: string | null; user: string };
  dataDir: string;
  dataSource: DataSource;
  agents: string[];
  /** Agent files that do not load: their ids are unavailable (absent in reports built before #462). */
  skippedAgents?: { id: string; source: string; sourcePath: string; error: string; advice: string }[];
  /** Links whose own `model` differs from their project agent's (issue #459); absent in older reports. */
  linkModelOverrides?: LinkModelOverride[];
  scheduler: {
    enabled: boolean;
    ticking: boolean;
    holder: { role: string; host: string; pid: number | null; expiresAt: string } | null;
    service: ServiceStatus;
    keepAwake: KeepAwakeStatus | null;
    advice: string | null;
    duplicateSchedules: { agentId: string; schedules: { id: string; name: string }[]; warning: string }[];
  };
  unpricedRuns: {
    budget: string;
    budgetId: string;
    unpricedPolicy: string;
    state: BudgetState;
    spentUsd: number;
    countedUsd: number;
    amountUsd: number;
    runs: { id: string; agentId: string; standInUsd: number | null }[];
    advice: string;
  }[];
  orphans: {
    recovered: { id: string; agentId: string; was: string; owner: string | null; createdAt: string }[];
    advice: string | null;
  };
  /** Claude Code's native sandbox on this host (absent in reports built before it existed). */
  sandbox?: SandboxReport;
  /** One entry per registered harness (issue #445); absent in reports built before it existed. */
  harnesses?: HarnessReport;
  /** Named accounts (issue #481); absent in reports built before it existed. */
  accounts?: AccountsReport;
  /** Link agents whose allowed_tools name tools the project agent does not declare (issue #458). */
  linkTools?: LinkToolsReport;
  /** MCP hosts with a duskfleet entry, and one warning per host on another database (issue #477). */
  mcpHosts?: { registered: string[]; warnings: string[] };
  probe?: ProbeReport | null;
}

export interface LinkToolsReport {
  /** Link agents whose project agent was found and checked. */
  checked: string[];
  /** One entry per checked link with missing tools, or whose check was skipped. */
  gaps: { agentId: string; projectAgentFile: string; missing: string[]; skipped: string | null; advice: string }[];
}

/** The doctor's link tools entry, from each link's `linkToolCheck` (null entries = not checked). */
export function linkToolsReport(
  checks: { agentId: string; check: { file: string; missing: string[]; skipped: string | null } | null }[],
): LinkToolsReport {
  const checked = checks.filter((c) => c.check !== null);
  return {
    checked: checked.map((c) => c.agentId),
    gaps: checked.flatMap(({ agentId, check }) => {
      if (!check || (!check.skipped && check.missing.length === 0)) return [];
      const advice = check.skipped
        ? `agent ${agentId}: allowed_tools not checked against ${check.file}: ${check.skipped}`
        : `agent ${agentId}: allowed_tools ${check.missing.join(", ")} not in the tools: of ${check.file}: its runs will not have ${check.missing.length === 1 ? "it" : "them"}`;
      return [{ agentId, projectAgentFile: check.file, missing: check.missing, skipped: check.skipped, advice }];
    }),
  };
}

function linkToolsCheck(l: LinkToolsReport): Check | null {
  if (l.checked.length === 0) return null;
  const value = `${l.checked.length} link agent(s)`;
  return l.gaps.length
    ? warn(
        "link tools",
        `${value}, ${l.gaps.length} with allowed_tools the project agent does not declare`,
        l.gaps.map((g) => g.advice),
      )
    : ok("link tools", `${value}, allowed_tools all declared by the project agent`);
}

export interface LinkModelOverride {
  agentId: string;
  claudeAgent: string;
  model: string;
  projectAgentModel: string;
  advice: string;
}

/**
 * A link whose Duskfleet file sets a `model` other than its project agent's `model:`: the run
 * passes `--model`, so the Duskfleet value wins. Not an error (it is a way to run a project agent
 * on a cheaper model), but the two copies disagree, so `doctor` says which one runs.
 */
export function linkModelOverrides(
  agents: Iterable<Pick<AgentDefinition, "id" | "model" | "claudeAgent" | "project" | "description" | "harness">>,
  projects: ReadonlyMap<string, { path: string }>,
): LinkModelOverride[] {
  const out: LinkModelOverride[] = [];
  for (const a of agents) {
    if (!a.claudeAgent || a.model === undefined) continue;
    const { projectAgentModel } = effectiveAgentFields(a, linkProjectPath(a, projects), linkFolder(a));
    if (projectAgentModel === null || projectAgentModel === a.model) continue;
    out.push({
      agentId: a.id,
      claudeAgent: a.claudeAgent,
      model: a.model,
      projectAgentModel,
      advice: `link ${a.id} sets model: ${a.model}, its project agent ${a.claudeAgent} says ${projectAgentModel}: runs use ${a.model} (the Duskfleet value wins)`,
    });
  }
  return out;
}

export interface SandboxReport {
  available: boolean;
  detail: string;
  /** Agents with `sandbox: true`: refused on this host when the sandbox is not available. */
  agents: string[];
  advice: string | null;
}

/** The doctor's sandbox entry from `sandboxSupport()` and the ids of the `sandbox: true` agents. */
export function sandboxReport(support: Pick<SandboxSupport, "available" | "detail">, agents: string[]): SandboxReport {
  return {
    available: support.available,
    detail: support.detail,
    agents,
    advice:
      !support.available && agents.length > 0
        ? `${agents.join(", ")} set${agents.length === 1 ? "s" : ""} sandbox: true: every run of ${agents.length === 1 ? "it" : "them"} is refused on this host`
        : null,
  };
}

export interface HarnessReport {
  registered: {
    name: string;
    binary: string;
    version: string | null;
    /** Why the version could not be read (binary missing, ...); null when it was. */
    error: string | null;
    /** Agents that run on this harness. */
    agents: string[];
  }[];
  /** Agents whose `harness:` names no registered executor: every run of them is refused. */
  unknown: { agentId: string; harness: string }[];
  /** Harnesses Duskfleet ships whose CLI was not found (`copilot` without a binary); absent in older reports. */
  notInstalled?: string[];
  /** Agents with `codex_network: true` (#488): their runs reach every host; absent in older reports. */
  networked?: string[];
}

/**
 * A harness whose binary is missing is a problem only when an agent uses it; an agent on a harness
 * nobody registered is always one. The Claude binary keeps its own check (an error when missing).
 */
function harnessCheck(h: HarnessReport): Check {
  const notInstalled = h.notInstalled ?? [];
  const value = [
    ...h.registered.map((r) => `${r.name} ${r.error ? "missing" : (r.version ?? "version unknown")}`),
    ...notInstalled.map((name) => `${name} not installed`),
  ].join(" · ");
  const advice = [
    ...h.registered
      .filter((r) => r.error && r.agents.length)
      .map((r) => `${r.name} (${r.binary}) is not usable, but ${r.agents.join(", ")} run on it: ${oneLine(r.error!)}`),
    ...h.unknown.map((u) =>
      notInstalled.includes(u.harness)
        ? `agent ${u.agentId} sets harness: ${u.harness}, whose CLI is not installed (set ${u.harness}.binary in duskfleet.yaml or put it on PATH): its runs are refused`
        : `agent ${u.agentId} sets harness: ${u.harness}, which is not registered: its runs are refused`,
    ),
  ];
  // Not a problem to fix, a grant to keep in view: an ok check still shows it.
  const networked = h.networked ?? [];
  const grant = networked.length
    ? [
        `codex_network: ${networked.join(", ")}: every host, with the credentials of the user who runs Duskfleet (gh login, SSH keys); see docs/security.md`,
      ]
    : [];
  return advice.length ? warn("harnesses", value, [...advice, ...grant]) : ok("harnesses", value, grant);
}

/** `accounts:` of duskfleet.yaml (issue #481): where each one's credentials come from, never a value. */
export interface AccountsReport {
  accounts: {
    id: string;
    harness: string;
    /** `default login`, `home <dir> (<VAR>)`, `env <NAMES>`, joined with ` · `. */
    credentials: string;
    /** The login directory (absolute), null for the CLI's default one. */
    home: string | null;
    /** Whether `home` exists; null without a home. */
    homeExists: boolean | null;
    /** The `env` names and whether this process has each (the value is never read out). */
    env: { name: string; set: boolean }[];
    agents: string[];
    /**
     * An endpoint account (`base_url`, issue #667): the server, whether it answered, and the models
     * its agents name that it does not have. Null for any other account.
     */
    endpoint: {
      baseUrl: string;
      up: boolean;
      version: string | null;
      error: string | null;
      /** Agents' models the server does not list (`/api/tags`); empty when it is down. */
      missingModels: { agentId: string; model: string }[];
    } | null;
  }[];
  /** Agents whose `account:` is refused (`accountRefusal`): every run of them is refused. */
  refused: { agentId: string; reason: string }[];
}

/** What `probeEndpointAccounts` found for one endpoint account. */
export interface EndpointStatus {
  up: boolean;
  version: string | null;
  error: string | null;
  /** The models the server lists; null when it did not answer. */
  models: string[] | null;
}

/**
 * Probes every endpoint account's server (issue #667): `/api/version`, then `/api/tags` when it
 * answers. No model call, never throws. `probe` / `models` are injected for tests.
 */
export async function probeEndpointAccounts(
  config: Pick<DuskFleetConfig, "accounts">,
  probe: (baseUrl: string) => Promise<EndpointProbe> = probeEndpoint,
  models: (baseUrl: string) => Promise<string[] | null> = endpointModels,
): Promise<Map<string, EndpointStatus>> {
  const out = new Map<string, EndpointStatus>();
  for (const a of config.accounts?.values() ?? []) {
    if (!a.baseUrl) continue;
    const p = await probe(a.baseUrl);
    out.set(a.id, { ...p, models: p.up ? await models(a.baseUrl) : null });
  }
  return out;
}

/**
 * The doctor's accounts entry. `exists`, `env` and the endpoint probes (`probeEndpointAccounts`)
 * are injected so the report stays testable; an endpoint account with no probe reads as down.
 */
export function accountsReport(
  config: Pick<DuskFleetConfig, "accounts" | "agents" | "projects">,
  harnesses: HarnessLookup,
  exists: (p: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
  endpoints: ReadonlyMap<string, EndpointStatus> = new Map(),
): AccountsReport {
  const agents = [...config.agents.values()];
  const accounts = [...(config.accounts?.values() ?? [])].map((a) => {
    const homeEnv = harnesses(a.harness)?.accountHomeEnv;
    const parts = [
      a.home ? `home ${a.home}${homeEnv ? ` (${homeEnv})` : ""}` : null,
      a.env?.length ? `env ${a.env.join(", ")}` : null,
      a.baseUrl ? `local model server ${a.baseUrl}` : null,
    ].filter((p): p is string => p !== null);
    const onIt = agents.filter((g) => g.account === a.id);
    let endpoint: AccountsReport["accounts"][number]["endpoint"] = null;
    if (a.baseUrl) {
      const s = endpoints.get(a.id) ?? { up: false, version: null, error: "not probed", models: null };
      const have = s.models;
      endpoint = {
        baseUrl: a.baseUrl,
        up: s.up,
        version: s.version,
        error: s.error,
        missingModels: have
          ? onIt
              .filter((g) => g.model && !have.includes(g.model))
              .map((g) => ({ agentId: g.id, model: g.model as string }))
          : [],
      };
    }
    return {
      id: a.id,
      harness: a.harness,
      credentials: parts.length ? parts.join(" · ") : "default login",
      home: a.home ?? null,
      homeExists: a.home ? exists(a.home) : null,
      env: (a.env ?? []).map((name) => ({ name, set: env[name] !== undefined && env[name] !== "" })),
      agents: onIt.map((g) => g.id),
      endpoint,
    };
  });
  const refused = agents.flatMap((g) => {
    const project = g.project ? config.projects.get(g.project) : null;
    const reason = accountRefusal(g, config.accounts, harnesses, project);
    return reason ? [{ agentId: g.id, reason }] : [];
  });
  return { accounts, refused };
}

function accountsCheck(r: AccountsReport): Check | null {
  if (!r.accounts.length && !r.refused.length) return null;
  const value = r.accounts.length
    ? r.accounts
        .map((a) => `${a.id} (${a.harness}, ${a.agents.length} agent${a.agents.length === 1 ? "" : "s"})`)
        .join(" · ")
    : "none defined";
  const lines = r.accounts.map(
    (a) =>
      `${a.id}: ${a.credentials}${a.endpoint?.up ? ` · up${a.endpoint.version ? ` (${a.endpoint.version})` : ""}` : ""}${a.agents.length ? ` · agents ${a.agents.join(", ")}` : ""}`,
  );
  const advice = [
    // A local model server down or missing a model is advice: other harnesses and accounts still run.
    ...r.accounts.flatMap((a) =>
      a.endpoint && !a.endpoint.up
        ? [
            `account ${a.id}: the model server at ${a.endpoint.baseUrl} does not answer (${a.endpoint.error ?? "no answer"}): start it (e.g. \`ollama serve\`), its runs fail until then`,
          ]
        : [],
    ),
    ...r.accounts.flatMap((a) =>
      (a.endpoint?.missingModels ?? []).map(
        (m) =>
          `account ${a.id}: agent ${m.agentId} names model ${m.model}, which the server at ${a.endpoint?.baseUrl} does not have (e.g. \`ollama pull ${m.model}\`)`,
      ),
    ),
    ...r.accounts
      .filter((a) => a.homeExists === false)
      .map((a) => `account ${a.id}: ${a.home} does not exist: log in once with that directory as the CLI's home`),
    ...r.accounts.flatMap((a) =>
      a.env
        .filter((e) => !e.set)
        .map((e) => `account ${a.id}: ${e.name} is not set in this environment: its runs are refused`),
    ),
    ...r.refused.map((x) => `agent ${x.agentId}: ${x.reason}: its runs are refused`),
  ];
  return advice.length ? warn("accounts", value, [...lines, ...advice]) : ok("accounts", value, lines);
}

function sandboxCheck(s: SandboxReport): Check {
  const using = s.agents.length ? ` · used by ${s.agents.join(", ")}` : "";
  if (s.available) return ok("sandbox", `available, ${s.detail}${using}`);
  return s.advice
    ? warn("sandbox", `not available${using}`, [s.detail, s.advice])
    : ok("sandbox", "not available here, no agent uses it");
}

/** Prefix of a warning line. */
export const WARN_MARK = GLYPH.warn;

/** One advice line, glyph painted as a warning, text in the default colour. */
export function warnLine(text: string, opts: RenderOpts): string {
  return `${paint("warn", WARN_MARK, opts)} ${text}`;
}

type Level = "ok" | "warn" | "error";

interface Check {
  level: Level;
  name: string;
  /** The value, already painted. */
  value: string;
  /** Indented under the check. */
  advice?: string[];
}

const NAME = 16;

const ok = (name: string, value: string, advice: string[] = []): Check => ({ level: "ok", name, value, advice });
const warn = (name: string, value: string, advice: string[] = []): Check => ({ level: "warn", name, value, advice });

/** `spawn claude ENOENT`, `command not found`: the binary is missing, not merely failing. */
const looksMissing = (error: string) => /ENOENT|not found|no such file/i.test(error);

function claudeCheck(r: DoctorReport, opts: RenderOpts): Check {
  // Another agent CLI is registered: Claude Code is optional, like the other missing harnesses.
  if (r.claudeOptional) return ok("claude", "not installed (optional: another agent CLI is registered)");
  if (r.error) {
    const missing = looksMissing(r.error);
    const advice = [`${r.claudeBinary}: ${oneLine(r.error)}`];
    return missing
      ? { level: "error", name: "claude", value: paint("bad", "not found", opts), advice }
      : warn("claude", `version unknown · ${r.claudeBinary}`, advice);
  }
  return ok("claude", `${r.claudeVersion ?? "version unknown"} · ${r.claudeBinary}`);
}

/** Registered harnesses whose version could be read; undefined in reports without harnesses. */
const usableHarnesses = (r: DoctorReport): string[] | undefined =>
  r.harnesses?.registered.filter((h) => !h.error).map((h) => h.name);

/** The loaded agents, then one advice line per skipped file (a warning: those ids are unavailable). */
function agentsCheck(r: DoctorReport, opts: RenderOpts): Check {
  const skipped = r.skippedAgents ?? [];
  const advice = skipped.map((s) => s.advice);
  if (!r.agents.length) {
    return warn("agents", skipped.length ? `none loaded · ${skipped.length} skipped` : "none yet", [
      ...advice,
      ...(skipped.length ? [] : [paint("accent", agentCreateCommand(usableHarnesses(r)), opts)]),
    ]);
  }
  const value = `${r.agents.length}: ${r.agents.join(", ")}${skipped.length ? ` · ${skipped.length} skipped` : ""}`;
  const overrides = (r.linkModelOverrides ?? []).map((o) => o.advice);
  return skipped.length ? warn("agents", value, [...advice, ...overrides]) : ok("agents", value, overrides);
}

function schedulerCheck(r: DoctorReport): Check {
  const s = r.scheduler;
  const h = s.holder;
  const ticking = s.ticking
    ? `ticking ${h ? `${h.role}@${h.host}${h.pid === null ? "" : ` pid ${h.pid}`}` : "(holder unknown)"}`
    : "nothing ticking";
  const service = s.service.supported ? `service ${s.service.detail}` : "service not supported here";
  const awake =
    s.keepAwake && s.keepAwake.wrapsCaffeinate !== null
      ? `keep awake ${s.keepAwake.wrapsCaffeinate ? "yes" : "no"}${s.keepAwake.sleepMinutes ? ` (sleeps after ${s.keepAwake.sleepMinutes} min idle)` : ""}`
      : null;
  const value = [s.enabled ? "enabled" : "disabled", ticking, service, awake].filter(Boolean).join(" · ");
  const advice = [s.advice, s.keepAwake?.advice ?? null].filter((a): a is string => !!a);
  const healthy = s.enabled && s.ticking && s.service.running !== false && advice.length === 0;
  return healthy ? ok("scheduler", value) : warn("scheduler", value, advice);
}

function probeCheck(p: ProbeReport, opts: RenderOpts): Check {
  const parts = [
    p.ok ? `${p.outcome}, ok` : p.outcome,
    p.model,
    p.durationMs ? fmtDuration(p.durationMs) : null,
    p.costUsd === null ? null : fmtCost(p.costUsd),
  ].filter(Boolean);
  const advice = [
    ...(p.error ? [oneLine(p.error)] : []),
    ...(p.lingeredAfterResult ? ["kept running after its result"] : []),
    ...(p.advice ? [p.advice] : []),
    paint("muted", p.note, opts),
  ];
  return p.ok ? ok("probe", parts.join(" · "), advice) : warn("probe", parts.join(" · "), advice);
}

/** The registered MCP hosts; the database warnings of `mcp status` repeated in one advice line. */
function mcpHostsCheck(m: NonNullable<DoctorReport["mcpHosts"]>): Check {
  const value = m.registered.length ? m.registered.join(", ") : "none registered";
  return m.warnings.length
    ? warn("mcp hosts", value, [`${m.warnings.join(" · ")} (details: duskfleet mcp status)`])
    : ok("mcp hosts", value);
}

function checks(r: DoctorReport, opts: RenderOpts): Check[] {
  const dupes = r.scheduler.duplicateSchedules;
  const unpriced = r.unpricedRuns.reduce((n, b) => n + b.runs.length, 0);
  const rec = r.orphans.recovered;
  const list: Check[] = [
    ok("node", r.node),
    claudeCheck(r, opts),
    r.pathDefaulted
      ? warn("PATH", "defaulted", [
          "PATH was missing or minimal: the usual install directories were put in front for claude",
        ])
      : ok("PATH", "inherited"),
    ok("config", `${r.configDir} (${r.configSource})`),
    ok("data", `${r.dataDir} (${r.dataSource})`),
    agentsCheck(r, opts),
    schedulerCheck(r),
    dupes.length
      ? warn(
          "schedules",
          `${dupes.length} agent(s) with more than one schedule`,
          dupes.map((d) => d.warning),
        )
      : ok("schedules", "one per agent"),
    unpriced
      ? warn(
          "unpriced runs",
          `${unpriced} this month`,
          r.unpricedRuns.map(
            (b) =>
              `${b.budget}: counted ${fmtCost(b.countedUsd)} / ${fmtCents(b.amountUsd)} (${b.state}) · ${b.advice}`,
          ),
        )
      : ok("unpriced runs", "none"),
    rec.length
      ? warn("orphans", `${rec.length} recovered`, [
          ...rec.map((o) => `${paint("accent", o.id, opts)}  ${o.agentId}, was ${o.was}`),
          ...(r.orphans.advice ? [r.orphans.advice] : []),
        ])
      : ok("orphans", "none recovered"),
  ];
  if (r.sandbox) list.push(sandboxCheck(r.sandbox));
  if (r.harnesses) list.push(harnessCheck(r.harnesses));
  const accounts = r.accounts ? accountsCheck(r.accounts) : null;
  if (accounts) list.push(accounts);
  const links = r.linkTools ? linkToolsCheck(r.linkTools) : null;
  if (links) list.push(links);
  if (r.mcpHosts) list.push(mcpHostsCheck(r.mcpHosts));
  if (r.probe) list.push(probeCheck(r.probe, opts));
  return list;
}

const GLYPHS: Readonly<Record<Level, [string, "ok" | "warn" | "bad"]>> = {
  ok: [GLYPH.ok, "ok"],
  warn: [GLYPH.warn, "warn"],
  error: [GLYPH.bad, "bad"],
};

export function renderDoctor(report: DoctorReport, opts: RenderOpts): string[] {
  const list = checks(report, opts);
  const warnings = list.filter((c) => c.level === "warn").length;
  const errors = list.filter((c) => c.level === "error").length;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const lines = [
    `${paint("heading", "doctor", opts)} · ${plural(warnings, "warning")} · ${plural(errors, "error")}`,
    "",
  ];
  for (const c of list) {
    const [glyph, role] = GLYPHS[c.level];
    lines.push(`${paint(role, glyph, opts)} ${paint("heading", c.name.padEnd(NAME), opts)}${c.value}`);
    for (const a of c.advice ?? []) lines.push(`  ${" ".repeat(NAME)}${a}`);
  }
  lines.push("", jsonLine(opts, report.probe ? undefined : "one real run on haiku: duskfleet doctor --probe"));
  return lines;
}
