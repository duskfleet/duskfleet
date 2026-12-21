import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentMark, type AgentMarkSize, AgentNamed, ProjectSwatch } from "../../components/AgentMark";
import type { MarkView } from "../../lib/marks";

const SUN_AND_SAIL = "M5.2 3.6H12A8.4 8.4 0 0 1 12 20.4H5.2ZM8.4 7.2V17.2H16.4Z";
const project: MarkView = { state: "project", ground: "teal", figure: "lemon" };
const none: MarkView = { state: "none", ground: null, figure: "aqua" };

test("AgentMark: project, the sun in the agent colour on the project ground, the sail an evenodd hole, no stroke", () => {
  const html = renderToStaticMarkup(<AgentMark mark={project} size={20} />);
  assert.equal(
    html,
    `<svg class="agent-mark mark-project ground-teal figure-lemon" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect class="am-tile" width="24" height="24" rx="5.2"></rect><path class="am-sun" d="${SUN_AND_SAIL}" fill-rule="evenodd"></path></svg>`,
  );
});

test("AgentMark: no project, the night tile with a 1 px inside outline", () => {
  const html = renderToStaticMarkup(<AgentMark mark={none} size={24} />);
  assert.match(html, /class="agent-mark mark-none ground-night figure-aqua"/);
  assert.match(
    html,
    /<rect class="am-edge" x="0.5" y="0.5" width="23" height="23" rx="4.7" fill="none" stroke-width="1"><\/rect>/,
  );
});

test("AgentMark: deleted, the normal mark with the deleted class (45 % in CSS)", () => {
  const html = renderToStaticMarkup(<AgentMark mark={{ ...project, state: "deleted" }} size={16} />);
  assert.match(html, /^<svg class="agent-mark mark-deleted ground-teal figure-lemon" width="16"/);
  assert.doesNotMatch(html, /am-edge/);
});

test("AgentMark: skipped, no tile fill, a dashed outline (2/2 up to 20 px, 3/2 above), the sail open", () => {
  const small = renderToStaticMarkup(
    <AgentMark mark={{ state: "skipped", ground: null, figure: "chalk" }} size={16} />,
  );
  assert.match(small, /^<svg class="agent-mark mark-skipped" width="16"/);
  assert.doesNotMatch(small, /am-tile/);
  assert.match(small, /stroke-width="1.5" stroke-dasharray="3 3"/);
  assert.match(small, new RegExp(`d="${SUN_AND_SAIL.replace(/\./g, "\\.")}" fill-rule="evenodd"`));
  const big = renderToStaticMarkup(<AgentMark mark={{ state: "skipped", ground: null, figure: "chalk" }} size={48} />);
  assert.match(big, /stroke-width="0.5" stroke-dasharray="1.5 1"/);
});

for (const size of [16, 20, 24, 32, 48] as AgentMarkSize[]) {
  test(`AgentMark: ${size} px, the same 24-unit grid scaled`, () => {
    const html = renderToStaticMarkup(<AgentMark mark={project} size={size} />);
    assert.match(html, new RegExp(`width="${size}" height="${size}" viewBox="0 0 24 24"`));
  });
}

test("AgentNamed: the mark, then the name in its own truncating span", () => {
  const html = renderToStaticMarkup(
    <AgentNamed mark={project} size={16}>
      dev
    </AgentNamed>,
  );
  assert.match(
    html,
    /^<span class="agent-named"><svg class="agent-mark[^"]*" width="16"[\s\S]*<\/svg><span>dev<\/span><\/span>$/,
  );
});

test("ProjectSwatch: a decorative swatch in the project's ground", () => {
  assert.equal(
    renderToStaticMarkup(<ProjectSwatch ground="berry" />),
    '<span class="project-swatch ground-berry" aria-hidden="true"></span>',
  );
});
