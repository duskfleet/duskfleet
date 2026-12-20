import assert from "node:assert/strict";
import { test } from "node:test";
import { agentChangedSinceRun, harnessInfo } from "../lib/harness.ts";

const host = new Map([
  ["claude", null],
  ["copilot", "GitHub Copilot CLI not found"],
]);

test("harnessInfo: no harness set is claude; empty counts as unset", () => {
  assert.deepEqual(harnessInfo(undefined, host), { name: "claude", missing: null });
  assert.deepEqual(harnessInfo(null, host), { name: "claude", missing: null });
  assert.deepEqual(harnessInfo("", host), { name: "claude", missing: null });
});

test("harnessInfo: a shipped harness registered on this host is not marked", () => {
  assert.deepEqual(harnessInfo("copilot", new Map([["copilot", null]])), { name: "copilot", missing: null });
});

test("harnessInfo: a shipped harness whose CLI is missing is not installed, with the reason", () => {
  const info = harnessInfo("copilot", host);
  assert.equal(info.missing?.label, "not installed");
  assert.match(info.missing?.reason ?? "", /^GitHub Copilot CLI not found; set copilot\.binary in duskfleet\.yaml/);
});

test("agentChangedSinceRun: a run with no model override is not changed by the agent's own model", () => {
  const agent = { harness: "claude", model: "sonnet", account: null };
  assert.equal(agentChangedSinceRun(agent, { harness: null, model: null, account: null }), false);
});

test("agentChangedSinceRun: an override that differs from the agent's model now is a change", () => {
  const agent = { harness: "claude", model: "sonnet", account: null };
  assert.equal(agentChangedSinceRun(agent, { harness: "claude", model: "haiku", account: null }), true);
  assert.equal(agentChangedSinceRun(agent, { harness: "claude", model: "sonnet", account: null }), false);
});

test("agentChangedSinceRun: a new harness or account is a change, whatever the model", () => {
  const agent = { harness: "copilot", model: null, account: "work" };
  assert.equal(agentChangedSinceRun(agent, { harness: "claude", model: null, account: "work" }), true);
  assert.equal(agentChangedSinceRun(agent, { harness: "copilot", model: null, account: null }), true);
  assert.equal(agentChangedSinceRun(agent, { harness: "copilot", model: null, account: "work" }), false);
});

test("harnessInfo: a name with no adapter is not registered", () => {
  assert.deepEqual(harnessInfo("codex", host).missing, {
    label: "not registered",
    reason: "harness codex is not registered: its runs are refused",
  });
});
