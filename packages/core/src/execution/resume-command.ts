/**
 * The command a human types to open a run's session again (issue #547): `get_run`'s
 * `resumeCommand` and the dashboard's run page. One form per harness, each the resume form its
 * adapter uses (claude-code.ts, copilot.ts, codex.ts, cursor.ts, freehand.ts); null for a run without a
 * session id or of a harness Duskfleet ships no adapter for. Run it inside the run's project.
 */
import path from "node:path";
import { DEFAULT_HARNESS } from "../config/types.js";
import type { Run } from "../observability/run.js";
import { CODEX_SANDBOX_BY_MODE, tomlString } from "./codex.js";
import { cursorConfigDir } from "./cursor.js";
import { freehandHome } from "./freehand.js";
import { CODEX_HARNESS, COPILOT_HARNESS, CURSOR_HARNESS, FREEHAND_HARNESS } from "./harness.js";

export interface ResumeCommandContext {
  /** The data directory: a cursor or freehand session only exists in `<dataDir>/<harness>/<agent id>`. */
  dataDir: string;
}

/** One shell word: quoted only when it holds a character the shell would read. */
export function shellArg(arg: string): string {
  return arg === "" || /[^A-Za-z0-9_@%+=:,./-]/.test(arg) ? `'${arg.replace(/'/g, `'\\''`)}'` : arg;
}

export function resumeCommand(
  run: Pick<Run, "claudeSessionId" | "harness" | "agentId" | "permissionMode">,
  ctx: ResumeCommandContext,
): string | null {
  const id = run.claudeSessionId;
  if (!id) return null;
  const session = shellArg(id);
  switch (run.harness ?? DEFAULT_HARNESS) {
    case DEFAULT_HARNESS:
      return `claude --resume ${session}`;
    case COPILOT_HARNESS:
      // The resume form copilot.ts passes (`--resume=<id>`).
      return `copilot --resume=${session}`;
    case CODEX_HARNESS: {
      // codex.ts: a resume always carries the agent's sandbox (resume has no `-s`); read-only when unknown.
      const sandbox =
        (CODEX_SANDBOX_BY_MODE as Record<string, string>)[run.permissionMode] ?? CODEX_SANDBOX_BY_MODE.dontAsk;
      return `codex exec resume -c ${shellArg(`sandbox_mode=${tomlString(sandbox)}`)} ${session}`;
    }
    case CURSOR_HARNESS: {
      // The CLI keeps its sessions in the agent's own configuration directory (cursor.ts).
      const dir = cursorConfigDir(path.join(ctx.dataDir, "cursor"), run.agentId);
      return `CURSOR_CONFIG_DIR=${shellArg(dir)} cursor-agent --resume ${session}`;
    }
    case FREEHAND_HARNESS: {
      // The sessions are in the agent's own home (freehand.ts).
      const home = freehandHome(path.join(ctx.dataDir, "freehand"), run.agentId);
      return `FREEHAND_HOME=${shellArg(home)} freehand --resume ${session}`;
    }
    default:
      return null;
  }
}
