import assert from "node:assert/strict";
import { test } from "node:test";
import { DELETED_FIGURE, markFor, markLookup, pickerOptions } from "../lib/marks.ts";

const resolved = {
  agents: new Map([
    ["dev", { colour: "lemon", ground: "indigo" }],
    ["solo", { colour: "aqua", ground: null }],
  ]),
  projects: new Map([["web", { colour: "indigo" }]]),
};

test("markLookup: a project agent stands on its ground, an agent with no project on the night tile", () => {
  const l = markLookup(resolved);
  assert.deepEqual(l.agents.dev, { state: "project", ground: "indigo", figure: "lemon" });
  assert.deepEqual(l.agents.solo, { state: "none", ground: null, figure: "aqua" });
  assert.deepEqual(l.projects, { web: "indigo" });
});

test("markLookup: a skipped agent file is skipped, even over a loaded id", () => {
  const l = markLookup(resolved, ["broken", "dev"]);
  assert.equal(l.agents.broken.state, "skipped");
  assert.equal(l.agents.dev.state, "skipped");
});

test("markFor: an id the config does not hold is deleted, on its run's project ground when registered", () => {
  const l = markLookup(resolved);
  assert.deepEqual(markFor(l, "gone", "web"), { state: "deleted", ground: "indigo", figure: DELETED_FIGURE });
  assert.deepEqual(markFor(l, "gone", "elsewhere"), { state: "deleted", ground: null, figure: DELETED_FIGURE });
  assert.deepEqual(markFor(l, "constructor"), { state: "deleted", ground: null, figure: DELETED_FIGURE });
  assert.equal(markFor(l, "dev").state, "project");
});

test("pickerOptions: palette order, the current one flagged, every other user listed", () => {
  const opts = pickerOptions(["indigo", "teal", "moss"], "teal", [
    ["site", "teal"],
    ["play", "indigo"],
    ["docs", "teal"],
  ]);
  assert.deepEqual(opts, [
    { colour: "indigo", current: false, usedBy: ["play"] },
    { colour: "teal", current: true, usedBy: ["site", "docs"] },
    { colour: "moss", current: false, usedBy: [] },
  ]);
});
