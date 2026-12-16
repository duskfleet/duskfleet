// The agent mark's colours (DS-37, issue #638): palettes, default picks, the move rule, the
// validation and the defaults on read, on a real database and plain config-shaped maps.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AGENT_COLOURS,
  ColourRepository,
  colourNewAgent,
  colourUpdatedAgent,
  forgetAgentColour,
  markColours,
  openDatabase,
  PREFERRED_PROJECT_COLOURS,
  PROJECT_COLOURS,
  pickAgentColour,
  pickProjectColour,
  resolveMarks,
  setAgentColour,
  setProjectColour,
} from "@duskfleet/core";

function withRepo(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "df-colours-"));
  const db = openDatabase(dir);
  try {
    return fn(new ColourRepository(db));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A config-shaped subject list: project ids, and agent id -> project id (or undefined). */
function subjects(projects, agents) {
  return {
    projects: new Map(projects.map((id) => [id, { id }])),
    agents: new Map(Object.entries(agents).map(([id, project]) => [id, project ? { project } : {}])),
  };
}

/** A tiny seeded generator, so "random" picks vary across calls but the test is repeatable. */
function rngFrom(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

test("the first project's colour is one of the preferred three, whatever the draw", () => {
  for (const r of [0, 0.34, 0.67, 0.999]) {
    assert.ok(PREFERRED_PROJECT_COLOURS.includes(pickProjectColour([], () => r)), `draw ${r}`);
  }
  withRepo((repo) => {
    const config = subjects(["p1"], { a: "p1" });
    colourNewAgent(repo, config, "a", { rng: rngFrom(7) });
    assert.ok(PREFERRED_PROJECT_COLOURS.includes(repo.stored().projects.get("p1")), "stored on its first agent");
  });
});

test("projects 1 to 6 get distinct colours, preferred first; the seventh gets the least used", () => {
  withRepo((repo) => {
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
    const rng = rngFrom(11);
    for (let i = 0; i < ids.length; i++) {
      const config = subjects(ids.slice(0, i + 1), Object.fromEntries(ids.slice(0, i + 1).map((p) => [`a-${p}`, p])));
      colourNewAgent(repo, config, `a-${ids[i]}`, { rng });
    }
    const stored = ids.map((p) => repo.stored().projects.get(p));
    assert.deepEqual(new Set(stored.slice(0, 3)), new Set(PREFERRED_PROJECT_COLOURS), "the first three");
    assert.equal(new Set(stored.slice(0, 6)).size, 6, "six projects, six colours");
    assert.ok(PROJECT_COLOURS.includes(stored[6]), "the seventh is still a palette value: never refused");
  });
  // Least used, not just any: indigo twice, the others once.
  const used = ["indigo", "indigo", "plum", "teal", "navy", "berry"];
  for (const r of [0, 0.5, 0.999])
    assert.equal(
      pickProjectColour(used, () => r),
      "moss",
    );
  const full = [...PROJECT_COLOURS, "indigo"];
  for (const r of [0, 0.5, 0.999])
    assert.notEqual(
      pickProjectColour(full, () => r),
      "indigo",
    );
});

test("a project's colour is only picked for its first agent, and never over a stored one", () => {
  withRepo((repo) => {
    setProjectColour(repo, subjects(["p1"], {}), "p1", "moss");
    colourNewAgent(repo, subjects(["p1"], { a: "p1" }), "a", { rng: rngFrom(3) });
    assert.equal(repo.stored().projects.get("p1"), "moss");
  });
  withRepo((repo) => {
    // An existing agent of the project: the new one is not its first, the project keeps its default.
    colourNewAgent(repo, subjects(["p1"], { old: "p1", a: "p1" }), "a", { rng: rngFrom(3) });
    assert.equal(repo.stored().projects.has("p1"), false);
  });
});

test("agents 1 to 8 of one project get 8 distinct colours; the 9th and 10th the least used", () => {
  withRepo((repo) => {
    const agents = {};
    const rng = rngFrom(5);
    const colours = [];
    for (let i = 1; i <= 10; i++) {
      agents[`a${i}`] = "p1";
      colours.push(colourNewAgent(repo, subjects(["p1"], agents), `a${i}`, { rng }).colour);
    }
    assert.equal(new Set(colours.slice(0, 8)).size, 8, "the whole palette, once each");
    assert.ok(AGENT_COLOURS.includes(colours[8]), "the 9th is created, with a palette value");
    assert.notEqual(colours[9], colours[8], "the 10th avoids the only colour used twice");
    // Another project starts from a free palette again.
    const other = colourNewAgent(repo, subjects(["p1", "p2"], { ...agents, b1: "p2" }), "b1", { rng });
    assert.ok(AGENT_COLOURS.includes(other.colour));
    assert.deepEqual(other.sharedWith, [], "siblings are per project");
  });
  const used = [...AGENT_COLOURS, "chalk", "lemon"];
  for (const r of [0, 0.5, 0.999]) assert.ok(!["chalk", "lemon"].includes(pickAgentColour(used, () => r)));
});

test("an agent with no project picks among the agents with no project and stands on the night tile", () => {
  withRepo((repo) => {
    setAgentColour(repo, subjects(["p1"], { x: "p1" }), "x", "chalk");
    const mark = colourNewAgent(repo, subjects(["p1"], { x: "p1", loose: undefined }), "loose", { rng: () => 0 });
    assert.equal(mark.ground, null);
    assert.equal(mark.project, null);
    assert.equal(mark.colour, "chalk", "chalk belongs to an agent of a project: still free among the loose ones");
    const second = colourNewAgent(repo, subjects(["p1"], { x: "p1", loose: undefined, loose2: undefined }), "loose2", {
      rng: () => 0,
    });
    assert.equal(second.colour, "lemon", "chalk is taken among the agents with no project");
  });
});

test("an explicit colour wins on create, and a moved agent keeps its colour unless it is taken there", () => {
  withRepo((repo) => {
    const before = subjects(["p1", "p2"], { a: "p1", c: "p1", b: "p2" });
    setAgentColour(repo, before, "a", "lemon");
    setAgentColour(repo, before, "c", "lime");
    assert.equal(colourNewAgent(repo, before, "b", { colour: "lemon" }).colour, "lemon");
    const marks = markColours(repo, before);

    // a (lemon) moves to p2, where b is lemon: it gets another colour, not one p2 uses.
    const movedA = colourUpdatedAgent(
      repo,
      subjects(["p1", "p2"], { a: "p2", c: "p1", b: "p2" }),
      "a",
      marks.agents.get("a"),
      {
        rng: () => 0,
      },
    );
    assert.notEqual(movedA.colour, "lemon");
    assert.equal(movedA.ground, markColours(repo, before).projects.get("p2").colour);

    // c (lime) moves to p2 too: lime is free there, it keeps it.
    const now = subjects(["p1", "p2"], { a: "p2", c: "p2", b: "p2" });
    const movedC = colourUpdatedAgent(repo, now, "c", { colour: "lime", project: "p1" });
    assert.equal(movedC.colour, "lime");

    // No move and no colour: nothing changes. A colour given: stored.
    assert.equal(colourUpdatedAgent(repo, now, "c", { colour: "lime", project: "p2" }).colour, "lime");
    assert.equal(
      colourUpdatedAgent(repo, now, "c", { colour: "lime", project: "p2" }, { colour: "aqua" }).colour,
      "aqua",
    );
  });
});

test("a colour outside the palettes is refused with the allowed names", () => {
  withRepo((repo) => {
    const config = subjects(["p1"], { a: "p1" });
    assert.throws(
      () => setAgentColour(repo, config, "a", "red"),
      /unknown agent colour "red": use one of chalk, lemon/,
    );
    assert.throws(() => setAgentColour(repo, config, "a", "indigo"), /agent colour/, "a ground is not a figure");
    assert.throws(
      () => setProjectColour(repo, config, "p1", "#ff0000"),
      /use one of indigo, plum, teal, navy, berry, moss/,
    );
    assert.throws(() => colourNewAgent(repo, config, "a", { colour: "red" }), /unknown agent colour/);
    assert.throws(() => setAgentColour(repo, config, "ghost", "lime"), /unknown agent "ghost"/);
    assert.throws(() => setProjectColour(repo, config, "nope", "moss"), /unknown project "nope"/);
    assert.equal(repo.stored().agents.size + repo.stored().projects.size, 0, "nothing written");
  });
});

test("nothing stored: every agent and project gets a deterministic colour on read, nothing is written", () => {
  withRepo((repo) => {
    const config = subjects(["web", "api", "docs"], { a: "web", b: "web", c: "web", d: "api", e: undefined });
    const first = markColours(repo, config);
    assert.deepEqual(markColours(repo, config), first, "the same on every read");
    assert.equal(repo.stored().agents.size + repo.stored().projects.size, 0);
    assert.equal(first.projects.size, 3);
    assert.equal(new Set([...first.projects.values()].map((p) => p.colour)).size, 3, "distinct grounds");
    const web = ["a", "b", "c"].map((id) => first.agents.get(id));
    assert.equal(new Set(web.map((m) => m.colour)).size, 3, "distinct figures within a project");
    for (const m of web) {
      assert.equal(m.stored, false);
      assert.equal(m.ground, first.projects.get("web").colour);
    }
    assert.equal(first.agents.get("e").ground, null);
    // A stored value is honoured; a stale one (not in the palette) falls back to the default.
    repo.set("agent", "a", "orchid");
    repo.set("project", "api", "crimson");
    const after = markColours(repo, config);
    assert.equal(after.agents.get("a").colour, "orchid");
    assert.equal(after.agents.get("a").stored, true);
    assert.equal(after.projects.get("api").stored, false);
  });
});

test("shared colours name the other agents of the project and the other projects", () => {
  const marks = resolveMarks(subjects(["p1", "p2", "p3"], { a: "p1", b: "p1", c: "p2" }), {
    projects: new Map([
      ["p1", "teal"],
      ["p2", "teal"],
    ]),
    agents: new Map([
      ["a", "lime"],
      ["b", "lime"],
      ["c", "lime"],
    ]),
  });
  assert.deepEqual(marks.agents.get("a").sharedWith, ["b"], "c is lime too, but in another project");
  assert.deepEqual(marks.projects.get("p1").sharedWith, ["p2"]);
  assert.notEqual(marks.projects.get("p3").colour, "teal", "a default avoids the stored grounds");
});

test("a deleted agent's colour goes, unless an agent of that id remains", () => {
  withRepo((repo) => {
    repo.set("agent", "a", "lime");
    assert.equal(forgetAgentColour(repo, subjects([], { a: undefined }), "a"), false, "a builtin of that id keeps it");
    assert.equal(forgetAgentColour(repo, subjects([], {}), "a"), true);
    assert.equal(repo.stored().agents.has("a"), false);
  });
});

test("an overwrite (previous given) keeps the agent's colour, a colour passed still wins", () => {
  withRepo((repo) => {
    const config = subjects(["p1"], { a: "p1", b: "p1" });
    setAgentColour(repo, config, "a", "lime");
    const previous = markColours(repo, config).agents.get("a");
    for (const seed of [1, 2, 3, 4, 5]) {
      assert.equal(colourNewAgent(repo, config, "a", { rng: rngFrom(seed), previous }).colour, "lime", `draw ${seed}`);
    }
    assert.equal(colourNewAgent(repo, config, "a", { colour: "aqua", previous }).colour, "aqua");
    // An overwrite of an agent shown with a read default stores that default, never a new draw.
    const fresh = subjects(["p1"], { x: "p1", y: "p1" });
    withRepo((repo2) => {
      const shown = markColours(repo2, fresh).agents.get("x");
      assert.equal(shown.stored, false);
      const kept = colourNewAgent(repo2, fresh, "x", { rng: () => 0.999, previous: shown });
      assert.equal(kept.colour, shown.colour);
      assert.equal(kept.stored, true);
    });
  });
});

test("a write in a group pins the read defaults of its unstored siblings, as they were shown", () => {
  withRepo((repo) => {
    // Legacy checkout: nothing stored, three agents of p1, two projects.
    const before = subjects(["p1", "p2"], { a: "p1", b: "p1", c: "p1" });
    const shown = markColours(repo, before);
    // A new agent of p1 is stored: a, b, c keep what they were shown.
    const after = subjects(["p1", "p2"], { a: "p1", b: "p1", c: "p1", d: "p1" });
    const d = colourNewAgent(repo, after, "d", { rng: rngFrom(11) });
    const now = markColours(repo, after);
    for (const id of ["a", "b", "c"]) {
      assert.equal(now.agents.get(id).colour, shown.agents.get(id).colour, id);
      assert.equal(now.agents.get(id).stored, true, `${id} pinned`);
    }
    assert.ok(!["a", "b", "c"].map((id) => shown.agents.get(id).colour).includes(d.colour), "d avoids them");
    // A chosen project colour pins the other projects' grounds.
    const p2 = now.projects.get("p2").colour;
    setProjectColour(repo, after, "p1", p2 === "moss" ? "plum" : "moss");
    assert.equal(markColours(repo, after).projects.get("p2").colour, p2);
    assert.equal(markColours(repo, after).projects.get("p2").stored, true);
  });
  withRepo((repo) => {
    // A move pins both groups; a delete pins the group it left.
    const before = subjects(["p1", "p2"], { a: "p1", b: "p1", c: "p2", e: "p2" });
    const shown = markColours(repo, before);
    const moved = subjects(["p1", "p2"], { a: "p2", b: "p1", c: "p2", e: "p2" });
    colourUpdatedAgent(repo, moved, "a", shown.agents.get("a"), { rng: rngFrom(5) });
    for (const id of ["b", "c", "e"])
      assert.equal(markColours(repo, moved).agents.get(id).colour, shown.agents.get(id).colour);
    const gone = subjects(["p1", "p2"], { a: "p2", b: "p1", e: "p2" });
    repo.delete("agent", "e");
    const shownGone = markColours(repo, moved);
    assert.equal(forgetAgentColour(repo, gone, "c", moved), true);
    assert.equal(markColours(repo, gone).agents.get("e").colour, shownGone.agents.get("e").colour);
    assert.equal(repo.stored().agents.has("c"), false);
  });
});
