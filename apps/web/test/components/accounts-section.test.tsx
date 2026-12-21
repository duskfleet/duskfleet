import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AccountsSection } from "../../components/AccountsSection";
import type { AccountsView } from "../../lib/accounts";

const populated: AccountsView = {
  rows: [
    {
      id: "work",
      harness: "claude",
      kind: "subscription login",
      credentials: { kind: "directory", path: "~/.claude-work" },
      found: true,
      missing: null,
      agents: ["df-designer", "df-planner", "x", "y"],
      monthUsd: 42.1,
      monthStatus: "reported",
    },
    {
      id: "client-a",
      harness: "claude",
      kind: "API key",
      credentials: { kind: "variable", names: ["CLIENT_A_API_KEY"] },
      found: false,
      missing: "account client-a: CLIENT_A_API_KEY is not set",
      agents: [],
      monthUsd: 0,
      monthStatus: "unpriced",
    },
  ],
  defaults: [{ harness: "claude", agents: 9 }],
};

test("AccountsSection: populated, one row per account with its seven columns", () => {
  const html = renderToStaticMarkup(<AccountsSection view={populated} />);
  for (const h of ["Account", "Harness", "Kind", "Credentials from", "Location", "Used by", "This month"])
    assert.match(html, new RegExp(`<th scope="col">${h}</th>`));
  assert.equal((html.match(/<tr class="acct-row">/g) ?? []).length, 2);
  assert.match(html, /<span class="acct-cred-kind">directory<\/span><code>~\/\.claude-work<\/code>/);
  assert.match(html, /<span class="acct-cred-kind">variable name<\/span><code>CLIENT_A_API_KEY<\/code>/);
  assert.match(html, /<td class="acct-location"><span class="flag ok">found<\/span><\/td>/);
  assert.match(html, /<td class="acct-location"><span class="flag warn" title="[^"]+">not found<\/span><\/td>/);
  assert.match(html, /<code>df-designer, df-planner<\/code><span class="acct-more">\+2 more<\/span>/);
  assert.match(html, /no agent uses it/);
  assert.match(html, /\$42\.10/);
  assert.match(html, /no cost reported/);
  assert.match(html, /Default logins: .*claude · 9 agents/);
  assert.match(html, /<span class="flag quiet">read-only<\/span>/);
});

test("AccountsSection: empty, the sentence, the accounts: snippet and how an agent names one", () => {
  const html = renderToStaticMarkup(<AccountsSection view={{ rows: [], defaults: [] }} />);
  assert.match(html, /No accounts configured: every harness uses its default login on this host\./);
  assert.match(
    html,
    /<pre class="acct-snippet"><code># duskfleet.yaml\naccounts:\n {2}work: \{ harness: claude, home: ~\/\.claude-work \}<\/code><\/pre>/,
  );
  assert.match(html, /<code>account: work<\/code>/);
  assert.doesNotMatch(html, /<table/);
});
