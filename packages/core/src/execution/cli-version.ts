/**
 * The CLI version of a run whose stream does not report one (Codex, Cursor: issue #556). The
 * adapter asks its own `version()` (`--version`) when the run starts and records the answer as
 * `claude_code_version`, as Claude Code's `init` line does for a Claude run.
 */
import { logger } from "../util/log.js";

const log = logger("execution");

/**
 * The version in a `--version` output: the first version-like token of the first non-empty line
 * (`codex-cli 0.167.1` -> `0.167.1`, `2026.11.22-e9042b2` as is), else that whole line; null when empty.
 */
export function cliVersionFrom(output: string): string | null {
  const line = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  return /\d+(?:\.\d+)+(?:[-+][\w.]+)?/.exec(line)?.[0] ?? line;
}

/** A `--version` call started with the run: readable as soon as it answered, awaitable at the end. */
export interface CliVersionProbe {
  /** The version if the call already answered, else null. */
  current(): string | null;
  /** The version, or null when the call failed. Never rejects. */
  settled: Promise<string | null>;
}

export function probeCliVersion(version: () => Promise<string>): CliVersionProbe {
  let value: string | null = null;
  let call: Promise<string>;
  try {
    call = version();
  } catch (err) {
    call = Promise.reject(err);
  }
  const settled = call.then(
    (out) => {
      value = cliVersionFrom(out);
      return value;
    },
    (err) => {
      log.debug("version call failed; the run records no CLI version", { err: String(err) });
      return null;
    },
  );
  return { current: () => value, settled };
}
