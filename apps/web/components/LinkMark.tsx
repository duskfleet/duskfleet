/**
 * DS-40 (#630): the drawn chevron that ends every go-to link, in place of a typed "→".
 * Decorative: the link's accessible name stays its label. The stroke is `currentColor`, so the
 * mark always takes the link's colour (accent, muted, warn). One 12-unit viewBox for both sizes:
 * at 10 px (12 px text) the 1.5 stroke scales to the 1.25 px of the frame.
 *
 * #653: the same chevron turned four ways. `right` (default) and `down` / `up` sit after their
 * label, `left` before it ("older", "back to Runs"); `lead` puts the gap on the label's side
 * (globals.css), also for the down chevron that opens the "N more · scroll" hints.
 */
export type LinkMarkDirection = "right" | "left" | "down" | "up";

/** The 12-unit chevron, redrawn per direction (no CSS rotation: the hover nudge owns `transform`). */
const PATHS: Record<LinkMarkDirection, string> = {
  right: "M4.5 2.5 8 6l-3.5 3.5",
  left: "M7.5 2.5 4 6l3.5 3.5",
  down: "M2.5 4.5 6 8l3.5-3.5",
  up: "M2.5 7.5 6 4l3.5 3.5",
};

export function LinkMark({
  small = false,
  direction = "right",
  lead = direction === "left",
}: {
  small?: boolean;
  direction?: LinkMarkDirection;
  /** The mark comes before its label (default for `left`): the gap moves to its right. */
  lead?: boolean;
}) {
  const box = small ? 10 : 12;
  const cls = ["link-mark", direction === "right" ? null : direction, lead ? "lead" : null, small ? "sm" : null]
    .filter(Boolean)
    .join(" ");
  return (
    <svg className={cls} width={box} height={box} viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <path
        d={PATHS[direction]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
