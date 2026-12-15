import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { UsageTile } from "../../components/UsageTile";
import { type UsageWindow, usageView } from "../../lib/usage";

// The cases of issue #635's "Text of every case" table.
const base: UsageWindow = {
  runs: 260,
  previousRuns: 220,
  estimatedUsd: 0,
  estimatedRuns: 0,
  reportedUsd: 0,
  reportedRuns: 0,
  unpricedRuns: 0,
  harnesses: ["claude"],
};
const plan: UsageWindow = { ...base, estimatedUsd: 412.8, estimatedRuns: 260 };
const several: UsageWindow = {
  ...base,
  estimatedUsd: 371.6,
  estimatedRuns: 48,
  unpricedRuns: 212,
  harnesses: ["claude", "codex"],
};

const render = (u: UsageWindow, filtered = false) =>
  renderToStaticMarkup(<UsageTile view={usageView(u, filtered)} href="/costs" />);
/** The visible text, tags and the screen-reader-only sentence dropped. */
const text = (html: string) =>
  html
    .replace(/<span class="sr-only">[^<]*<\/span>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&");

test("UsageTile: the tile is one link to Costs, label Usage, the three lines and no fourth", () => {
  const html = render(plan);
  assert.match(html, /^<a href="\/costs" class="stat tile-link usage"/);
  assert.match(html, /<div class="label">Usage<\/div>/);
  assert.match(html, /<span class="tile-more">Costs<svg/);
  assert.equal(html.match(/<div class="(usage-head|usage-money|sub usage-note)"/g)?.length, 3);
});

test("UsageTile: case 1, Claude Code only on a plan", () => {
  assert.equal(text(render(plan)), "UsageCosts260 runslast 30 days(+18%)$412.80 API valueincluded in your Claude plan");
});

test("UsageTile: case 2, several harnesses: harness-neutral plan note and the not-priced count", () => {
  assert.match(text(render(several)), /\$371\.60 API valuein your plan · 212 runs not priced$/);
});

test("UsageTile: case 3, no priced run: no dollar amount, never $0.00", () => {
  const html = render({ ...base, runs: 212, previousRuns: 189, unpricedRuns: 212, harnesses: ["codex"] });
  assert.match(text(html), /212 runslast 30 days\(\+12%\)no dollar cost reportedall 212 runs not priced$/);
  assert.doesNotMatch(html, /\$0/);
});

test("UsageTile: case 4, API key: spent, billed to your API key", () => {
  assert.match(
    text(render({ ...base, reportedUsd: 412.8, reportedRuns: 260 })),
    /\$412\.80 spentbilled to your API key$/,
  );
});

test("UsageTile: case 4b, API key and other harnesses", () => {
  const u = { ...base, reportedUsd: 371.6, reportedRuns: 48, unpricedRuns: 212, harnesses: ["claude", "copilot"] };
  assert.match(text(render(u)), /\$371\.60 spenton your API key · 212 runs not priced$/);
});

test("UsageTile: case 5, mixed billing: billed · API value, API value in your plan", () => {
  const u = { ...base, reportedUsd: 41.2, reportedRuns: 20, estimatedUsd: 371.6, estimatedRuns: 240 };
  assert.match(text(render(u)), /\$41\.20 billed · \$371\.60 API valueAPI value in your plan$/);
});

test("UsageTile: mixed billing with other harnesses reads as case 2", () => {
  const u = { ...several, reportedUsd: 41.2, reportedRuns: 20 };
  assert.match(text(render(u)), /in your plan · 212 runs not priced$/);
});

test("UsageTile: zero runs: no comparison, nothing to price yet, no line 3", () => {
  const html = render({ ...base, runs: 0, previousRuns: 40 });
  assert.equal(text(html), "UsageCosts0 runslast 30 daysnothing to price yet");
  assert.doesNotMatch(html, /usage-note|usage-change/);
});

test("UsageTile: very large: thousands separators on the count, the percent and the amount", () => {
  const u = { ...plan, runs: 12480, previousRuns: 4000, estimatedUsd: 12480.55, estimatedRuns: 12480 };
  assert.match(text(render(u)), /12,480 runslast 30 days\(\+212%\)\$12,480\.55 API value/);
});

test("UsageTile: filter on: in this filter leads line 3, without 'included'; a decrease uses U+2212", () => {
  const u = { ...plan, runs: 64, previousRuns: 67, estimatedUsd: 58.1, estimatedRuns: 64 };
  const html = render(u, true);
  assert.match(text(html), /64 runslast 30 days\(−4%\)\$58\.10 API valuein this filter · in your Claude plan$/);
  assert.match(html, /title="−4% runs vs previous 30 days"/);
});

test("UsageTile: filter on with nothing else for line 3 still says in this filter", () => {
  assert.match(text(render(base, true)), /no dollar cost reportedin this filter$/);
});

test("UsageTile: no change shows (0%)", () => {
  assert.match(text(render({ ...plan, previousRuns: 260 })), /last 30 days\(0%\)/);
});

test("UsageTile: no previous data: no parentheses", () => {
  const html = render({ ...plan, runs: 38, previousRuns: 0, estimatedUsd: 38.4, estimatedRuns: 38 });
  assert.match(text(html), /38 runslast 30 days\$38\.40 API value/);
  assert.doesNotMatch(html, /usage-change/);
});

test("UsageTile: the comparison carries its sentence as tooltip and accessible name, the sign hidden from readers", () => {
  const html = render(plan);
  assert.match(
    html,
    /<span class="usage-change" title="\+18% runs vs previous 30 days"><span aria-hidden="true">\(\+18%\)<\/span><span class="sr-only">\+18% runs vs previous 30 days<\/span><\/span>/,
  );
});

test("UsageTile: never the old fixed subscription wording", () => {
  for (const u of [plan, several]) assert.doesNotMatch(render(u), /Claude subscription/);
});
