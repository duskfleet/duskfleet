import assert from "node:assert/strict";
import { test } from "node:test";
import { accountLocation, accountsView, usedByText } from "../lib/accounts.ts";
import { costCellView, runCostStatus, sumCostStatus } from "../lib/cost-cell.ts";

const exists = (p) => p === "/h/.claude-work";

test("accountLocation: a home that exists is found, one that does not is not, with the reason", () => {
  assert.deepEqual(accountLocation({ id: "work", harness: "claude", home: "/h/.claude-work" }, exists, {}), {
    found: true,
    missing: null,
  });
  const gone = accountLocation({ id: "old", harness: "claude", home: "/h/.gone" }, exists, {});
  assert.equal(gone.found, false);
  assert.match(gone.missing, /old: its login directory does not exist/);
});

test("accountLocation: a variable counts only when set and non-empty; its value is never returned", () => {
  const a = { id: "ci", harness: "codex", env: ["CODEX_CI_KEY"] };
  assert.equal(accountLocation(a, exists, { CODEX_CI_KEY: "sk-secret" }).found, true);
  const unset = accountLocation(a, exists, { CODEX_CI_KEY: "" });
  assert.equal(unset.found, false);
  assert.doesNotMatch(JSON.stringify(accountLocation(a, exists, { CODEX_CI_KEY: "sk-secret" })), /sk-secret/);
});

test("accountLocation: the CLI's default login has nothing to check", () => {
  assert.deepEqual(accountLocation({ id: "me", harness: "claude" }, exists, {}), { found: null, missing: null });
});

test("accountsView: kind, credential source, agents, month cost and the default logins per harness", () => {
  const v = accountsView({
    accounts: [
      { id: "work", harness: "claude", home: "/h/.claude-work" },
      { id: "client-a", harness: "claude", env: ["CLIENT_A_API_KEY"] },
    ],
    agents: [
      { id: "b", account: "work" },
      { id: "a", account: "work" },
      { id: "c" },
      { id: "d", harness: "copilot" },
      { id: "e", harness: "claude" },
    ],
    exists,
    env: {},
    displayPath: (p) => p.replace("/h", "~"),
    month: new Map([["client-a", { usd: 5.3, status: "estimated" }]]),
    defaultHarness: "claude",
  });
  assert.deepEqual(
    v.rows.map((r) => [r.id, r.kind, r.credentials, r.found, r.agents, r.monthUsd, r.monthStatus]),
    [
      ["work", "subscription login", { kind: "directory", path: "~/.claude-work" }, true, ["a", "b"], 0, "reported"],
      ["client-a", "API key", { kind: "variable", names: ["CLIENT_A_API_KEY"] }, false, [], 5.3, "estimated"],
    ],
  );
  assert.deepEqual(v.defaults, [
    { harness: "claude", agents: 2 },
    { harness: "copilot", agents: 1 },
  ]);
});

test("usedByText: two ids, then +n more", () => {
  assert.deepEqual(usedByText(["a", "b", "c", "d"]), { shown: "a, b", more: 2 });
  assert.deepEqual(usedByText(["a"]), { shown: "a", more: 0 });
});

test("runCostStatus: stored status first, older rows by billing, none while running", () => {
  assert.equal(runCostStatus({ status: "running", costUsd: null, billingType: null }), null);
  assert.equal(
    runCostStatus({ status: "completed", costUsd: 1, billingType: "api", costStatus: "unpriced" }),
    "unpriced",
  );
  assert.equal(runCostStatus({ status: "completed", costUsd: null, billingType: null }), "unpriced");
  assert.equal(runCostStatus({ status: "failed", costUsd: 1, billingType: "api" }), "reported");
  assert.equal(runCostStatus({ status: "completed", costUsd: 1, billingType: "subscription" }), "estimated");
});

test("sumCostStatus: estimated wins, then reported, then unpriced; no runs is a reported $0", () => {
  assert.equal(sumCostStatus({ reportedRuns: 3, estimatedRuns: 1, unpricedRuns: 0 }), "estimated");
  assert.equal(sumCostStatus({ reportedRuns: 1, estimatedRuns: 0, unpricedRuns: 4 }), "reported");
  assert.equal(sumCostStatus({ reportedRuns: 0, estimatedRuns: 0, unpricedRuns: 4 }), "unpriced");
  assert.equal(sumCostStatus({ reportedRuns: 0, estimatedRuns: 0, unpricedRuns: 0 }), "reported");
});

test("accountsView: an endpoint account (base_url) is local, a login is not (#667)", () => {
  const { rows } = accountsView({
    accounts: [
      { id: "ollama", harness: "claude", baseUrl: "http://localhost:11434" },
      { id: "work", harness: "claude", home: "/h/.claude-work" },
    ],
    agents: [],
    exists,
    env: {},
    displayPath: (p) => p,
    month: new Map(),
    defaultHarness: "claude",
  });
  assert.deepEqual(
    rows.map((r) => r.local),
    [true, false],
  );
});

test("costCellView: an unpriced cost is a dash, never $0", () => {
  assert.equal(costCellView("$0", "unpriced").value, "—");
  assert.equal(costCellView("$0", "unpriced").note, "no cost reported");
  assert.equal(costCellView("$0.400", "estimated").value, "~$0.400");
  assert.equal(costCellView("$0.400", "estimated").note, "estimated");
  assert.equal(costCellView("$1.44", "reported").value, "$1.44");
  assert.equal(costCellView("$1.44", "reported").note, null);
});
