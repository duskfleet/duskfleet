import assert from "node:assert/strict";
import { test } from "node:test";
import { deniedLabel, markDenied } from "../lib/denied.ts";

const row = (toolName, detail) => ({ toolName, detail, denied: false });
const flags = (rows) => rows.map((r) => r.denied);

test("markDenied flags the call with the same tool and summary", () => {
  const rows = [row("Bash", "npm test"), row("Bash", "gh api repos"), row("Read", "README.md")];
  assert.deepEqual(flags(markDenied(rows, [{ tool: "Bash", summary: "gh api repos" }])), [false, true, false]);
});

test("markDenied without a summary flags the last call of that tool", () => {
  const rows = [row("Bash", "a"), row("Bash", "b"), row("Read", "c")];
  assert.deepEqual(flags(markDenied(rows, [{ tool: "Bash", summary: null }])), [false, true, false]);
});

test("markDenied matches a cursor denial on its event name, not its rule-syntax name (#551)", () => {
  const rows = [row("readToolCall", "README.md"), row("shellToolCall", "git status --short .")];
  const denied = [{ tool: "Shell(git status --short .)", summary: "git status --short .", eventTool: "shellToolCall" }];
  assert.deepEqual(flags(markDenied(rows, denied)), [false, true]);
});

test("markDenied matches a cursor MCP denial without a summary on its event name", () => {
  const rows = [row("mcpToolCall", ""), row("shellToolCall", "ls")];
  const denied = [{ tool: "Mcp(probe:secret)", summary: null, eventTool: "mcpToolCall" }];
  assert.deepEqual(flags(markDenied(rows, denied)), [true, false]);
});

test("deniedLabel adds the summary to a Claude Code denial, in either style", () => {
  assert.equal(deniedLabel({ tool: "Bash", summary: "npm test" }, "call"), "Bash(npm test)");
  assert.equal(deniedLabel({ tool: "Bash", summary: "npm test" }, "line"), "Bash: npm test");
  assert.equal(deniedLabel({ tool: "Write", summary: null }, "call"), "Write");
});

test("deniedLabel shows a cursor denial in rule syntax once, never with its summary again (#551)", () => {
  const d = { tool: "Shell(git status --short .)", summary: "git status --short .", eventTool: "shellToolCall" };
  assert.equal(deniedLabel(d, "call"), "Shell(git status --short .)");
  assert.equal(deniedLabel(d, "line"), "Shell(git status --short .)");
});

test("markDenied leaves every row alone when nothing was denied, and never mutates its input", () => {
  const rows = [row("Bash", "a")];
  assert.deepEqual(flags(markDenied(rows, [])), [false]);
  markDenied(rows, [{ tool: "Bash", summary: "a" }]);
  assert.equal(rows[0].denied, false);
});
