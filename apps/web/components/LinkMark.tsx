/**
 * DS-40 (#630): the drawn chevron that ends every go-to link, in place of a typed "→".
 * Decorative: the link's accessible name stays its label. The stroke is `currentColor`, so the
 * mark always takes the link's colour (accent, muted, warn). One 12-unit viewBox for both sizes:
 * at 10 px (12 px text) the 1.5 stroke scales to the 1.25 px of the frame.
 */
export function LinkMark({ small = false }: { small?: boolean }) {
  const box = small ? 10 : 12;
  return (
    <svg
      className={small ? "link-mark sm" : "link-mark"}
      width={box}
      height={box}
      viewBox="0 0 12 12"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4.5 2.5 8 6l-3.5 3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
