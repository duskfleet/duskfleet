import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CronSummary } from "../../components/CronSummary";

test("CronSummary: a described cron, the chip then the description", () => {
  assert.equal(
    renderToStaticMarkup(
      <CronSummary cron="*/20 8-20 * * 1-5" cronHuman="weekdays 08–20, every 20 min" timeZone="Europe/London" />,
    ),
    '<span class="cron-chip" title="cron &quot;*/20 8-20 * * 1-5&quot; evaluated in Europe/London">*/20 8-20 * * 1-5</span><span title="Europe/London">weekdays 08–20, every 20 min</span>',
  );
});

test("CronSummary: no description, the chip alone (the expression is never printed twice)", () => {
  const html = renderToStaticMarkup(<CronSummary cron="0 9 1 * *" cronHuman={null} timeZone="Europe/London" />);
  assert.equal(
    html,
    '<span class="cron-chip" title="cron &quot;0 9 1 * *&quot; evaluated in Europe/London">0 9 1 * *</span>',
  );
  assert.equal(html.split(">0 9 1 * *<").length - 1, 1);
});
