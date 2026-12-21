import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CostCell } from "../../components/CostCell";

test("CostCell: reported, the exact amount and no note", () => {
  const html = renderToStaticMarkup(<CostCell usd={1.44} status="reported" />);
  assert.equal(
    html,
    '<span class="cost-cell cost-reported" title="$1.44"><span class="cost-value">$1.44</span></span>',
  );
});

test("CostCell: estimated, a tilde and the faint note", () => {
  const html = renderToStaticMarkup(<CostCell usd={5.3} status="estimated" />);
  assert.match(html, /^<span class="cost-cell cost-estimated" title="\$5\.30 estimated: /);
  assert.match(html, /<span class="cost-value">~\$5\.30<\/span><span class="cost-note">estimated<\/span>/);
});

test("CostCell: unpriced, an em dash and no cost reported, never $0", () => {
  const html = renderToStaticMarkup(<CostCell usd={0} status="unpriced" />);
  assert.match(html, /<span class="cost-value">—<\/span><span class="cost-note">no cost reported<\/span>/);
  assert.doesNotMatch(html, /\$0/);
});

test("CostCell: unpriced, the tooltip blames the CLI only when the run was not local (#667)", () => {
  const local = renderToStaticMarkup(<CostCell usd={null} status="unpriced" billingType="local" />);
  assert.match(local, /title="Local model run: on your own model server, billed to nobody"/);
  assert.doesNotMatch(local, /does not report one/);
  const other = renderToStaticMarkup(<CostCell usd={null} status="unpriced" billingType="subscription" />);
  assert.match(other, /title="No cost reported: this CLI does not report one"/);
});
