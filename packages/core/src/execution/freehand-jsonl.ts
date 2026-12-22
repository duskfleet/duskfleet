/**
 * Parser of Freehand's `freehand -p - --json` stream (issue #668), written against the runs captured
 * in `packages/mcp/test/fixtures/freehand/` (freehand 0.1.6, `schema: 1`). One JSON object per line:
 * `session` (the id Freehand picked), then per turn `model_call`, `reasoning` / `text` deltas,
 * `tool_start` / `tool_end`, and one last `result` (`status`, `summary`, `usage`).
 *
 * Freehand's own rule for the schema is "ignore what you do not know": unknown events and fields are
 * skipped. `parse_error` is kept for a line that is not a JSON object at all.
 */
import type { ExecutionEvent, TokenUsage } from "./types.js";

export interface FreehandStreamState {
  /** `session.id`: the id `--resume` takes. */
  sessionId: string | null;
  /** The last complete reply (the `text` deltas of one model call, joined). */
  lastAssistantText: string | null;
  /** `text` deltas of the model call being streamed. */
  text: string;
  toolCalls: number;
  /** Tool calls started and not ended yet, oldest first: the events carry no call id. */
  openTools: { id: string; name: string; command: string }[];
  /** The `result` event. */
  result: Record<string, unknown> | null;
  /** Lines read that were JSON objects. */
  lines: number;
}

export function createFreehandState(): FreehandStreamState {
  return {
    sessionId: null,
    lastAssistantText: null,
    text: "",
    toolCalls: 0,
    openTools: [],
    result: null,
    lines: 0,
  };
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** The buffered deltas as one message; none when they are blank. */
function flushText(state: FreehandStreamState): ExecutionEvent[] {
  const text = state.text;
  state.text = "";
  if (!text.trim()) return [];
  state.lastAssistantText = text;
  return [{ type: "assistant_text", text, agentId: null }];
}

/** Events for one stdout line; mutates `state`. */
export function ingestFreehandLine(state: FreehandStreamState, line: string): ExecutionEvent[] {
  if (!line.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [{ type: "parse_error", line: line.slice(0, 2000) }];
  }
  const ev = obj(parsed);
  if (!ev) return [{ type: "parse_error", line: line.slice(0, 2000) }];
  state.lines += 1;

  switch (str(ev["type"])) {
    case "session":
      state.sessionId = str(ev["id"]) ?? state.sessionId;
      return [
        {
          type: "init",
          sessionId: state.sessionId ?? "",
          model: null, // only the `result` names it
          tools: [],
          mcpServers: [],
          cliVersion: str(ev["version"]),
        },
      ];
    case "model_call":
      return flushText(state);
    case "text":
      state.text += str(ev["delta"]) ?? "";
      return [];
    case "retry":
      // The failed call is made again and its text is streamed again from the start.
      state.text = "";
      return [];
    case "tool_start": {
      const out = flushText(state);
      const name = str(ev["name"]) ?? "unknown";
      state.toolCalls += 1;
      const id = `tool-${state.toolCalls}`;
      state.openTools.push({ id, name, command: str(obj(ev["args"])?.["command"]) ?? "" });
      out.push({ type: "tool_use", name, id, input: ev["args"], agentId: null });
      return out;
    }
    case "tool_end": {
      const name = str(ev["name"]);
      const at = state.openTools.findIndex((t) => t.name === name);
      if (at === -1) return [];
      const [call] = state.openTools.splice(at, 1);
      if (!call || call.name !== "bash") return [];
      const output = str(ev["result"]);
      return [
        {
          type: "bash_result",
          toolUseId: call.id,
          command: call.command,
          output,
          isError: bashFailed(output),
          agentId: null,
        },
      ];
    }
    case "result": {
      const out = flushText(state);
      state.result = ev;
      return out;
    }
    default:
      return [];
  }
}

/**
 * A `bash` result ends in `[exit <code>, <seconds>s]`; one that never ran is a line starting with
 * `bash: ` (`bash: blocked by hook: ...`). Anything else is not called a failure.
 */
function bashFailed(output: string | null): boolean {
  if (output === null) return false;
  const exit = /\[exit (-?\d+), [^\]\n]*\]\s*$/.exec(output);
  return exit ? exit[1] !== "0" : output.startsWith("bash: ");
}

/** Session counters, as `result.usage` and the session's own `meta.json` name them. */
export type FreehandCounters = Record<string, unknown>;

export interface FreehandUsage {
  usage: TokenUsage;
  modelCalls: number | null;
  costUsd: number | null;
}

/**
 * What this run used. Freehand's counters are cumulative over the session, so a resumed run is the
 * `result.usage` minus the session's counters from before it (`before`); a resume whose counters
 * could not be read has unknown usage, never the whole session's. `input_tokens` includes the cached
 * and cache-written ones, `inputTokens` here is, as for Claude, the rest.
 *
 * The cost is Freehand's own price table. A model it does not know reports `0.0`, so a cost that is
 * not above zero is unknown (null), as is one the session marks incomplete (`costKnown: false`).
 */
export function freehandUsage(
  total: unknown,
  before: FreehandCounters | null,
  options: { resumed: boolean; costKnown: boolean },
): FreehandUsage {
  const t = obj(total);
  const of = (key: string): number | null => {
    const now = num(t?.[key]);
    if (now === null) return null;
    if (!options.resumed) return now;
    const was = num(before?.[key]);
    return was === null || now < was ? null : now - was;
  };
  const input = of("input_tokens");
  const cached = of("cached_tokens");
  const written = of("cache_write_tokens");
  const cost = of("cost_usd");
  return {
    usage: {
      inputTokens: input === null ? null : Math.max(0, input - (cached ?? 0) - (written ?? 0)),
      outputTokens: of("output_tokens"),
      cacheReadTokens: cached,
      cacheCreationTokens: written,
    },
    modelCalls: of("model_calls"),
    // Freehand rounds to 6 decimals; the subtraction brings float noise back.
    costUsd: options.costKnown && cost !== null && cost > 0 ? Math.round(cost * 1e6) / 1e6 : null,
  };
}

/**
 * `--resume <id>` named a session Freehand does not have: no JSON event, exit 2 and one stderr line,
 * `No single session matches '<id>' ...`.
 */
export function isFreehandSessionNotFound(stdoutLines: number, stderr: string): boolean {
  return stdoutLines === 0 && /^No single session matches /m.test(stderr);
}
