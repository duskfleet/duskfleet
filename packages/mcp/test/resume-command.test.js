/**
 * get_run's resumeCommand and the dashboard's "Resume this session" (issue #547): the run's own
 * harness's resume form, never `claude --resume` for a codex, cursor or copilot session.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import "./helpers.js";
import { resumeCommand, shellArg } from "@duskfleet/core";

const ctx = { dataDir: "/data" };
const run = (fields) => ({ claudeSessionId: "s-1", agentId: "a", permissionMode: "dontAsk", ...fields });

test("claude (and a row without harness) resumes with claude --resume", () => {
  assert.equal(resumeCommand(run({ harness: "claude" }), ctx), "claude --resume s-1");
  assert.equal(resumeCommand(run({}), ctx), "claude --resume s-1");
});

test("copilot resumes with its own --resume=<id>", () => {
  assert.equal(resumeCommand(run({ harness: "copilot" }), ctx), "copilot --resume=s-1");
});

test("codex resumes with codex exec resume and the agent's sandbox", () => {
  assert.equal(resumeCommand(run({ harness: "codex" }), ctx), `codex exec resume -c 'sandbox_mode="read-only"' s-1`);
  assert.equal(
    resumeCommand(run({ harness: "codex", permissionMode: "acceptEdits" }), ctx),
    `codex exec resume -c 'sandbox_mode="workspace-write"' s-1`,
  );
});

test("cursor resumes in the agent's configuration directory", () => {
  const dir = path.join("/data", "cursor", "my-agent");
  assert.equal(
    resumeCommand(run({ harness: "cursor", agentId: "my-agent" }), ctx),
    `CURSOR_CONFIG_DIR=${shellArg(dir)} cursor-agent --resume s-1`,
  );
  assert.equal(
    resumeCommand(run({ harness: "cursor", agentId: "my-agent" }), { dataDir: "/my data" }),
    `CURSOR_CONFIG_DIR=${shellArg(path.join("/my data", "cursor", "my-agent"))} cursor-agent --resume s-1`,
  );
  assert.match(shellArg("/my data/x"), /^'.*'$/);
});

test("freehand resumes in the agent's home (#668)", () => {
  assert.equal(
    resumeCommand(run({ harness: "freehand", agentId: "my-agent" }), ctx),
    `FREEHAND_HOME=${shellArg(path.join("/data", "freehand", "my-agent"))} freehand --resume s-1`,
  );
});

test("null without a session id or for a harness Duskfleet has no adapter for", () => {
  assert.equal(resumeCommand(run({ claudeSessionId: null }), ctx), null);
  assert.equal(resumeCommand(run({ harness: "other" }), ctx), null);
});
