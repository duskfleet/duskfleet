import assert from "node:assert/strict";
import { test } from "node:test";
import { effortView, runEffortCaption } from "../lib/effort.ts";

test("effortView: an agent's own level is set; none is default", () => {
  assert.deepEqual(effortView("agent", "high"), {
    level: "high",
    style: "set",
    label: "effort high",
    agentLevel: null,
  });
  assert.deepEqual(effortView("agent", undefined), {
    level: null,
    style: "default",
    label: "effort default",
    agentLevel: null,
  });
});

test("effortView: a schedule without a level shows its agent's, as set", () => {
  assert.equal(effortView("schedule", null, "high").style, "set");
  assert.equal(effortView("schedule", null, "high").level, "high");
  assert.equal(effortView("schedule", null, null).style, "default");
});

test("effortView: a schedule level that differs from the agent's is an override", () => {
  const v = effortView("schedule", "max", "high");
  assert.equal(v.style, "override");
  assert.equal(v.label, "effort max, overridden by this schedule (agent: high)");
  assert.equal(effortView("schedule", "high", "high").style, "set");
});

test("effortView: a run's level against its agent's", () => {
  assert.equal(effortView("run", "max", "high").label, "effort max, overridden for this run (agent: high)");
  assert.equal(effortView("run", "low", null).label, "effort low, overridden for this run (agent: none)");
  assert.equal(effortView("run", "high", "high").style, "set");
  assert.equal(effortView("run", null, "high").style, "default");
});

test("effortView: an agent that is not loaded is never compared", () => {
  assert.equal(effortView("run", "max", undefined).style, "set");
  assert.equal(effortView("schedule", "max", undefined).style, "set");
});

test("runEffortCaption: only for an override, naming the agent's level or none", () => {
  assert.equal(
    runEffortCaption(effortView("run", "max", "high")),
    "Effort max for this run (override); the agent asks high.",
  );
  assert.equal(
    runEffortCaption(effortView("run", "max", null)),
    "Effort max for this run (override); the agent sets none.",
  );
  assert.equal(runEffortCaption(effortView("run", "high", "high")), null);
  assert.equal(runEffortCaption(effortView("run", null, "high")), null);
});
