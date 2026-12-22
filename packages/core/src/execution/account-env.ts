/**
 * Named accounts (issue #481): which login or key of a harness pays for an agent's runs.
 *
 * An account (`accounts:` in duskfleet.yaml) says only where the credentials are: a login directory
 * of the CLI (`home`, passed as the harness's `accountHomeEnv`) and the names of variables passed for
 * that run only (`env`). The adapter's capabilities say what it can honour; anything else is refused
 * at create / update and at run start, never dropped. With an account, the account decides: the
 * login-directory variable is set or removed, and the variables that would put the run on another
 * credential (`credentialOverrideEnv`, e.g. ANTHROPIC_API_KEY) reach the run only when the account
 * names them. An agent without `account:` keeps today's environment.
 */
import type { AccountDefinition, DuskFleetConfig } from "../config/types.js";
import { envNameMatches } from "./child-env.js";
import { type HarnessCapabilities, type HarnessLookup, harnessOf } from "./harness.js";

/** What an account changes in a run's environment, on top of the allow-list (`childEnv`). */
export interface AccountEnv {
  /** Variable names passed for this run only (the account's `env`), through the allow-list path. */
  passthrough: string[];
  /** Variables set for the run (the login directory). */
  set: Record<string, string>;
  /** Variables removed from the run's environment (whatever the allow-lists say). */
  drop: string[];
}

/** The agent fields an account check reads (a loaded definition or a spec). */
type AccountFields = { harness?: string | undefined; account?: string | undefined };

/**
 * Why `agent.account` cannot be used, or null when it can or is not set: an account that is not in
 * `accounts:`, one of another harness, or a `home` / `env` the harness cannot honour. An unknown
 * harness is left to `harnessRefusal`, which names it.
 */
export function accountRefusal(
  agent: AccountFields,
  accounts: DuskFleetConfig["accounts"],
  harnesses: HarnessLookup,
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
  return null;
}

/** Throws `accountRefusal`'s reason, prefixed with the agent id. Create / update and `startRun` call it. */
export function assertAgentAccount(
  agent: AccountFields & { id: string },
  accounts: DuskFleetConfig["accounts"],
  harnesses: HarnessLookup,
): void {
  const reason = accountRefusal(agent, accounts, harnesses);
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
 * never picks the login), the credential overrides it does not name removed.
 */
export function accountEnvFor(account: AccountDefinition, caps: HarnessCapabilities): AccountEnv {
  const passthrough = [...(account.env ?? [])];
  const set: Record<string, string> = {};
  const drop: string[] = [];
  if (caps.accountHomeEnv) {
    if (account.home !== undefined) set[caps.accountHomeEnv] = account.home;
    else drop.push(caps.accountHomeEnv);
  }
  for (const name of caps.credentialOverrideEnv ?? []) if (!passthrough.includes(name)) drop.push(name);
  return { passthrough, set, drop };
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
