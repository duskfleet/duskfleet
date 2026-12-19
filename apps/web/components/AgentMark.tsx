import type { ReactNode } from "react";
import type { MarkView } from "@/lib/marks";

/** The sizes of `Agent/Mark` (DS-37): nothing is drawn below 16 px. */
export type AgentMarkSize = 16 | 20 | 24 | 32 | 48;

/*
 * One SVG on a 24-unit grid. The sun: the D at (5.2, 3.6), 15.2 x 16.8, a straight back, a 6.8
 * flat top and bottom and a half-round of radius 8.4. The sail: a triangular hole at (8.4, 7.2),
 * 8 wide x 10 tall, vertical edge on the left, cut with fill-rule evenodd so the tile shows through.
 */
const SUN = "M5.2 3.6H12A8.4 8.4 0 0 1 12 20.4H5.2Z";
const SAIL = "M8.4 7.2V17.2H16.4Z";
const RADIUS = 5.2;

/**
 * The agent mark (`Agent/Mark`, DS-37 version C): the agent's figure colour on its project's
 * ground. Decorative (`aria-hidden`): it always sits next to the agent's name. States: project;
 * none (the night tile with a 1 px inside `border/strong` outline); deleted (the same mark at 45 %);
 * skipped (no fill, a 1 px dashed outline, the sun in `border/strong`). No stroke on the sun.
 */
export function AgentMark({ mark, size }: { mark: MarkView; size: AgentMarkSize }) {
  const ground = mark.state === "skipped" ? "" : mark.ground ? ` ground-${mark.ground}` : " ground-night";
  const figure = mark.state === "skipped" ? "" : ` figure-${mark.figure}`;
  const outlined = mark.state === "none" || mark.state === "skipped" || (mark.state === "deleted" && !mark.ground);
  // 1 px in grid units at this size, drawn inside the tile's edge
  const px = 24 / size;
  const dash = size <= 20 ? 2 : 3;
  const n = (v: number) => Math.round(v * 1000) / 1000;
  return (
    <svg
      className={`agent-mark mark-${mark.state}${ground}${figure}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      {mark.state !== "skipped" && <rect className="am-tile" width="24" height="24" rx={RADIUS} />}
      {outlined && (
        <rect
          className="am-edge"
          x={n(px / 2)}
          y={n(px / 2)}
          width={n(24 - px)}
          height={n(24 - px)}
          rx={n(RADIUS - px / 2)}
          fill="none"
          strokeWidth={n(px)}
          strokeDasharray={mark.state === "skipped" ? `${n(dash * px)} ${n(2 * px)}` : undefined}
        />
      )}
      <path className="am-sun" d={`${SUN}${SAIL}`} fillRule="evenodd" />
    </svg>
  );
}

/** A mark before an agent name, 6 px apart; the name truncates, the mark never shrinks. */
export function AgentNamed({ mark, size, children }: { mark: MarkView; size: AgentMarkSize; children: ReactNode }) {
  return (
    <span className="agent-named">
      <AgentMark mark={mark} size={size} />
      <span>{children}</span>
    </span>
  );
}

/** The 12 px project swatch of the Agents group header (radius 3), decorative. */
export function ProjectSwatch({ ground }: { ground: string }) {
  return <span className={`project-swatch ground-${ground}`} aria-hidden="true" />;
}
