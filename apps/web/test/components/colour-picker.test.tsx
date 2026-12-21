import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ColourPickerView } from "../../components/ColourPicker";

const on = { open: () => {}, close: () => {}, closed: () => {}, pick: () => {} };

const projectView = (error: string | null = null) =>
  renderToStaticMarkup(
    <ColourPickerView
      kind="project"
      id="duskfleet"
      ground="indigo"
      options={[
        { colour: "indigo", current: true, usedBy: [] },
        { colour: "teal", current: false, usedBy: ["website"] },
        { colour: "moss", current: false, usedBy: [] },
      ]}
      sharedWith={[]}
      pending={false}
      error={error}
      on={on}
    />,
  );

test("ColourPicker: the Colour button opens a labelled modal dialog", () => {
  const html = projectView();
  assert.match(
    html,
    /^<button type="button" class="colour-btn" aria-haspopup="dialog" aria-label="Colour of duskfleet">Colour<\/button><dialog class="colour-pop" aria-labelledby="colour-project-duskfleet"><h3 id="colour-project-duskfleet">Project colour · duskfleet<\/h3>/,
  );
});

test("ColourPicker (project): ground swatches with their names, the current one pressed, a used one labelled", () => {
  const html = projectView();
  assert.match(
    html,
    /<button type="button" class="cp-option" aria-pressed="true" title="indigo"><span class="cp-chip ground-indigo" aria-hidden="true"><\/span><span class="cp-name">indigo<\/span><span class="cp-used">current<\/span><\/button>/,
  );
  assert.match(
    html,
    /aria-pressed="false" title="teal, used by website">[\s\S]*?<span class="cp-used">used: website<\/span>/,
  );
  assert.match(html, /<span class="cp-name">moss<\/span><\/button>/);
  assert.match(html, /<button type="button">Pick for me<\/button>/);
  assert.doesNotMatch(html, /role="alert"/);
});

test("ColourPicker: a refused write shows its message", () => {
  assert.match(projectView("unknown project"), /<span class="cp-error" role="alert">unknown project<\/span>/);
});

test("ColourPicker (agent): figures as marks on the project's tile, shared colour named", () => {
  const html = renderToStaticMarkup(
    <ColourPickerView
      kind="agent"
      id="reviewer"
      ground="indigo"
      options={[
        { colour: "chalk", current: false, usedBy: ["dev"] },
        { colour: "lemon", current: true, usedBy: ["triage"] },
      ]}
      sharedWith={["triage"]}
      pending={true}
      error={null}
      on={on}
    />,
  );
  assert.match(html, /<h3 id="colour-agent-reviewer">Colour of &quot;reviewer&quot;<\/h3>/);
  assert.match(html, /Project ground: indigo\.[^<]*lemon is shared with triage\./);
  assert.match(html, /class="cp-grid figures"/);
  assert.match(html, /<svg class="agent-mark mark-project ground-indigo figure-chalk" width="32"/);
  assert.match(html, /<span class="cp-used">used: dev<\/span>/);
  assert.match(html, /aria-pressed="true" disabled="" title="lemon, used by triage"/);
});

test("ColourPicker (agent, no project): the marks stand on the night tile", () => {
  const html = renderToStaticMarkup(
    <ColourPickerView
      kind="agent"
      id="solo"
      ground={null}
      options={[{ colour: "aqua", current: true, usedBy: [] }]}
      sharedWith={[]}
      pending={false}
      error={null}
      on={on}
    />,
  );
  assert.match(html, /No project: the night tile\./);
  assert.match(html, /class="agent-mark mark-none ground-night figure-aqua"/);
});
