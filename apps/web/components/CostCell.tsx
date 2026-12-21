import type { CostStatus } from "@duskfleet/core";
import { costCellView } from "@/lib/cost-cell";
import { fmtCost } from "@/lib/format";

/**
 * DS-35 `Cost/Cell` (issue #499): the amount on its line, then a faint note when it is not exact
 * ("estimated") or not known at all ("no cost reported", with an em dash, never `$0`).
 */
export function CostCell({ usd, status }: { usd: number | null | undefined; status: CostStatus }) {
  const view = costCellView(fmtCost(usd ?? 0), status);
  return (
    <span className={`cost-cell cost-${view.status}`} title={view.title}>
      <span className="cost-value">{view.value}</span>
      {view.note && <span className="cost-note">{view.note}</span>}
    </span>
  );
}
