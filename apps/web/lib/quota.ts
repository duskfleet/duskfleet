/**
 * The Overview's "next reset" of the provider's usage limit, per harness (#615): each agent CLI has
 * its own account and its own reset, so a Codex reset is never shown as every account's. Pure:
 * `data.ts` reads one row per harness, the tests feed them.
 */
import { DEFAULT_HARNESS as DEFAULT_HARNESS_NAME, harnessFailures } from "@duskfleet/core";

/** One harness with `provider_quota` runs in the window and the latest `retryNotBefore` they reported. */
export interface QuotaResetRow {
  /** Null on older rows: Claude Code's. */
  harness: string | null;
  reset: string | null;
}

export interface QuotaReset {
  at: string;
  /** The CLI's name, set only when the window's quota runs come from more than one harness. */
  harness: string | null;
}

/** The CLI as a human knows it (`Codex CLI`); an unknown name stays as written, never Claude Code's. */
function cliName(harness: string): string {
  const texts = harnessFailures(harness);
  return harness !== DEFAULT_HARNESS_NAME && texts === harnessFailures(DEFAULT_HARNESS_NAME) ? harness : texts.cli;
}

/** The resets still ahead of `now`, soonest first; named by harness when there is more than one harness. */
export function quotaResets(rows: readonly QuotaResetRow[], now: Date): QuotaReset[] {
  const harnesses = new Set(rows.map((r) => r.harness || DEFAULT_HARNESS_NAME));
  const named = harnesses.size > 1;
  const out: QuotaReset[] = [];
  for (const row of rows) {
    const ms = row.reset ? Date.parse(row.reset) : Number.NaN;
    if (!(ms > now.getTime())) continue;
    out.push({ at: new Date(ms).toISOString(), harness: named ? cliName(row.harness || DEFAULT_HARNESS_NAME) : null });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** ` · next reset 15:40` with one harness, ` · next reset 15:40 (Codex CLI), 16:10 (Claude Code)` with several; "" when none is ahead. */
export function quotaResetText(resets: readonly QuotaReset[], fmt: (iso: string) => string): string {
  if (!resets.length) return "";
  return ` · next reset ${resets.map((r) => (r.harness ? `${fmt(r.at)} (${r.harness})` : fmt(r.at))).join(", ")}`;
}
