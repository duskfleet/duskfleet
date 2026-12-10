import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EffortTag } from "../../components/EffortTag";
import { effortView } from "../../lib/effort";

test("EffortTag: a level the agent sets, the set style", () => {
  assert.equal(
    renderToStaticMarkup(<EffortTag view={effortView("agent", "high")} />),
    '<span class="effort-tag effort-set" title="effort high"><span aria-hidden="true">high</span><span class="sr-only">effort high</span></span>',
  );
});

test("EffortTag: an override, outlined, says so in the tooltip and accessible name", () => {
  assert.equal(
    renderToStaticMarkup(<EffortTag view={effortView("run", "max", "high")} />),
    '<span class="effort-tag effort-override" title="effort max, overridden for this run (agent: high)"><span aria-hidden="true">max</span><span class="sr-only">effort max, overridden for this run (agent: high)</span></span>',
  );
});

test("EffortTag: no level on a detail page, the outlined default tag", () => {
  assert.equal(
    renderToStaticMarkup(<EffortTag view={effortView("agent", null)} detail />),
    '<span class="effort-tag effort-default" title="effort default"><span aria-hidden="true">default</span><span class="sr-only">effort default</span></span>',
  );
});

test("EffortTag: no level in a table, no tag at all", () => {
  assert.equal(renderToStaticMarkup(<EffortTag view={effortView("run", null, "high")} />), "");
});
