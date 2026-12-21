import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunsOn } from "../../components/RunsOn";
import { harnessInfo } from "../../lib/harness";

const host = new Map<string, string | null>([
  ["claude", null],
  ["copilot", "GitHub Copilot CLI not found"],
  ["cursor", null],
]);
const model = <span className="model">sonnet</span>;

test("RunsOn: the default harness, the Claude colour mark before the model, no harness word", () => {
  const html = renderToStaticMarkup(
    <RunsOn info={harnessInfo(undefined, host)} model="sonnet">
      {model}
    </RunsOn>,
  );
  assert.match(
    html,
    /^<span class="runs-on" role="group" aria-label="Runs on claude, model sonnet" title="Runs on claude, model sonnet"><span class="runs-on-line"><svg class="harness-mark mark-claude mark-color" [^>]*>.*<\/svg><span class="model">sonnet<\/span><\/span><\/span>$/,
  );
});

test("RunsOn: an explicit claude looks exactly like the default", () => {
  const explicit = renderToStaticMarkup(<RunsOn info={harnessInfo("claude", host)} model="sonnet" />);
  assert.equal(explicit, renderToStaticMarkup(<RunsOn info={harnessInfo(undefined, host)} model="sonnet" />));
});

test("RunsOn: another harness this host has, its monochrome mark", () => {
  const html = renderToStaticMarkup(<RunsOn info={harnessInfo("cursor", host)} model="gpt-5" />);
  assert.match(html, /aria-label="Runs on cursor, model gpt-5"/);
  assert.match(html, /<svg class="harness-mark mark-cursor" /);
  assert.doesNotMatch(html, /runs-on-harness|flag/);
});

test("RunsOn: the effort level is part of the accessible name", () => {
  const html = renderToStaticMarkup(<RunsOn info={harnessInfo("claude", host)} model="opus" effort="high" />);
  assert.match(html, /aria-label="Runs on claude, model opus, effort high"/);
});

test("RunsOn: no model named, only the harness in the accessible name", () => {
  const html = renderToStaticMarkup(<RunsOn info={harnessInfo("claude", host)} model={null} />);
  assert.match(html, /aria-label="Runs on claude"/);
});

test("RunsOn: a harness whose CLI is missing, slashed monochrome mark, its name, the badge, the reason on hover", () => {
  const html = renderToStaticMarkup(<RunsOn info={harnessInfo("copilot", host)} model="sonnet" />);
  assert.match(html, /^<span class="runs-on runs-on-missing" role="group" aria-label="Runs on copilot, model sonnet"/);
  assert.match(html, /title="Runs on copilot, model sonnet\. GitHub Copilot CLI not found; set copilot\.binary/);
  assert.match(html, /<svg class="harness-mark mark-copilot mark-slashed"/);
  assert.match(html, /<\/svg><span class="runs-on-harness">copilot<\/span>/);
  assert.match(html, /<span class="flag bad runs-on-badge">not installed<\/span><\/span>$/);
});

test("RunsOn: claude missing on this host draws the monochrome mark, never the colour one", () => {
  const html = renderToStaticMarkup(<RunsOn info={harnessInfo("claude", new Map())} model="sonnet" />);
  assert.match(html, /<svg class="harness-mark mark-claude mark-slashed"/);
  assert.match(html, /<span class="flag bad runs-on-badge">not registered<\/span>/);
});

test("RunsOn: no account, no account segment (the CLI's default login)", () => {
  const html = renderToStaticMarkup(<RunsOn info={harnessInfo("claude", host)} model="sonnet" account={null} />);
  assert.doesNotMatch(html, /runs-on-sep|runs-on-account|account/);
});

test("RunsOn: an explicit account, ` · account` after the model, in the accessible name", () => {
  const html = renderToStaticMarkup(
    <RunsOn info={harnessInfo("claude", host)} model="sonnet" account={{ name: "work", missing: null }}>
      {model}
    </RunsOn>,
  );
  assert.match(html, /aria-label="Runs on claude, model sonnet, account work"/);
  assert.match(
    html,
    /<span class="model">sonnet<\/span><span class="runs-on-sep" aria-hidden="true">·<\/span><span class="runs-on-account">work<\/span><\/span><\/span>$/,
  );
});

test("RunsOn: credentials missing, the account in amber and the badge, the reason on hover", () => {
  const html = renderToStaticMarkup(
    <RunsOn
      info={harnessInfo("claude", host)}
      model="sonnet"
      account={{ name: "work", missing: "account work: its login directory does not exist" }}
    />,
  );
  assert.match(html, /title="Runs on claude, model sonnet, account work\. account work: its login directory/);
  assert.match(html, /<span class="runs-on-account warn-text">work<\/span>/);
  assert.match(html, /<span class="flag warn runs-on-badge">credentials not found<\/span><\/span>$/);
});

test("RunsOn: an unknown harness, the dashed ring and its name", () => {
  const html = renderToStaticMarkup(<RunsOn info={{ name: "gemini", missing: null }} model="pro" />);
  assert.match(html, /<svg class="harness-mark mark-unknown" .*<\/svg><span class="runs-on-harness">gemini<\/span>/);
  assert.doesNotMatch(html, /runs-on-missing|flag/);
});
