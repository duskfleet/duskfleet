/**
 * Named accounts (issue #481): which login or key of a harness pays for an agent's runs.
 *
 * An account (`accounts:` in duskfleet.yaml) says only where the credentials are: a login directory
 * of the CLI (`home`, passed as the harness's `accountHomeEnv`) and the names of variables passed for
 * that run only (`env`). The adapter's capabilities say what it can honour; anything else is refused
 * at create / update and at run start, never dropped. With an account, the account decides: the
 * login-directory variable is set or removed, and the variables that would put the run on another
 * credential (`credentialOverrideEnv`, e.g. ANTHROPIC_API_KEY) reach the run only when the account
 * names them. An agent without `account:` keeps today's environment, except an inherited base URL
 * (`baseUrlGuard`). An endpoint account (`base_url`, issue #667) is a local model server: no login,
 * no key, the URL and a placeholder token set instead.
 */
import type { AccountDefinition, DuskFleetConfig, ProjectDefinition } from "../config/types.js";
import { envNameMatches } from "./child-env.js";
import {
  builtinHarnesses,
  type HarnessCapabilities,
  type HarnessLookup,
  harnessBudgetRefusal,
  harnessOf,
} from "./harness.js";

/** What an account changes in a run's environment, on top of the allow-list (`childEnv`). */
export interface AccountEnv {
  /** Variable names passed for this run only (the account's `env`), through the allow-list path. */
  passthrough: string[];
  /** Variables set for the run (the login directory). */
  set: Record<string, string>;
  /** Variables removed from the run's environment (whatever the allow-lists say). */
  drop: string[];
}

/**
 * The agent fields an account check reads: a loaded definition (camelCase) or a spec (snake_case).
 * The endpoint checks (issue #667) read whichever form the caller has.
 */
type AccountFields = {
  harness?: string | undefined;
  account?: string | undefined;
  model?: string | null | undefined;
  inheritMcp?: boolean | undefined;
  inherit_mcp?: boolean | undefined;
  maxBudgetUsd?: number | undefined;
  max_budget_usd?: number | undefined;
  wrapUpReserveUsd?: number | undefined;
  wrap_up_reserve_usd?: number | undefined;
  resumeBudgetUsd?: number | undefined;
  resume_budget_usd?: number | undefined;
  maxDailyCostUsd?: number | undefined;
  max_daily_cost_usd?: number | undefined;
};

/** True when `account` is an endpoint account (`base_url`, issue #667): a local model server, billed to nobody. */
export function isEndpointAccount(account: AccountDefinition | null | undefined): account is AccountDefinition & {
  baseUrl: string;
} {
  return typeof account?.baseUrl === "string";
}

/**
 * True when `agent` runs on an endpoint account: its runs cost nothing, so no dollar cap, monthly
 * budget or vendor usage limit applies to them (issue #667).
 */
export function isEndpointAgent(
  agent: { account?: string | undefined } | undefined,
  accounts: DuskFleetConfig["accounts"],
): boolean {
  return agent?.account !== undefined && isEndpointAccount(accounts?.get(agent.account));
}

/**
 * Why a dollar budget for one run (a gate's `budget_usd`, a schedule's `resume_budget_usd`) cannot be
 * used with `agent`, or null: its harness cannot stop at one (`harnessBudgetRefusal`), or its account
 * is an endpoint, where a run costs nothing. The same refusal as `RunManager.startRun`, for create /
 * update of a schedule.
 */
export function runBudgetRefusal(
  budget: unknown,
  field: string,
  agent: { id: string; harness?: string; account?: string },
  accounts: DuskFleetConfig["accounts"],
  harnesses: HarnessLookup = builtinHarnesses,
): string | null {
  const refusal = harnessBudgetRefusal(budget, field, agent, harnesses);
  if (refusal !== null || budget === undefined || budget === null) return refusal;
  const account = agent.account === undefined ? undefined : accounts?.get(agent.account);
  return isEndpointAccount(account)
    ? `agent "${agent.id}": ${field} is not supported on endpoint account "${account.id}" (${account.baseUrl}): a local run costs nothing`
    : null;
}

/**
 * Why `agent.account` cannot be used, or null when it can or is not set: an account that is not in
 * `accounts:`, one of another harness, or a `home` / `env` / `base_url` the harness cannot honour.
 * On an endpoint account (`base_url`): no `model:` (a local server has no default model),
 * `inherit_mcp` on the agent or on `project` (Claude Code disables the claude.ai connectors when an
 * auth token is set), and the dollar fields (a local run costs nothing, so a dollar cap would be
 * fiction). `project` is the one the agent is bound to, or the run's at run start. An unknown harness
 * is left to `harnessRefusal`, which names it.
 */
export function accountRefusal(
  agent: AccountFields,
  accounts: DuskFleetConfig["accounts"],
  harnesses: HarnessLookup,
  project?: Pick<ProjectDefinition, "id" | "inheritMcp"> | null,
): string | null {
  if (agent.account === undefined) return null;
  const account = accounts?.get(agent.account);
  if (!account)
    return `account "${agent.account}" is not in accounts: of duskfleet.yaml (known: ${[...(accounts?.keys() ?? [])].join(", ") || "none"})`;
  const name = harnessOf(agent);
  if (account.harness !== name)
    return `account "${account.id}" belongs to harness ${account.harness}, this agent runs on harness ${name}`;
  const caps = harnesses(name);
  if (!caps) return null;
  if (account.home !== undefined && !caps.accountHomeEnv)
    return `account "${account.id}": accounts.${account.id}.home is not supported by harness ${name} (only its default login)`;
  if (account.env?.length && !caps.accountEnv)
    return `account "${account.id}": accounts.${account.id}.env is not supported by harness ${name} (only its default login)`;
  if (isEndpointAccount(account)) {
    if (!caps.accountBaseUrl)
      return `account "${account.id}": accounts.${account.id}.base_url is not supported by harness ${name}`;
    const on = `on endpoint account "${account.id}" (${account.baseUrl})`;
    if (!agent.model?.trim())
      return `model is required ${on}: a local model server has no default model, name one it serves (e.g. qwen3.5)`;
    const ownMcp = agent.inheritMcp === true || agent.inherit_mcp === true;
    if (ownMcp || project?.inheritMcp)
      return `inherit_mcp${ownMcp ? "" : ` (set by project ${project?.id})`} is not supported ${on}: Claude Code disables the claude.ai connectors when an auth token is set`;
    const dollars: [string, unknown][] = [
      ["max_budget_usd", agent.maxBudgetUsd ?? agent.max_budget_usd],
      ["wrap_up_reserve_usd", agent.wrapUpReserveUsd ?? agent.wrap_up_reserve_usd],
      ["resume_budget_usd", agent.resumeBudgetUsd ?? agent.resume_budget_usd],
      ["max_daily_cost_usd", agent.maxDailyCostUsd ?? agent.max_daily_cost_usd],
    ];
    for (const [field, value] of dollars)
      if (value !== undefined && value !== null)
        return `${field} is not supported ${on}: a local run costs nothing, so a dollar cap would never mean anything (use timeout_minutes or max_daily_runs)`;
  }
  return null;
}

/** Throws `accountRefusal`'s reason, prefixed with the agent id. Create / update and `startRun` call it. */
export function assertAgentAccount(
  agent: AccountFields & { id: string },
  accounts: DuskFleetConfig["accounts"],
  harnesses: HarnessLookup,
  project?: Pick<ProjectDefinition, "id" | "inheritMcp"> | null,
): void {
  const reason = accountRefusal(agent, accounts, harnesses, project);
  if (reason) throw new Error(`agent "${agent.id}": ${reason}`);
}

/**
 * The account's `env` names that `env` (the environment of the process that runs Duskfleet) does not
 * set, or sets to an empty string (#646). Such a run would fall back to the CLI's default login,
 * since `accountEnvFor` drops the other credentials, so `startRun` refuses it. Exact names; matched
 * without case on Windows, like the allow-list.
 */
export function missingAccountEnv(
  account: AccountDefinition,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const present = Object.entries(env)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key]) => key);
  return (account.env ?? []).filter((name) => !present.some((key) => envNameMatches(key, name, platform)));
}

/**
 * Why a run on `account` cannot start in `env`, or null: an `env` name it lists is not set. The
 * run is refused rather than started on another credential (#646).
 */
export function accountEnvRefusal(
  account: AccountDefinition,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const missing = missingAccountEnv(account, env, platform);
  if (!missing.length) return null;
  const names = missing.join(", ");
  return `account "${account.id}": ${names} ${missing.length > 1 ? "are" : "is"} not set in the environment of this Duskfleet process; the run was refused, not started on the CLI's default login (set ${missing.length > 1 ? "them" : "it"} where Duskfleet runs: a service does not read your shell profile)`;
}

/**
 * The environment changes of a run on `account` (already checked by `accountRefusal`): its `env`
 * names passed, the login directory set (or the inherited one removed, so the service's environment
 * never picks the login), the credential overrides it does not name removed. `envPassthrough` (the
 * global and the agent's lists) only matters on an endpoint account: a name listed there exactly
 * keeps one of `accountBaseUrl.dropEnv`.
 */
export function accountEnvFor(
  account: AccountDefinition,
  caps: HarnessCapabilities,
  envPassthrough: readonly string[] = [],
): AccountEnv {
  const passthrough = [...(account.env ?? [])];
  const set: Record<string, string> = {};
  const drop: string[] = [];
  if (caps.accountHomeEnv) {
    if (account.home !== undefined) set[caps.accountHomeEnv] = account.home;
    else drop.push(caps.accountHomeEnv);
  }
  for (const name of caps.credentialOverrideEnv ?? []) if (!passthrough.includes(name)) drop.push(name);
  // An endpoint account (issue #667): every credential above is dropped (no `env`), then the server
  // and a placeholder token are set, so the CLI sends nothing of the vendor's and no login is read.
  if (isEndpointAccount(account) && caps.accountBaseUrl) {
    for (const name of caps.accountBaseUrl.dropEnv) if (!envPassthrough.includes(name)) drop.push(name);
    set[caps.accountBaseUrl.urlEnv] = account.baseUrl;
    set[caps.accountBaseUrl.tokenEnv] = ENDPOINT_TOKEN_PLACEHOLDER;
  }
  return { passthrough, set, drop };
}

/**
 * The token an endpoint run sends (issue #667). Ollama ignores it; Claude Code needs one to skip its
 * own login. Not a secret: a fixed word.
 */
export const ENDPOINT_TOKEN_PLACEHOLDER = "duskfleet-local";

/**
 * A run with no account on a harness with endpoint accounts (issue #667): an inherited base URL
 * (`ANTHROPIC_*` is in the default allow-list) would silently send the run to another server. It is
 * removed unless a passthrough list names it exactly. Null when there is nothing to remove.
 */
export function baseUrlGuard(caps: HarnessCapabilities, envPassthrough: readonly string[]): AccountEnv | null {
  const urlEnv = caps.accountBaseUrl?.urlEnv;
  if (!urlEnv || envPassthrough.includes(urlEnv)) return null;
  return { passthrough: [], set: {}, drop: [urlEnv] };
}

/** `env` (a filtered child environment) with the account's changes applied. A new object. */
export function withAccountEnv(
  env: NodeJS.ProcessEnv,
  account: AccountEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (!account) return env;
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!account.drop.some((name) => envNameMatches(key, name, platform))) out[key] = value;
  }
  return { ...out, ...account.set };
}
