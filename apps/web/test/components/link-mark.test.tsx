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
