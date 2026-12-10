import type { EffortView } from "@/lib/effort";

/**
 * The reasoning effort as a suffix tag on the model (DS-36, issue #593): `set` on panel-2 in muted
 * text, `override` outlined in the accent (the outline is the non-colour cue), `default` outlined
 * in faint text. Tables pass `detail={false}`: no level set = no tag at all; the agent and run
 * pages show the outlined `default` tag. The visible level is hidden from screen readers, which
 * read the full label ("effort max, overridden for this run (agent: high)") instead.
 */
export function EffortTag({ view, detail = false }: { view: EffortView; detail?: boolean }) {
  if (view.style === "default" && !detail) return null;
  return (
    <span className={`effort-tag effort-${view.style}`} title={view.label}>
      <span aria-hidden="true">{view.level ?? "default"}</span>
      <span className="sr-only">{view.label}</span>
    </span>
  );
}
