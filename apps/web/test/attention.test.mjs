import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetPauseReason, CODEX_FAILURES, CURSOR_FAILURES, FAILURE_FIXES } from "@duskfleet/core";
import {
  ackKey,
  acksFor,
  applySeen,
  attentionBadge,
  attentionSections,
  dismissableKeys,
  loginCode,
  SECTION_KINDS,
  summaryChips,
} from "../lib/attention.ts";

const NOW = Date.parse("2026-11-05T22:45:00Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

let n = 0;
function run(over = {}) {
  n++;
  return {
    id: `r${n}`,
    agentId: "dev",
    status: "completed",
    createdAt: ago(over.minAgo ?? 10),
    endedAt: ago(over.minAgo ?? 10),
    durationMs: 30 * 60_000,
    toolCalls: 4,
    modelUsed: "claude-sonnet-4-20250514",
    modelRequested: null,
    error: null,
    errorCode: null,
    reviewReasons: [],
    deniedTools: [],
    projectLabel: "duskfleet",
    ...over,
  };
}

function schedule(over = {}) {
  return {
    id: "s1",
    name: "nightly",
    agentId: "dev",
    enabled: true,
    pausedReason: null,
    autoPausedAt: null,
    lastOutcome: "started",
    lastError: null,
    lastFiredAt: ago(30),
    theoreticalNextAt: ago(-60),
    firings: [],
    ...over,
  };
}

function budget(over = {}) {
  return {
    id: "b1",
    scope: "global",
    scopeId: null,
    amountUsd: 50,
    warnPercent: 80,
    hardStop: true,
    countedUsd: 42.5,
    percent: 85,
    state: "warn",
    periodStart: "2026-11-01T00:00:00.000Z",
    ...over,
  };
}

const sections = (input) => attentionSections({ now: NOW, runs: [], schedules: [], budgets: [], ...input });
const kinds = (s) => s.map((x) => x.kind);

test("nothing to see: no sections, no badge", () => {
  const s = sections({ runs: [run()], schedules: [schedule()], budgets: [budget({ state: "ok", percent: 10 })] });
  assert.deepEqual(s, []);
  assert.equal(attentionBadge(s), null);
});

test("three runs failed by one auth_required are one login item, not three, and not failed runs", () => {
  const runs = [
    run({ agentId: "a", status: "failed", errorCode: "auth_required", minAgo: 5 }),
    run({ agentId: "b", status: "failed", errorCode: "auth_required", minAgo: 6 }),
    run({ agentId: "c", status: "failed", errorCode: "auth_required", minAgo: 7 }),
  ];
  const s = sections({ runs });
  assert.deepEqual(kinds(s), ["login"]);
  const [item] = s[0].items;
  assert.equal(item.runs, 3);
  assert.deepEqual(item.agents, ["a", "b", "c"]);
  assert.equal(item.title, "claude CLI · 3 agents");
  assert.equal(item.fix, FAILURE_FIXES.auth_required);
  assert.deepEqual(attentionBadge(s), { count: 1, tone: "bad" });
});

test("login clears when a later run ends without that code", () => {
  const runs = [run({ minAgo: 1 }), run({ status: "failed", errorCode: "auth_required", minAgo: 5 })];
  assert.deepEqual(sections({ runs }), []);
});

test("loginCode: auth, quota and a binary not found; other codes stay with the agent", () => {
  assert.equal(loginCode({ status: "failed", error: null, errorCode: "provider_quota" }), "provider_quota");
  assert.equal(loginCode({ status: "failed", error: "spawn claude ENOENT", errorCode: null }), "claude_not_found");
  assert.equal(loginCode({ status: "failed", error: null, errorCode: "model_not_found" }), null);
  // A tool the CLI ran, quoted in its stderr, is not the CLI missing.
  assert.equal(loginCode({ status: "failed", error: "exit code 1: Error: spawn rg ENOENT", errorCode: null }), null);
});

test("login items follow the run's harness: one per harness and code, with that CLI's fix (#550)", () => {
  const runs = [
    run({ agentId: "c1", harness: "cursor", status: "failed", errorCode: "auth_required", minAgo: 2 }),
    run({ agentId: "a", status: "completed", minAgo: 3 }),
    run({ agentId: "c2", harness: "cursor", status: "failed", errorCode: "auth_required", minAgo: 4 }),
    run({ agentId: "x", harness: "codex", status: "failed", error: "spawn failed: spawn codex ENOENT", minAgo: 5 }),
    run({ agentId: "b", status: "failed", errorCode: "auth_required", minAgo: 6 }),
  ];
  const [login] = sections({ runs });
  assert.equal(login.kind, "login");
  const cursor = login.items.find((i) => i.harness === "cursor");
  assert.equal(cursor.title, "cursor CLI · 2 agents", "a later clean Claude run does not clear Cursor's error");
  assert.equal(cursor.key, "login:cursor:auth_required");
  assert.equal(cursor.fix, CURSOR_FAILURES.fixes.auth_required);
  assert.doesNotMatch(`${cursor.label} ${cursor.detail} ${cursor.fix}`, /claude/i);
  const codex = login.items.find((i) => i.harness === "codex");
  assert.equal(codex.badge, "Codex not found");
  assert.equal(codex.fix, CODEX_FAILURES.fixes.not_found);
  assert.doesNotMatch(`${codex.title} ${codex.detail} ${codex.fix}`, /claude/i);
  assert.equal(
    login.items.find((i) => i.harness === "claude"),
    undefined,
    "Claude's error was cleared by a later clean Claude run",
  );
});

test("failed runs: one item per agent with the count, orphaned and timed out named, newest first", () => {
  const runs = [
    run({ agentId: "a", status: "timed_out", minAgo: 5, toolCalls: 14 }),
    run({ agentId: "b", status: "failed", error: "orphaned: its owner serve@host:1 is gone", minAgo: 6 }),
    run({ agentId: "a", status: "timed_out", minAgo: 50 }),
  ];
  const s = sections({ runs });
  assert.deepEqual(kinds(s), ["failed"]);
  const [a, b] = s[0].items;
  assert.equal(a.agentId, "a");
  assert.equal(a.badge, "Timed out ×2");
  assert.equal(a.detail, "Timed out after 30 min, 14 tool calls");
  assert.equal(b.agentId, "b");
  assert.equal(b.badge, "Orphaned");
  assert.equal(b.detail, "orphaned: its owner serve@host:1 is gone");
  assert.deepEqual(attentionBadge(s), { count: 2, tone: "warn" });
});

test("needs review: completed runs with stored reasons; a later clean run of the agent clears its items", () => {
  const denied = run({
    agentId: "p",
    reviewReasons: ["permission_denied"],
    deniedTools: [{ tool: "Bash", summary: "gh api" }],
  });
  let s = sections({ runs: [denied] });
  assert.deepEqual(kinds(s), ["review"]);
  assert.equal(s[0].items[0].badge, "Needs review");
  assert.match(s[0].items[0].detail, /permission denied \(Bash refused\)/);
  s = sections({ runs: [run({ agentId: "p", minAgo: 1 }), denied] });
  assert.deepEqual(s, []);
});

test("an agent whose schedule was paused by hand has no run items", () => {
  const runs = [run({ status: "timed_out" })];
  assert.deepEqual(sections({ runs, schedules: [schedule({ enabled: false })] }), []);
});

test("items older than 48 hours are absent", () => {
  const old = 49 * 60;
  const s = sections({
    runs: [run({ status: "timed_out", minAgo: old })],
    schedules: [schedule({ enabled: false, pausedReason: "empty runs", autoPausedAt: ago(old) })],
  });
  assert.deepEqual(s, []);
});

test("schedules: auto-paused (with a reason) and in error show; resumed or fine do not", () => {
  const s = sections({
    schedules: [
      schedule({
        id: "auto",
        agentId: "x",
        enabled: false,
        pausedReason: "The last 3 ended runs were empty",
        autoPausedAt: ago(20),
      }),
      schedule({
        id: "err",
        agentId: "y",
        lastOutcome: "error",
        lastError: "project busy\nmore",
        lastFiredAt: ago(10),
      }),
      schedule({ id: "ok", agentId: "z" }),
    ],
  });
  assert.deepEqual(kinds(s), ["schedules"]);
  assert.deepEqual(
    s[0].items.map((i) => [i.scheduleId, i.badge, i.tone, i.detail]),
    [
      ["err", "Error", "bad", "project busy"],
      ["auto", "Auto-paused", "warn", "The last 3 ended runs were empty"],
    ],
  );
});

test("a budget pause (#546) is neither an auto-pause item nor a pause by hand", () => {
  const paused = schedule({
    enabled: false,
    pausedReason: budgetPauseReason({ scope: "agent", scopeId: "dev" }),
    autoPausedAt: ago(600), // left from an older auto-pause: still not an auto-pause now
    lastOutcome: "skipped_budget",
  });
  // No Auto-paused item; the agent's failed run still shows (nobody looked at it by hand).
  const s = sections({ runs: [run({ status: "timed_out" })], schedules: [paused] });
  assert.deepEqual(kinds(s), ["failed"]);
});

test("budgets: at the warning amber, a spent hard stop coral (and the badge coral)", () => {
  let s = sections({ budgets: [budget()] });
  assert.equal(s[0].items[0].badge, "Budget 85 %");
  assert.equal(s[0].items[0].title, "global · November");
  assert.match(s[0].items[0].detail, /^\$42\.50 of \$50\.00 spent; warns at 80 %, hard stop at 100 %$/);
  assert.equal(attentionBadge(s).tone, "warn");
  s = sections({ budgets: [budget({ state: "over", percent: 104, countedUsd: 52 })] });
  assert.equal(s[0].items[0].tone, "bad");
  assert.equal(attentionBadge(s).tone, "bad");
});

test("skipped busy: three or more in a row count, with the streak; a fire in between breaks it", () => {
  // Newest first, as defer_busy writes them: a deferred row precedes each skipped_busy one.
  const busy = (k) =>
    Array.from({ length: k }, (_, i) => [
      { firedAt: ago(60 * i + 10), outcome: "skipped_busy" },
      { firedAt: ago(60 * i + 40), outcome: "deferred" },
    ]).flat();
  let s = sections({ schedules: [schedule({ firings: [...busy(6), { firedAt: ago(500), outcome: "started" }] })] });
  assert.deepEqual(kinds(s), ["busy"]);
  assert.equal(s[0].items[0].badge, "Skipped busy ×6");
  assert.equal(s[0].items[0].at, ago(10));
  s = sections({ schedules: [schedule({ firings: [{ firedAt: ago(5), outcome: "deferred" }, ...busy(3)] })] });
  assert.equal(s[0].items[0].badge, "Skipped busy ×3");
  assert.equal(s[0].items[0].at, ago(10));
  s = sections({ schedules: [schedule({ firings: [{ firedAt: ago(5), outcome: "started" }, ...busy(5)] })] });
  assert.deepEqual(s, []);
  s = sections({ schedules: [schedule({ firings: busy(2) })] });
  assert.deepEqual(s, []);
});

test("sections keep the fixed order and the chips name each one", () => {
  const s = sections({
    runs: [
      run({ agentId: "q", status: "failed", errorCode: "provider_quota", minAgo: 1 }),
      run({ agentId: "t", status: "timed_out", minAgo: 2 }),
      run({ agentId: "r", reviewReasons: ["empty_run"], minAgo: 3 }),
    ],
    schedules: [
      schedule({ id: "p", agentId: "p", enabled: false, pausedReason: "review", autoPausedAt: ago(4) }),
      schedule({
        id: "b",
        agentId: "b",
        firings: [1, 2, 3].map((i) => ({ firedAt: ago(i), outcome: "skipped_busy" })),
      }),
    ],
    budgets: [budget()],
    skippedAgents: [skipped()],
    personaChanges: [persona({ scheduleId: "l" })],
  });
  assert.deepEqual(kinds(s), [...SECTION_KINDS]);
  assert.deepEqual(
    summaryChips(s).map((c) => [c.label, c.tone]),
    [
      ["1 login error", "bad"],
      ["1 agent file broken", "bad"],
      ["1 failed run", "bad"],
      ["1 needs review", "warn"],
      ["1 schedule paused", "warn"],
      ["1 persona changed", "warn"],
      ["1 budget warning", "warn"],
      ["1 skipped busy", "neutral"],
    ],
  );
  assert.deepEqual(attentionBadge(s), { count: 8, tone: "bad" });
});

// Issue #465: skipped agent files (#462) and changed link personas (#463).

const allItems = (s) => s.flatMap((x) => x.items);
const seenAck = (item, seenAt = ago(5)) => ({
  itemKey: ackKey(item),
  kind: item.kind,
  subjectId: item.subjectId,
  seenAt,
});

function skipped(over = {}) {
  return {
    id: "helper",
    source: "user",
    file: "data/agents/helper.md",
    error: "invalid frontmatter: model must be a string\n  at line 3",
    ...over,
  };
}

function persona(over = {}) {
  return {
    scheduleId: "s1",
    name: "nightly",
    agentId: "dev",
    claudeAgent: "builder",
    runId: "r-new",
    at: ago(20),
    change: { previousRunId: "r-old", changed: true },
    ...over,
  };
}

test("a skipped agent file is one coral item with its error, never dismissable, gone when it loads", () => {
  const s = sections({
    skippedAgents: [skipped(), skipped({ id: "a", file: "config/agents/a.md", source: "builtin" })],
  });
  assert.deepEqual(kinds(s), ["files"]);
  const [a, helper] = s[0].items;
  assert.equal(a.file, "config/agents/a.md", "sorted by file");
  assert.equal(helper.agentId, "helper");
  assert.equal(helper.detail, "invalid frontmatter: model must be a string", "first line of the error");
  assert.equal(helper.dismissable, false);
  assert.deepEqual(attentionBadge(s), { count: 2, tone: "bad" });
  assert.deepEqual(sections({ skippedAgents: [] }), [], "the file loads again: no item");
});

test("a skipped agent file ignores seen marks and cannot be acked", () => {
  const s = sections({ skippedAgents: [skipped()] });
  const [item] = allItems(s);
  const view = applySeen(s, [seenAck(item)]);
  assert.equal(view.seen.length, 0);
  assert.equal(view.sections[0].items.length, 1);
  assert.deepEqual(acksFor(s, [ackKey(item)]).refused, [ackKey(item)]);
});

test("a changed persona is one item per schedule, linking to the run and naming the file", () => {
  const s = sections({
    personaChanges: [persona(), persona({ scheduleId: "s2", name: "weekly", runId: "r2", at: ago(5) })],
  });
  assert.deepEqual(kinds(s), ["personas"]);
  const [weekly, nightly] = s[0].items;
  assert.equal(weekly.scheduleId, "s2", "newest first");
  assert.equal(nightly.runId, "r-new");
  assert.equal(nightly.personaFile, ".claude/agents/builder.md");
  assert.equal(nightly.detail, ".claude/agents/builder.md changed since the previous run (r-old)");
  assert.equal(nightly.dismissable, true);
  assert.deepEqual(attentionBadge(s), { count: 2, tone: "warn" });
});

test("a Copilot link's persona item names its .github/agents file, not Claude Code's", () => {
  const [item] = allItems(sections({ personaChanges: [persona({ claudeAgent: "pim", harness: "copilot" })] }));
  assert.equal(item.personaFile, ".github/agents/pim.agent.md");
  assert.equal(item.detail, ".github/agents/pim.agent.md changed since the previous run (r-old)");
});

test("no persona item when the file did not change, the run is out of the window, or there is none", () => {
  assert.deepEqual(sections({ personaChanges: [persona({ change: { previousRunId: "r-old", changed: false } })] }), []);
  assert.deepEqual(sections({ personaChanges: [persona({ at: ago(49 * 60) })] }), []);
  assert.deepEqual(sections({ personaChanges: [] }), []);
  const [item] = allItems(sections({ personaChanges: [persona({ claudeAgent: null })] }));
  assert.equal(item.personaFile, null);
  assert.match(item.detail, /^The project agent file changed/);
});

test("a seen persona item stays seen until the next changed run, which comes back as new", () => {
  const first = sections({ personaChanges: [persona()] });
  const mark = seenAck(allItems(first)[0]);
  assert.equal(applySeen(first, [mark]).seen.length, 1, "seen: hidden from the sections");
  assert.deepEqual(applySeen(first, [mark]).sections, []);
  const next = sections({ personaChanges: [persona({ runId: "r-newer", at: ago(1) })] });
  const view = applySeen(next, [mark]);
  assert.equal(view.seen.length, 0);
  assert.equal(view.sections[0].items[0].newSinceSeen, mark.seenAt);
});

// DS-32 (issue #430): item keys, the seen split, and what may be marked seen.

const items = (s) => s.flatMap((x) => x.items);
const ack = (item, seenAt = ago(5)) => ({ itemKey: ackKey(item), kind: item.kind, subjectId: item.subjectId, seenAt });

test("item keys: kind + subject + latest event, so a new event is a new key", () => {
  const first = items(sections({ runs: [run({ id: "a1", status: "failed", error: "boom" })] }))[0];
  assert.equal(ackKey(first), "failed:dev:a1");
  const later = items(
    sections({
      runs: [run({ id: "a2", status: "failed", error: "boom", minAgo: 1 }), run({ id: "a1", status: "failed" })],
    }),
  )[0];
  assert.equal(ackKey(later), "failed:dev:a2");

  const sched = items(
    sections({
      schedules: [
        schedule({
          enabled: false,
          pausedReason: "empty",
          autoPausedAt: ago(4),
          firings: [{ id: 77, firedAt: ago(4), outcome: "auto_paused" }],
        }),
      ],
    }),
  )[0];
  assert.equal(ackKey(sched), "schedules:s1:77");

  const busy = items(
    sections({
      schedules: [
        schedule({ firings: [9, 8, 7].map((id, i) => ({ id, firedAt: ago(i + 1), outcome: "skipped_busy" })) }),
      ],
    }),
  )[0];
  assert.equal(ackKey(busy), "busy:s1:9");

  const warn = items(sections({ budgets: [budget()] }))[0];
  assert.equal(ackKey(warn), "budgets:b1:2026-11:warn");
  assert.equal(warn.dismissable, true);
  const over = items(sections({ budgets: [budget({ state: "over", percent: 105, hardStop: false })] }))[0];
  assert.equal(ackKey(over), "budgets:b1:2026-11:over");
});

test("login and quota errors and a spent hard-stop budget cannot be marked seen", () => {
  const s = sections({
    runs: [run({ status: "failed", errorCode: "auth_required" })],
    budgets: [budget({ state: "over", percent: 110, hardStop: true })],
  });
  assert.deepEqual(
    items(s).map((i) => i.dismissable),
    [false, false],
  );
  assert.deepEqual(dismissableKeys(items(s)), []);
  const { acks, refused } = acksFor(s, items(s).map(ackKey));
  assert.deepEqual(acks, []);
  assert.equal(refused.length, 2);
  // an ack for them (written by hand) is ignored: they stay unseen
  const view = applySeen(
    s,
    items(s).map((i) => ack(i)),
  );
  assert.equal(view.seen.length, 0);
  assert.equal(attentionBadge(view.sections).tone, "bad");
});

test("acksFor: only current dismissable items; unknown keys refused", () => {
  const s = sections({ runs: [run({ id: "x", status: "timed_out" })] });
  const key = ackKey(items(s)[0]);
  const { acks, refused } = acksFor(s, [key, key, "failed:dev:old"]);
  assert.deepEqual(acks, [{ itemKey: key, kind: "failed", subjectId: "dev", eventId: "x" }]);
  assert.deepEqual(refused, ["failed:dev:old"]);
});

test("applySeen: seen items leave their section for the Seen group; the badge counts unseen only", () => {
  const s = sections({
    runs: [
      run({ agentId: "a", status: "timed_out", minAgo: 1 }),
      run({ agentId: "b", status: "timed_out", minAgo: 2 }),
      run({ agentId: "c", reviewReasons: ["empty_run"], minAgo: 3 }),
    ],
  });
  const [a, b, c] = items(s);
  const view = applySeen(s, [ack(a, ago(2)), ack(c, ago(1))]);
  assert.equal(view.total, 3);
  assert.deepEqual(kinds(view.sections), ["failed"]); // review held only seen items: gone
  assert.deepEqual(
    view.sections[0].items.map((i) => i.subjectId),
    ["b"],
  );
  assert.deepEqual(
    view.seen.map((i) => [i.subjectId, i.seenAt]),
    [
      ["a", ago(2)],
      ["c", ago(1)],
    ],
  );
  assert.deepEqual(attentionBadge(view.sections), { count: 1, tone: "warn" });
  assert.deepEqual(
    summaryChips(view.sections, view.seen.length).map((x) => [x.label, x.tone]),
    [
      ["1 failed run", "bad"],
      ["2 seen", "neutral"],
    ],
  );
  // every item seen: no badge, a single "n seen" chip
  const all = applySeen(
    s,
    [a, b, c].map((i) => ack(i)),
  );
  assert.equal(attentionBadge(all.sections), null);
  assert.deepEqual(
    summaryChips(all.sections, all.seen.length).map((x) => x.label),
    ["3 seen"],
  );
});

test("applySeen: a new event brings a seen item back with the older seen time", () => {
  const old = items(sections({ runs: [run({ id: "o", status: "failed", minAgo: 30 })] }))[0];
  const s = sections({
    runs: [run({ id: "n", status: "failed", minAgo: 1 }), run({ id: "o", status: "failed", minAgo: 30 })],
  });
  const view = applySeen(s, [ack(old, ago(20))]);
  assert.equal(view.seen.length, 0);
  assert.equal(view.sections[0].items[0].newSinceSeen, ago(20));
  // no ack at all: plain unseen
  assert.equal(applySeen(s, []).sections[0].items[0].newSinceSeen, undefined);
});
