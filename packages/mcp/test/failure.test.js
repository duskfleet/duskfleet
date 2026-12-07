/**
 * classifyFailure: structured failure codes from the result line's fields and a failed
 * run's error text, never from a successful run's prose.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import "./helpers.js"; // before @duskfleet/core: drops an inherited CLAUDE_BIN

import {
  CLAUDE_FAILURES,
  CLAUDE_NOT_FOUND_FIX,
  CODEX_FAILURES,
  COPILOT_FAILURES,
  CURSOR_FAILURES,
  CURSOR_MCP_DENIED_FIX,
  CURSOR_PERMISSION_DENIED_FIX,
  CURSOR_WRITE_DENIED_FIX,
  classifyFailure,
  FAILURE_FIXES,
  FAILURE_LABELS,
  failureLabel,
  harnessFailures,
  isClaudeNotFound,
  parseResetTime,
  REVIEW_REASON_FIXES,
  runFixHint,
} from "@duskfleet/core";

const endedAt = new Date("2026-10-21T10:00:00Z");
const failed = (error, extra = {}) =>
  classifyFailure({
    outcome: "failed",
    error,
    terminalReason: null,
    subtype: null,
    stopReason: null,
    endedAt,
    ...extra,
  });

test("auth_required, with the login URL when the message gives one", () => {
  assert.deepEqual(failed("Invalid API key · Please run /login"), {
    code: "auth_required",
    family: "setup",
    detail: null,
  });
  assert.deepEqual(failed("Not logged in. Visit https://claude.ai/oauth/authorize?code=true. Then retry."), {
    code: "auth_required",
    family: "setup",
    detail: { loginUrl: "https://claude.ai/oauth/authorize?code=true" },
  });
  assert.equal(failed("OAuth token has expired")?.code, "auth_required");
});

test("model_not_found", () => {
  const r = failed(
    "There's an issue with the selected model (claude-nope). It may not exist or you may not have access to it.",
  );
  assert.equal(r?.code, "model_not_found");
  assert.equal(r?.family, "setup");
  assert.equal(
    failed('API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: x"}}')?.code,
    "model_not_found",
  );
});

test("max_turns_exhausted comes from the subtype or terminal reason, not from text", () => {
  assert.equal(failed("exit code 1", { subtype: "error_max_turns" })?.code, "max_turns_exhausted");
  assert.equal(failed(null, { terminalReason: "max_turns" })?.family, "limit");
});

test("provider_quota with retryNotBefore from the reset time", () => {
  assert.deepEqual(failed("Claude AI usage limit reached|1792594800"), {
    code: "provider_quota",
    family: "limit",
    detail: { retryNotBefore: "2026-10-21T15:00:00.000Z" },
  });
  const r = failed("You've hit your limit · resets 3pm (Europe/London)");
  assert.equal(r?.code, "provider_quota");
  // 10:00Z is 11:00 in London (BST): 3pm London = 14:00Z the same day.
  assert.equal(r?.detail?.retryNotBefore, "2026-10-21T14:00:00.000Z");
  assert.deepEqual(failed("5-hour limit reached"), { code: "provider_quota", family: "limit", detail: null });
  // The subscription's rolling windows name the window with a hyphen: "5-hour", "7-day".
  const five = failed("You've hit your 5-hour limit · resets 3:40pm (Europe/London)");
  assert.equal(five?.code, "provider_quota");
  assert.equal(five?.detail?.retryNotBefore, "2026-10-21T14:40:00.000Z");
  assert.equal(failed("You've hit your 7-day limit")?.code, "provider_quota");
  assert.equal(failed("You've hit your session limit · resets 8pm (Europe/London)")?.code, "provider_quota");
});

test("transient_upstream for 429 / 503 / 529 / overloaded", () => {
  for (const e of [
    "API Error: 529 Overloaded",
    'API Error: 503 {"type":"error"}',
    "API Error: 429 rate_limit_error",
    "API Error: 429 Rate limit reached for requests",
    'API Error: {"type":"overloaded_error"}',
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"exceeded your rate limit quota"}}',
  ]) {
    assert.deepEqual(failed(e), { code: "transient_upstream", family: "transient", detail: null }, e);
  }
});

test("refusal from stop_reason, even on a completed run", () => {
  const r = classifyFailure({
    outcome: "completed",
    error: null,
    terminalReason: "completed",
    subtype: "success",
    stopReason: "refusal",
    endedAt,
  });
  assert.deepEqual(r, { code: "refusal", family: "refusal", detail: null });
  assert.equal(failed("exit code 1", { stopReason: "refusal" })?.code, "refusal");
});

test("a cancelled or timed-out run is never a refusal", () => {
  for (const outcome of ["cancelled", "timed_out"]) {
    const r = classifyFailure({
      outcome,
      error: null,
      terminalReason: null,
      subtype: null,
      stopReason: "refusal",
      endedAt,
    });
    assert.equal(r, null, outcome);
  }
});

test("a completed, cancelled or timed-out run's text is never classified", () => {
  for (const outcome of ["completed", "cancelled", "timed_out"]) {
    const r = classifyFailure({
      outcome,
      error: "Not logged in · Please run /login; API Error: 529 Overloaded",
      terminalReason: null,
      subtype: null,
      stopReason: "end_turn",
      endedAt,
    });
    assert.equal(r, null, outcome);
  }
});

test("an unknown failure has no code", () => {
  assert.equal(failed("API Error: something went wrong"), null);
  assert.equal(failed(null), null);
  assert.equal(failed("Reached maximum budget ($5)", { terminalReason: "budget_exhausted" }), null);
});

test("parseResetTime: epoch, ISO, wall clock in a zone, next occurrence", () => {
  const now = new Date("2026-10-21T16:00:00Z");
  assert.equal(parseResetTime("limit reached|1792594800", now), "2026-10-21T15:00:00.000Z");
  assert.equal(parseResetTime("resets at 2026-10-22T08:00:00Z", now), "2026-10-22T08:00:00.000Z");
  // 3pm New York (EDT, UTC-4) = 19:00Z, still ahead of 16:00Z.
  assert.equal(parseResetTime("resets 3pm (America/New_York)", now), "2026-10-21T19:00:00.000Z");
  // 9:30 UTC already passed today: tomorrow.
  assert.equal(parseResetTime("resets at 9:30am (UTC)", now), "2026-10-22T09:30:00.000Z");
  assert.equal(parseResetTime("resets at 12am (UTC)", now), "2026-10-22T00:00:00.000Z");
  assert.equal(parseResetTime("resets 3 times a day", now), null);
  assert.equal(parseResetTime("resets 3pm (Not/AZone)", now), null);
  assert.equal(parseResetTime("limit reached", now), null);
});

test("runFixHint: one fix line from the hint table, code first, then a missing binary, then the review reason", () => {
  const run = (extra) => ({
    status: "failed",
    errorCode: null,
    errorDetail: null,
    error: null,
    reviewReasons: ["failed"],
    deniedTools: [],
    ...extra,
  });
  assert.equal(
    runFixHint(run({ errorCode: "auth_required", errorDetail: { loginUrl: "https://claude.ai/login" } })),
    `${FAILURE_FIXES.auth_required}, or open https://claude.ai/login`,
  );
  assert.equal(runFixHint(run({ error: "spawn /opt/bin/claude ENOENT" })), CLAUDE_NOT_FOUND_FIX);
  assert.equal(runFixHint(run({ error: "spawn failed: Error: spawn claude ENOENT" })), CLAUDE_NOT_FOUND_FIX);
  // Only the executor's own spawn error: a tool the CLI ran, quoted further down, is not the CLI missing.
  assert.equal(isClaudeNotFound("spawn failed: spawn cursor-agent ENOENT"), true);
  assert.equal(isClaudeNotFound("exit code 1: Error: spawn rg ENOENT"), false);
  assert.equal(isClaudeNotFound("exit code 1\nspawn git ENOENT"), false);
  assert.equal(
    runFixHint(run({ reviewReasons: ["nonzero_exit", "budget_exhausted"] })),
    REVIEW_REASON_FIXES.budget_exhausted,
    "the actionable reason wins over a bare non-zero exit",
  );
  assert.match(
    runFixHint(
      run({
        status: "completed",
        reviewReasons: ["permission_denied"],
        deniedTools: [
          { tool: "Bash", summary: "npm test" },
          { tool: "Bash", summary: "npm run lint" },
          { tool: "WebFetch", summary: null },
        ],
      }),
    ),
    /allowed_tools.*; denied: Bash, WebFetch$/,
  );
  assert.equal(runFixHint(run({ status: "completed", reviewReasons: [] })), null);
  assert.equal(runFixHint(run({ status: "cancelled", reviewReasons: [] })), null);
});

<<<<<<< HEAD
test("runFixHint on harness cursor: Cursor rule syntax, and MCP is always denied (#551)", () => {
  const run = (deniedTools) => ({
    status: "completed",
    errorCode: null,
    errorDetail: null,
    error: null,
    reviewReasons: ["permission_denied"],
    deniedTools,
    harness: "cursor",
  });
  assert.equal(
    runFixHint(run([{ tool: "Shell(git status --short .)", summary: "git status --short ." }])),
    `${CURSOR_PERMISSION_DENIED_FIX}; denied: Shell(git status --short .)`,
  );
  const mcpOnly = runFixHint(run([{ tool: "Mcp(probe:secret)", summary: "probe-secret" }]));
  assert.equal(mcpOnly, `${CURSOR_MCP_DENIED_FIX}; denied: Mcp(probe:secret)`);
  assert.doesNotMatch(mcpOnly, /add .*allowed_tools/, "never a rule the harness refuses");
  const both = runFixHint(
    run([
      { tool: "Write(/work/denied.txt)", summary: "/work/denied.txt" },
      { tool: "Mcp(probe:secret)", summary: null },
    ]),
  );
  assert.equal(
    both,
    `${CURSOR_WRITE_DENIED_FIX}; denied: Write(/work/denied.txt). ${CURSOR_MCP_DENIED_FIX}; denied: Mcp(probe:secret)`,
  );
  // A Write denial comes from the Write(**) deny of dontAsk: an allow rule cannot lift it.
  const writeOnly = runFixHint(run([{ tool: "Write(/work/denied.txt)", summary: "/work/denied.txt" }]));
  assert.equal(writeOnly, `${CURSOR_WRITE_DENIED_FIX}; denied: Write(/work/denied.txt)`);
  assert.match(writeOnly, /acceptEdits/);
  assert.doesNotMatch(writeOnly, /add .*allowed_tools/, "never an allow rule the Write(**) deny overrides");
  // A cursor run stored before rule-syntax names keeps the raw keys: each still gets its own fix.
  const legacy = runFixHint(
    run([
      { tool: "shellToolCall", summary: "git status" },
      { tool: "editToolCall", summary: "/work/denied.txt" },
      { tool: "mcpToolCall", summary: "probe-secret" },
    ]),
  );
  assert.equal(
    legacy,
    `${CURSOR_PERMISSION_DENIED_FIX}; denied: shellToolCall. ${CURSOR_WRITE_DENIED_FIX}; denied: editToolCall. ${CURSOR_MCP_DENIED_FIX}; denied: mcpToolCall`,
  );
});

test("the setup codes and the lines naming a CLI follow the run's harness (#550)", () => {
  const withTexts = (texts, error) =>
    classifyFailure({ outcome: "failed", error, terminalReason: null, subtype: null, stopReason: null, endedAt }, texts)
      ?.code ?? null;
  // The stderr texts of the 2026-11-26 harness parity test.
  assert.equal(
    withTexts(
      CURSOR_FAILURES,
      "exit code 1: Error: Authentication required. Please run 'agent login' first, or set CURSOR_API_KEY environment variable.",
    ),
    "auth_required",
  );
  assert.equal(
    withTexts(CODEX_FAILURES, "The 'haiku' model is not supported when using Codex with a ChatGPT account."),
    "model_not_found",
  );
  assert.equal(withTexts(COPILOT_FAILURES, "exit code 1: No authentication information found"), "auth_required");
  assert.equal(
    withTexts(COPILOT_FAILURES, "exit code 1: Cannot use this model: no-such-model. Available models: auto"),
    "model_not_found",
  );
  // Claude Code's generic patterns stay a fallback after the harness's own: a revoked token on
  // another CLI is still auth_required, never no code (review of PR #561).
  assert.equal(withTexts(CODEX_FAILURES, "Invalid API key · Please run /login"), "auth_required");
  assert.equal(withTexts(COPILOT_FAILURES, "exit code 1: Error: not logged in"), "auth_required");
  assert.equal(withTexts(CURSOR_FAILURES, "OAuth token has expired"), "auth_required");
  assert.equal(withTexts(CODEX_FAILURES, "model gpt-x does not exist"), "model_not_found");
  assert.equal(withTexts(CURSOR_FAILURES, "529 overloaded"), "transient_upstream");
  assert.equal(withTexts(CODEX_FAILURES, "exit code 1: something else broke"), null);

  assert.equal(harnessFailures(undefined), CLAUDE_FAILURES, "older rows are Claude Code's");
  assert.equal(harnessFailures("no-such-harness"), CLAUDE_FAILURES);
  assert.equal(harnessFailures("cursor"), CURSOR_FAILURES);

  const run = (harness, extra) => ({
    harness,
    status: "failed",
    errorCode: null,
    errorDetail: null,
    error: null,
    reviewReasons: ["nonzero_exit", "failed"],
    deniedTools: [],
    ...extra,
  });
  for (const [harness, texts] of [
    ["codex", CODEX_FAILURES],
    ["cursor", CURSOR_FAILURES],
    ["copilot", COPILOT_FAILURES],
  ]) {
    for (const hint of [
      runFixHint(run(harness)),
      runFixHint(run(harness, { errorCode: "auth_required" })),
      runFixHint(run(harness, { errorCode: "model_not_found" })),
      runFixHint(run(harness, { error: `spawn /bin/${harness} ENOENT` })),
    ]) {
      assert.doesNotMatch(hint, /Claude/, `${harness}: ${hint}`);
      assert.ok(hint.includes(texts.cli) || hint.includes("model name"), `${harness}: ${hint}`);
    }
    assert.equal(runFixHint(run(harness)), texts.fixes.nonzero_exit);
    assert.equal(failureLabel("auth_required", texts), texts.authLabel);
  }
  assert.equal(runFixHint(run("claude")), REVIEW_REASON_FIXES.nonzero_exit);
  assert.equal(failureLabel("auth_required"), FAILURE_LABELS.auth_required);
  assert.equal(failureLabel("refusal", CURSOR_FAILURES), FAILURE_LABELS.refusal);
});
