/**
 * Named accounts as the dashboard shows them (issue #499, data from #481): the read-only Accounts
 * section of Settings and the account segment of the runs-on label. Pure: `data.ts` injects the
 * config, the file check and the environment, so nothing here reads the disk or a credential. Only
 * names and paths are ever shown, never a value (the same check as `doctor`'s accounts entry).
 */
import type { CostStatus } from "@duskfleet/core";

/** One `accounts:` entry of duskfleet.yaml (core's `AccountDefinition`). */
export interface AccountEntry {
  id: string;
  harness: string;
  home?: string | undefined;
  env?: string[] | undefined;
  baseUrl?: string | undefined;
}

/** The agent fields the section reads. */
export interface AccountAgent {
  id: string;
  harness?: string | undefined;
  account?: string | undefined;
}

/** Where an account's credentials come from: a login directory, variable names, or the CLI's default. */
export type CredentialSource =
  | { kind: "directory"; path: string }
  | { kind: "variable"; names: string[] }
  | { kind: "default" };

export interface AccountRow {
  id: string;
  harness: string;
  /** `API key` when the account passes variables (a key), else `subscription login`. */
  kind: "subscription login" | "API key";
  credentials: CredentialSource;
  /** Whether the directory exists / every variable is set on this host; null = nothing to check (default login). */
  found: boolean | null;
  /** Why not, for the label's tooltip; null when found or unchecked. */
  missing: string | null;
  /** Agent ids on this account, sorted. */
  agents: string[];
  /** This UTC month's runs on this account. */
  monthUsd: number;
  monthStatus: CostStatus;
  /** An endpoint account (`base_url`, #667): a local model server, its runs billed to nobody. */
  local?: boolean;
}

export interface AccountsView {
  rows: AccountRow[];
  /** Agents without `account:`, per harness: they use that CLI's own login on this host. */
  defaults: { harness: string; agents: number }[];
}

/** Whether an account's credentials are on this host, and why not. Never reads a variable's value out. */
export function accountLocation(
  a: AccountEntry,
  exists: (p: string) => boolean,
  env: Record<string, string | undefined>,
): { found: boolean | null; missing: string | null } {
  const problems: string[] = [];
  if (a.home !== undefined && !exists(a.home)) problems.push(`account ${a.id}: its login directory does not exist`);
  for (const name of a.env ?? [])
    if (env[name] === undefined || env[name] === "") problems.push(`account ${a.id}: ${name} is not set`);
  if (a.home === undefined && !a.env?.length) return { found: null, missing: null };
  return { found: problems.length === 0, missing: problems.length ? problems.join("; ") : null };
}

export function accountsView(input: {
  accounts: readonly AccountEntry[];
  agents: readonly AccountAgent[];
  exists: (p: string) => boolean;
  env: Record<string, string | undefined>;
  /** Shown paths: `~/…` for the home directory. */
  displayPath: (p: string) => string;
  /** This month's spend per account id and how it is known (`sumCostStatus` of its runs). */
  month: ReadonlyMap<string, { usd: number; status: CostStatus }>;
  /** The harness of an agent whose file sets none (core's default, `claude`). */
  defaultHarness: string;
}): AccountsView {
  const rows = input.accounts.map((a): AccountRow => {
    const credentials: CredentialSource = a.env?.length
      ? { kind: "variable", names: [...a.env] }
      : a.home !== undefined
        ? { kind: "directory", path: input.displayPath(a.home) }
        : { kind: "default" };
    const m = input.month.get(a.id);
    return {
      id: a.id,
      harness: a.harness,
      kind: a.env?.length ? "API key" : "subscription login",
      credentials,
      ...accountLocation(a, input.exists, input.env),
      agents: input.agents
        .filter((g) => g.account === a.id)
        .map((g) => g.id)
        .sort(),
      monthUsd: m?.usd ?? 0,
      monthStatus: m?.status ?? "reported",
      local: a.baseUrl !== undefined,
    };
  });
  const counts = new Map<string, number>();
  for (const g of input.agents) {
    if (g.account !== undefined) continue;
    const h = g.harness || input.defaultHarness;
    counts.set(h, (counts.get(h) ?? 0) + 1);
  }
  const defaults = [...counts.entries()]
    .map(([harness, agents]) => ({ harness, agents }))
    .sort((x, y) => y.agents - x.agents || x.harness.localeCompare(y.harness));
  return { rows, defaults };
}

/** "df-planner, df-designer" then "+3 more" past `max` ids. */
export function usedByText(agents: readonly string[], max = 2): { shown: string; more: number } {
  return { shown: agents.slice(0, max).join(", "), more: Math.max(0, agents.length - max) };
}
