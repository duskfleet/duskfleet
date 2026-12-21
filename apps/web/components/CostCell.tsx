import type { CostStatus } from "@duskfleet/core";
import { costCellView } from "@/lib/cost-cell";
import { billingNote, fmtCost } from "@/lib/format";

/**
 * DS-35 `Cost/Cell` (issue #499): the amount on its line, then a faint note when it is not exact
 * ("estimated") or not known at all ("no cost reported", with an em dash, never `$0`). With
 * `billingType` local (#667) the tooltip says nobody pays, not that the CLI reports no cost.
 */
export function CostCell({
  usd,
  status,
  billingType,
}: {
  usd: number | null | undefined;
  status: CostStatus;
  billingType?: Parameters<typeof billingNote>[0];
}) {
  const view = costCellView(fmtCost(usd ?? 0), status, billingType === "local" ? billingNote(billingType) : null);
  return (
    <span className={`cost-cell cost-${view.status}`} title={view.title}>
      <span className="cost-value">{view.value}</span>
      {view.note && <span className="cost-note">{view.note}</span>}
    </span>
  );
}
