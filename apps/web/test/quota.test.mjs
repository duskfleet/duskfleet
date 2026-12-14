import assert from "node:assert/strict";
import { test } from "node:test";
import { quotaResets, quotaResetText } from "../lib/quota.ts";

const now = new Date("2026-12-14T12:00:00.000Z");
const at = (h) => `2026-12-14T${h}:00.000Z`;
const fmt = (iso) => iso.slice(11, 16);

test("quotaResets: one harness keeps today's text, no harness named", () => {
  const resets = quotaResets([{ harness: "claude", reset: at("15:40") }], now);
  assert.deepEqual(resets, [{ at: at("15:40"), harness: null }]);
  assert.equal(quotaResetText(resets, fmt), " · next reset 15:40");
});

test("quotaResets: an older row with no harness is Claude Code's, still unnamed alone", () => {
  assert.deepEqual(quotaResets([{ harness: null, reset: at("13:00") }], now), [{ at: at("13:00"), harness: null }]);
});

test("quotaResets: two harnesses with different resets are each named, soonest first", () => {
  const resets = quotaResets(
    [
      { harness: "claude", reset: at("16:10") },
      { harness: "codex", reset: at("15:40") },
    ],
    now,
  );
  assert.deepEqual(resets, [
    { at: at("15:40"), harness: "Codex CLI" },
    { at: at("16:10"), harness: "Claude Code" },
  ]);
  assert.equal(quotaResetText(resets, fmt), " · next reset 15:40 (Codex CLI), 16:10 (Claude Code)");
});

test("quotaResets: with two harnesses in the window the one still ahead is named even if the other has passed", () => {
  const resets = quotaResets(
    [
      { harness: "claude", reset: at("11:00") },
      { harness: "codex", reset: at("15:40") },
    ],
    now,
  );
  assert.equal(quotaResetText(resets, fmt), " · next reset 15:40 (Codex CLI)");
});

test("quotaResets: a reset in the past or none reported gives no text", () => {
  const resets = quotaResets(
    [
      { harness: "claude", reset: at("11:00") },
      { harness: "codex", reset: null },
    ],
    now,
  );
  assert.deepEqual(resets, []);
  assert.equal(quotaResetText(resets, fmt), "");
});

test("quotaResets: an unknown harness name is shown as written, never as Claude Code", () => {
  const resets = quotaResets(
    [
      { harness: "claude", reset: at("15:00") },
      { harness: "acme", reset: at("14:00") },
    ],
    now,
  );
  assert.deepEqual(
    resets.map((r) => r.harness),
    ["acme", "Claude Code"],
  );
});
