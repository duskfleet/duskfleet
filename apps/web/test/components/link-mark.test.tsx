import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LinkMark } from "../../components/LinkMark";

test("LinkMark at 14 px text: a 12 px decorative chevron drawn in the link colour", () => {
  const html = renderToStaticMarkup(<LinkMark />);
  assert.match(html, /^<svg class="link-mark" width="12" height="12" viewBox="0 0 12 12"/);
  assert.match(html, /aria-hidden="true"/);
  assert.match(html, /focusable="false"/);
  assert.match(html, /stroke="currentColor"/);
  assert.match(html, /stroke-width="1.5"/);
  assert.doesNotMatch(html, /→/);
});

test("LinkMark at 12 px text: the 10 px box (the 1.5 stroke scales to 1.25)", () => {
  const html = renderToStaticMarkup(<LinkMark small />);
  assert.match(html, /^<svg class="link-mark sm" width="10" height="10" viewBox="0 0 12 12"/);
});

test("LinkMark left (#653): the same chevron mirrored, before its label, the gap on the label's side", () => {
  const html = renderToStaticMarkup(<LinkMark direction="left" />);
  assert.match(html, /^<svg class="link-mark left lead" width="12" height="12" viewBox="0 0 12 12"/);
  assert.match(html, /d="M7.5 2.5 4 6l3.5 3.5"/);
  assert.match(html, /aria-hidden="true"/);
  assert.doesNotMatch(html, /←/);
});

test("LinkMark down (#653): points down, after its label by default", () => {
  const html = renderToStaticMarkup(<LinkMark direction="down" />);
  assert.match(html, /^<svg class="link-mark down" width="12" height="12"/);
  assert.match(html, /d="M2.5 4.5 6 8l3.5-3.5"/);
  assert.doesNotMatch(html, /↓/);
});

test("LinkMark up (#653): points up, after its label", () => {
  const html = renderToStaticMarkup(<LinkMark direction="up" />);
  assert.match(html, /^<svg class="link-mark up" width="12" height="12"/);
  assert.match(html, /d="M2.5 7.5 6 4l3.5 3.5"/);
  assert.doesNotMatch(html, /↑/);
});

test("LinkMark down, lead and small (#653): the hint mark before '2 more · scroll'", () => {
  const html = renderToStaticMarkup(<LinkMark direction="down" lead small />);
  assert.match(html, /^<svg class="link-mark down lead sm" width="10" height="10" viewBox="0 0 12 12"/);
});

test("LinkMark before a label adds nothing to the link's accessible name", () => {
  const html = renderToStaticMarkup(
    <a className="chip-link" href="/runs/r0">
      <LinkMark direction="left" />
      older
    </a>,
  );
  assert.match(html, /<svg class="link-mark left lead"[^>]*aria-hidden="true"[^>]*>.*<\/svg>older<\/a>$/);
  assert.doesNotMatch(html, /<title>|aria-label/);
});

test("LinkMark in an amber row takes the row's warn colour: it never sets a colour of its own", () => {
  const html = renderToStaticMarkup(
    <a className="go-link" href="/x" style={{ color: "var(--warn)" }}>
      all runs
      <LinkMark />
    </a>,
  );
  assert.match(html, /style="color:var\(--warn\)">all runs<svg class="link-mark"/);
  assert.doesNotMatch(html, /fill="#|stroke="#|color:#/);
});
