/**
 * The agent CLI an agent or a run is on (issue #478), and whether this host can start it. Pure:
 * `data.ts` builds the host map from core (`SHIPPED_HARNESSES`, `resolveCopilotBinary`, `resolveCodexBinary`), the
 * lists only render the result.
 */

/** The harness of an agent whose file sets no `harness:` (core's `DEFAULT_HARNESS`). */
export const DEFAULT_HARNESS_NAME = "claude";

/**
 * Harnesses Duskfleet ships, by name: null = registered on this host, a string = why it is not
 * (its CLI was not found). A name absent from the map has no adapter at all.
 */
export type HostHarnesses = ReadonlyMap<string, string | null>;

export interface HarnessInfo {
  /** As the agent file spells it (`claude`, `copilot`, `codex`). */
  name: string;
  /** Null when this host can start it; else a short label and the reason, as `doctor` words it. */
  missing: { label: "not installed" | "not registered"; reason: string } | null;
}

/**
 * The named account a run or an agent is on (`account:`, issue #481), as the label shows it (#499).
 * `missing`: null when its credentials were found on this host (or the surface cannot tell: a stored
 * run); else why not, for the tooltip.
 */
export interface AccountInfo {
  name: string;
  missing: string | null;
}

/** Harnesses with a drawn mark (DS-35, `Harness/Mark/*`); any other name gets the `unknown` ring. */
export const MARKED_HARNESSES = ["claude", "copilot", "codex", "cursor"] as const;
export type HarnessMarkName = (typeof MARKED_HARNESSES)[number] | "unknown";

export interface RunsOnView {
  /** Which mark to draw: the harness's own, else the `unknown` ring. */
  mark: HarnessMarkName;
  /** Claude's colour mark; never when the harness is missing (always monochrome then, DS-35 rule 7). */
  color: boolean;
  /** The harness name is printed only when it has no mark or this host cannot start it. */
  printName: boolean;
  /** Accessible name and tooltip: "Runs on <harness>, model <model>[, effort <level>][, account <account>]". */
  label: string;
}

/**
 * The `Agent/RunsOn` label (DS-35, issues #631 and #499): which mark, whether the harness name is
 * printed, and the accessible name. `model` as shown (`default` when none is set); null where the
 * surface names no model (a schedule that keeps its agent's). The account is named only when one is
 * set: no account = the CLI's default login, and the label says nothing.
 */
export function runsOnView(
  info: HarnessInfo,
  model: string | null,
  effort?: string | null,
  account?: AccountInfo | null,
): RunsOnView {
  const marked = (MARKED_HARNESSES as readonly string[]).includes(info.name);
  const mark = marked ? (info.name as HarnessMarkName) : "unknown";
  return {
    mark,
    color: mark === "claude" && !info.missing,
    printName: !marked || info.missing !== null,
    label: `Runs on ${info.name}${model ? `, model ${model}` : ""}${effort ? `, effort ${effort}` : ""}${
      account ? `, account ${account.name}` : ""
    }`,
  };
}

interface RunsOnFields {
  harness: string | null | undefined;
  model: string | null;
  account: string | null;
}

/**
 * Whether the agent as defined now runs elsewhere than this run did, for the run page's "Agent now
 * runs on … (changed after this run)" line: harness, model and account only. The run's model is
 * `runs.model_requested`, which holds only an explicit override: when the run stored none, the
 * model it inherited from the agent is not known, so the model is left out of the comparison.
 */
export function agentChangedSinceRun(agent: RunsOnFields, run: RunsOnFields): boolean {
  if ((agent.harness || DEFAULT_HARNESS_NAME) !== (run.harness || DEFAULT_HARNESS_NAME)) return true;
  if ((agent.account ?? null) !== (run.account ?? null)) return true;
  return run.model !== null && (agent.model ?? null) !== run.model;
}

export function harnessInfo(name: string | null | undefined, host: HostHarnesses): HarnessInfo {
  const n = name || DEFAULT_HARNESS_NAME;
  if (!host.has(n))
    return {
      name: n,
      missing: { label: "not registered", reason: `harness ${n} is not registered: its runs are refused` },
    };
  const why = host.get(n) ?? null;
  return {
    name: n,
    missing: why
      ? {
          label: "not installed",
          reason: `${why}; set ${n}.binary in duskfleet.yaml or put it on PATH: its runs are refused`,
        }
      : null,
  };
}
