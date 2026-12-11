/** A denial as stored on the run (core's `DeniedTool`). */
export interface DeniedEntry {
  tool: string;
  summary: string | null;
  /** The tool_use event's name when it differs from `tool` (harness cursor, issue #551). */
  eventTool?: string;
}

/**
 * How a denial reads in the denied-calls list (`call`: `Bash(npm test)`) and in a tooltip line
 * (`line`: `Bash: npm test`). A denial stored in rule syntax (`eventTool` set, harness cursor)
 * already carries its argument: `Shell(git status)` is shown as is, never with the summary again.
 */
export function deniedLabel(d: DeniedEntry, style: "call" | "line"): string {
  if (d.eventTool || !d.summary) return d.tool;
  return style === "call" ? `${d.tool}(${d.summary})` : `${d.tool}: ${d.summary}`;
}

/** The timeline row fields markDenied reads and sets. */
export interface DeniableRow {
  toolName: string | null;
  detail: string;
  denied: boolean;
}

/**
 * The stream reports denials only in the final result (tool name + argument
 * summary), not on the tool_use event itself. Match them back onto the
 * timeline: same tool and same summary; a denial without summary matches the
 * last unmatched call of that tool. The tool is the event's name (`eventTool`)
 * when the denial is stored under another one, as Cursor's rule syntax is.
 */
export function markDenied<R extends DeniableRow>(rows: readonly R[], denied: readonly DeniedEntry[]): R[] {
  if (denied.length === 0) return [...rows];
  const pending = [...denied];
  const toolOf = (d: DeniedEntry) => d.eventTool ?? d.tool;
  const out = rows.map((r) => ({ ...r }));
  for (const r of out) {
    if (!r.toolName) continue;
    const idx = pending.findIndex(
      (d) =>
        toolOf(d) === r.toolName &&
        d.summary !== null &&
        r.detail !== "" &&
        (d.summary === r.detail || d.summary.endsWith(r.detail) || r.detail.endsWith(d.summary)),
    );
    if (idx >= 0) {
      r.denied = true;
      pending.splice(idx, 1);
    }
  }
  for (const d of pending.filter((d) => d.summary === null)) {
    const r = [...out].reverse().find((x) => x.toolName === toolOf(d) && !x.denied);
    if (r) r.denied = true;
  }
  return out;
}
