import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// DS-42 (#654): every table column is left-aligned, numbers included, with tabular figures; the
// Runs grid has fixed widths (padding included) and Run takes the rest.

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

/** The declarations of the first top-level rule whose selector list is exactly `selector`. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/,\s*/g, ",\\s*");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `no rule for ${selector}`);
  return match[1];
}

const NUMERIC_RULES = [
  ".runs td.num, .runs th.num, .runs td.when, .runs th.when",
  ".table td.num, .table th.num",
  ".att-table .num",
  ".ct-num",
  ".at-rate, .at-delta, .at-runs",
];

for (const selector of NUMERIC_RULES) {
  test(`${selector}: left-aligned with tabular figures`, () => {
    const body = rule(selector);
    assert.match(body, /text-align:\s*left;/);
    assert.doesNotMatch(body, /text-align:\s*right/);
    assert.match(body, /font-variant-numeric:\s*tabular-nums;/);
  });
}

test("Runs columns: 144 / 232 / 112 / 80 / 128 / 152, 848 px fixed, min width 848 + 200 for Run", () => {
  const widths = {
    ".runs .c-status": 144,
    ".runs .c-model": 232,
    ".runs .c-duration": 112,
    ".runs .c-turns": 80,
    ".runs .c-cost": 128,
    ".runs .c-when": 152,
  };
  let sum = 0;
  for (const [selector, px] of Object.entries(widths)) {
    assert.match(rule(selector), new RegExp(`width:\\s*${px}px;`), selector);
    sum += px;
  }
  assert.equal(sum, 848);
  assert.match(rule(".runs"), /min-width:\s*1048px;/);
});

test("Costs ranked table: spent, share, runs and avg/run columns of 50 / 40 / 34 / 56 px", () => {
  assert.match(
    rule(".ct-head, .ct-rows li, .ct-total"),
    /grid-template-columns:\s*13px 10px minmax\(0, 1fr\) 50px 40px 34px 56px;/,
  );
});
