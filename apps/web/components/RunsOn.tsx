import type { ReactNode } from "react";
import { type HarnessInfo, runsOnView } from "@/lib/harness";
import { HarnessMark } from "./HarnessMark";

/**
 * DS-35 `Agent/RunsOn` without the account (issue #631; the account segment is #499): the harness
 * mark, then the model with its effort tag (`children`, as each surface already draws them), on one
 * line. The mark is decorative; the row carries "Runs on <harness>, model <model>[, effort <level>]"
 * as its accessible name and tooltip. The harness name is printed only when it has no mark (the
 * dashed ring) or this host cannot start it: then the mark is the monochrome one, dimmed and slashed,
 * the name in coral and a badge says why (`not installed` / `not registered`, the reason on hover).
 */
export function RunsOn({
  info,
  model,
  effort,
  children,
}: {
  info: HarnessInfo;
  /** The model as the label shows it (`default` when none is set; null = none named): the accessible name only. */
  model: string | null;
  /** The effort level shown after the model, if any: the accessible name only. */
  effort?: string | null;
  children?: ReactNode;
}) {
  const view = runsOnView(info, model, effort);
  const missing = info.missing;
  const title = missing ? `${view.label}. ${missing.reason}` : view.label;
  return (
    // biome-ignore lint/a11y/useSemanticElements: an inline label inside table cells and meta lines, not a form fieldset
    <span className={`runs-on${missing ? " runs-on-missing" : ""}`} role="group" aria-label={view.label} title={title}>
      <span className="runs-on-line">
        <HarnessMark name={view.mark} color={view.color} slashed={missing !== null} />
        {view.printName && <span className="runs-on-harness">{info.name}</span>}
        {children}
      </span>
      {missing && <span className="flag bad runs-on-badge">{missing.label}</span>}
    </span>
  );
}
