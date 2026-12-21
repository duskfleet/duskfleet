/**
 * What each harness's CLI says when it fails for a reason a human fixes, and what the fix is
 * (issue #550). The shared classifier (`classifyFailure`) and hint table (`runFixHint`) never name
 * a CLI: the patterns of the setup codes (`auth_required`, `model_not_found`) and every fix line
 * that names the CLI come from here, chosen by the run's harness. Same rule as the project-agent
 * folder (`config/project-agent-folder.ts`).
 *
 * Patterns are matched against the error text of a failed run only (the CLI's message, or the
 * stderr tail). Each one comes from a real run's output; never add a guessed message.
 *
 * No imports: `observability/failure.ts`, `observability/run.ts` and the executors all use it.
 */

/** The failure texts of one harness. */
export interface HarnessFailureTexts {
  /** The CLI as a human knows it, for labels and fix lines: `Claude Code`, `Codex CLI`. */
  cli: string;
  /** Error-text patterns of the codes only this CLI's wording can tell. Absent = never detected. */
  patterns: {
    auth_required?: RegExp;
    model_not_found?: RegExp;
  };
  /** The label of `auth_required` (`cause:` line, run page). */
  authLabel: string;
  /** One-line fixes that name the CLI. */
  fixes: {
    auth_required: string;
    model_not_found: string;
    /** Review reason `nonzero_exit` with no failure code. */
    nonzero_exit: string;
    /** The binary could not be spawned (`spawn ... ENOENT`). */
    not_found: string;
  };
}

/** Claude Code (texts verified on the CLI since 2026-10). */
export const CLAUDE_FAILURES: HarnessFailureTexts = Object.freeze({
  cli: "Claude Code",
  patterns: Object.freeze({
    auth_required:
      /not logged in|please run \/login|invalid api key|authentication_error|oauth token (?:has )?(?:expired|been revoked)/i,
    model_not_found:
      /issue with the selected model|model[^\n]{0,80}(?:not found|does not exist|may not exist)|not_found_error[^\n]{0,80}model/i,
  }),
  authLabel: "Claude is not logged in",
  fixes: Object.freeze({
    auth_required:
      'Claude Code is not authenticated: run "claude" in a terminal and log in (or check ANTHROPIC_API_KEY)',
    model_not_found: "check the model name (--model, or the agent's model:) against `claude --help`",
    nonzero_exit: "Claude Code exited with an error: read the error and the run log",
    not_found:
      "Claude Code was not found: install it (https://docs.claude.com/en/docs/claude-code), or set claude.binary in duskfleet.yaml or CLAUDE_BIN",
  }),
});

/**
 * GitHub Copilot CLI. Seen on 2026-11-26 (harness parity test): `No authentication information
 * found` without a login; `Cannot use this model: <name>. Available models: ...` and (fixture
 * `failed-model`, 1.0.112) `Model "<name>" is not available.` for an unknown model.
 */
export const COPILOT_FAILURES: HarnessFailureTexts = Object.freeze({
  cli: "GitHub Copilot CLI",
  patterns: Object.freeze({
    auth_required: /no authentication information found/i,
    model_not_found: /cannot use this model|model[^\n]{0,80}is not available/i,
  }),
  authLabel: "Copilot is not logged in",
  fixes: Object.freeze({
    auth_required: 'GitHub Copilot CLI is not authenticated: run "copilot login" in a terminal (or log in with gh)',
    model_not_found: "check the model name (--model, or the agent's model:) against the models `copilot --help` lists",
    nonzero_exit: "GitHub Copilot CLI exited with an error: read the error and the run log",
    not_found: "GitHub Copilot CLI was not found: install it, or set copilot.binary in duskfleet.yaml or COPILOT_BIN",
  }),
});

/**
 * Codex CLI. Seen on 2026-11-26 and in fixture `failed-model` (0.167.1): `The '<name>' model is not
 * supported when using Codex with a ChatGPT account.` No unauthenticated run captured yet, so no
 * `auth_required` pattern.
 */
export const CODEX_FAILURES: HarnessFailureTexts = Object.freeze({
  cli: "Codex CLI",
  patterns: Object.freeze({
    model_not_found: /model is not supported/i,
  }),
  authLabel: "Codex is not logged in",
  fixes: Object.freeze({
    auth_required: 'Codex CLI is not authenticated: run "codex login" in a terminal',
    model_not_found:
      "Codex does not support this model on this account: check the model name (--model, or the agent's model:) against the models your Codex plan offers",
    nonzero_exit: "Codex CLI exited with an error: read the error and the run log",
    not_found: "Codex CLI was not found: install it, or set codex.binary in duskfleet.yaml or CODEX_BIN",
  }),
});

/**
 * Cursor Agent CLI. Seen on 2026-11-26: `Error: Authentication required. Please run 'agent login'
 * first, or set CURSOR_API_KEY environment variable.`; fixture `failed-model.stderr`:
 * `Cannot use this model: <name>. Available models: ...`.
 */
export const CURSOR_FAILURES: HarnessFailureTexts = Object.freeze({
  cli: "Cursor Agent CLI",
  patterns: Object.freeze({
    auth_required: /authentication required|please run '?(?:cursor-)?agent login/i,
    model_not_found: /cannot use this model/i,
  }),
  authLabel: "Cursor is not logged in",
  fixes: Object.freeze({
    auth_required:
      'Cursor Agent CLI is not authenticated: run "cursor-agent login" in a terminal, or pass CURSOR_API_KEY through env_passthrough',
    model_not_found: "check the model name (--model, or the agent's model:) against the models the Cursor error lists",
    nonzero_exit: "Cursor Agent CLI exited with an error: read the error and the run log",
    not_found: "Cursor Agent CLI was not found: install it, or set cursor.binary in duskfleet.yaml or CURSOR_BIN",
  }),
});

/**
 * Freehand. Seen on 2026-12-21 (0.1.6, issue #668): a run without credentials ends with a `result`
 * whose summary starts with "Not signed in". No unknown-model run captured yet, so no
 * `model_not_found` pattern.
 */
export const FREEHAND_FAILURES: HarnessFailureTexts = Object.freeze({
  cli: "Freehand CLI",
  patterns: Object.freeze({
    auth_required: /not signed in/i,
  }),
  authLabel: "Freehand is not signed in",
  fixes: Object.freeze({
    auth_required:
      'Freehand is not signed in for this agent (each agent has its own home): run "FREEHAND_HOME=<data dir>/freehand/<agent id> freehand login" in a terminal, or pass the provider\'s key (OPENAI_API_KEY, ...) through env_passthrough',
    model_not_found:
      "check the model name (--model, or the agent's model:) against the provider set in the agent's Freehand home (<data dir>/freehand/<agent id>/config.json)",
    nonzero_exit: "Freehand CLI exited with an error: read the error and the run log",
    not_found: "Freehand CLI was not found: install it, or set freehand.binary in duskfleet.yaml or FREEHAND_BIN",
  }),
});

const BY_HARNESS: Readonly<Record<string, HarnessFailureTexts>> = Object.freeze({
  claude: CLAUDE_FAILURES,
  copilot: COPILOT_FAILURES,
  codex: CODEX_FAILURES,
  cursor: CURSOR_FAILURES,
  freehand: FREEHAND_FAILURES,
});

/** The failure texts of a run's harness; Claude Code's for an older row (no harness) or an unknown name. */
export function harnessFailures(harness: string | null | undefined): HarnessFailureTexts {
  return (harness && BY_HARNESS[harness]) || CLAUDE_FAILURES;
}
