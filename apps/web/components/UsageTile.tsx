import Link from "next/link";
import type { UsageView } from "@/lib/usage";
import { LinkMark } from "./LinkMark";

/**
 * DS-39 Usage tile of the Runs page (issue #635; Figma 723:135 Dark, 3403:3287 Light): the run
 * count of the last 30 days with its change against the 30 days before, the money line in the
 * words of its cost_status, then the plan note and the not-priced count. Three lines, never a
 * fourth; the headline wraps the period under the count when it does not fit. The whole tile
 * opens /costs. The comparison carries its sentence ("+18% runs vs previous 30 days") as tooltip
 * and accessible name: its sign is not the only cue.
 */
export function UsageTile({ view, href }: { view: UsageView; href: string }) {
  return (
    <Link href={href} className="stat tile-link usage" title="Runs started in the last 30 days, and what they cost">
      <div className="stat-head">
        <div className="label">Usage</div>
        <span className="tile-more">
          Costs
          <LinkMark />
        </span>
      </div>
      <div className="usage-head">
        <span className="value">{view.count}</span>
        <span className="usage-period">
          {view.period}
          {view.comparison && (
            <span className="usage-change" title={view.comparisonLabel ?? undefined}>
              <span aria-hidden="true">{view.comparison}</span>
              <span className="sr-only">{view.comparisonLabel}</span>
            </span>
          )}
        </span>
      </div>
      <div className="usage-money">
        {view.money.none ??
          view.money.parts.map((p, i) => (
            <span key={p.basis}>
              {i > 0 && " · "}
              <span className="usage-amount">{p.amount}</span> {p.basis}
            </span>
          ))}
      </div>
      {view.note && <div className="sub usage-note">{view.note}</div>}
    </Link>
  );
}
