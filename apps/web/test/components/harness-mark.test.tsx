import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HarnessMark } from "../../components/HarnessMark";

// Compiled into .test-build/test/components/: the source marks are three levels up.
const assets = new URL("../../../assets/harness/", import.meta.url);
const pathOf = (svg: string) => /<path[^>]* d="([^"]+)"/.exec(svg)?.[1];

for (const name of ["claude", "copilot", "codex", "cursor"] as const) {
  test(`HarnessMark: ${name}, the shape of assets/harness/${name}.svg unmodified, decorative`, () => {
    const html = renderToStaticMarkup(<HarnessMark name={name} />);
    assert.equal(pathOf(html), pathOf(readFileSync(new URL(`${name}.svg`, assets), "utf8")));
    assert.match(html, new RegExp(`^<svg class="harness-mark mark-${name}" viewBox="0 0 24 24" aria-hidden="true"`));
  });
}

test("HarnessMark: claude in colour, the same shape as claude-color.svg", () => {
  const html = renderToStaticMarkup(<HarnessMark name="claude" color />);
  assert.match(html, /^<svg class="harness-mark mark-claude mark-color"/);
  assert.equal(pathOf(html), pathOf(readFileSync(new URL("claude-color.svg", assets), "utf8")));
});

test("HarnessMark: unknown, the dashed ring", () => {
  const html = renderToStaticMarkup(<HarnessMark name="unknown" />);
  assert.match(html, /class="harness-mark mark-unknown".*<circle [^>]*stroke-dasharray="2.6 2.3"/);
  assert.doesNotMatch(html, /<path/);
});

test("HarnessMark: slashed, the diagonal over the shape", () => {
  const html = renderToStaticMarkup(<HarnessMark name="copilot" slashed />);
  assert.match(html, /class="harness-mark mark-copilot mark-slashed".*<\/g><line class="mark-slash"/);
});
