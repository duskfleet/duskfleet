/**
 * The agent mark's colours through the CLI and the MCP tools (issue #638): `agents` and
 * `list_agents` show each agent's colour and its project's, an existing checkout with nothing
 * stored gets colours on read without a file rewritten, a colour outside the palette is refused
 * before anything is written, and create / update / delete store and drop the values.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AGENT_COLOURS, ColourRepository, openDatabase, PROJECT_COLOURS } from "@duskfleet/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { testEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");
const cliEntry = path.join(here, "..", "dist", "cli.js");
const serverEntry = path.join(here, "..", "dist", "index.js");

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-colours-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\ndefault_agent: coder\nclaude:\n  binary: ${JSON.stringify(fakeBinary)}\n`,
  );
  writeFileSync(
    path.join(configDir, "projects.yaml"),
    `projects:\n  demo:\n    path: ${JSON.stringify(realpathSync(project))}\n`,
  );
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\npermission_mode: acceptEdits\n---\nBe brief.\n`);
  writeFileSync(
    path.join(configDir, "agents", "reviewer.md"),
    `---\nproject: demo\npermission_mode: dontAsk\n---\nReview.\n`,
  );
  return { root, configDir, dataDir: path.join(root, "data") };
}

function cli(configDir, args) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" }),
    encoding: "utf8",
  });
}

function storedRows(dataDir) {
  const db = openDatabase(dataDir);
  try {
    return new ColourRepository(db).stored();
  } finally {
    db.close();
  }
}

function ok(result) {
  assert.equal(result.isError ?? false, false, `tool returned error: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

test("an existing checkout with no colours stored: agents shows one for every agent, nothing is written", () => {
  const { root, configDir, dataDir } = makeRoot();
  const files = ["duskfleet.yaml", "projects.yaml", "agents/coder.md", "agents/reviewer.md"];
  const before = files.map((f) => readFileSync(path.join(configDir, f), "utf8"));
  try {
    const listed = cli(configDir, ["agents", "--json"]);
    assert.equal(listed.status, 0, listed.stderr);
    const byId = Object.fromEntries(JSON.parse(listed.stdout).map((a) => [a.id, a]));
    assert.ok(AGENT_COLOURS.includes(byId.coder.colour));
    assert.equal(byId.coder.projectColour, null, "no project: the night tile");
    assert.ok(AGENT_COLOURS.includes(byId.reviewer.colour));
    assert.ok(PROJECT_COLOURS.includes(byId.reviewer.projectColour));

    const again = JSON.parse(cli(configDir, ["agents", "--json"]).stdout);
    assert.deepEqual(
      again.map((a) => [a.id, a.colour, a.projectColour]),
      Object.values(byId).map((a) => [a.id, a.colour, a.projectColour]),
      "the same default on every read",
    );

    const human = cli(configDir, ["agents"]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /COLOUR/);
    assert.match(human.stdout, new RegExp(`${byId.coder.colour} on night`));
    assert.match(human.stdout, new RegExp(`${byId.reviewer.colour} on ${byId.reviewer.projectColour}`));

    assert.deepEqual(
      files.map((f) => readFileSync(path.join(configDir, f), "utf8")),
      before,
      "no file rewritten",
    );
    const rows = storedRows(dataDir);
    assert.equal(rows.agents.size + rows.projects.size, 0, "no colour stored behind the user's back");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents create --colour: a palette name is stored, any other value is refused before the file is written", () => {
  const { root, configDir, dataDir } = makeRoot();
  try {
    const refused = cli(configDir, ["agents", "create", "fixer", "--colour", "red", "--", "Fix it."]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /--colour must be one of chalk, lemon, lime/);
    assert.equal(existsSync(path.join(dataDir, "agents", "fixer.md")), false);

    const created = cli(configDir, ["agents", "create", "fixer", "--colour", "lime", "--json", "--", "Fix it."]);
    assert.equal(created.status, 0, created.stderr);
    assert.equal(JSON.parse(created.stdout).agent.colour, "lime");
    assert.equal(storedRows(dataDir).agents.get("fixer"), "lime");

    const other = cli(configDir, ["agents", "create", "helper", "--json", "--", "Help."]);
    assert.equal(other.status, 0, other.stderr);
    const helper = JSON.parse(other.stdout).agent;
    assert.ok(AGENT_COLOURS.includes(helper.colour));
    assert.notEqual(helper.colour, "lime", "fixer has lime among the agents with no project");

    // --force on an existing agent keeps its colour, --colour still wins.
    for (let i = 0; i < 4; i++) {
      const forced = cli(configDir, ["agents", "create", "fixer", "--force", "--json", "--", "Fix it again."]);
      assert.equal(forced.status, 0, forced.stderr);
      assert.equal(JSON.parse(forced.stdout).agent.colour, "lime", `--force ${i}`);
    }
    const recoloured = cli(configDir, [
      "agents",
      "create",
      "fixer",
      "--force",
      "--colour",
      "aqua",
      "--json",
      "--",
      "Fix.",
    ]);
    assert.equal(recoloured.status, 0, recoloured.stderr);
    assert.equal(storedRows(dataDir).agents.get("fixer"), "aqua");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("create_agent / update_agent / delete_agent / list_agents / list_projects carry the colours", async () => {
  const { root, configDir, dataDir } = makeRoot();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" }),
    stderr: "pipe",
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    await client.connect(transport);
    const base = { kind: "own", system_prompt: "Do it.", project: "demo" };

    const refused = await client.callTool({ name: "create_agent", arguments: { id: "a1", ...base, colour: "red" } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /unknown agent colour "red": use one of chalk, lemon, lime, aqua/);
    assert.equal(existsSync(path.join(dataDir, "agents", "a1.md")), false, "refused before the file is written");

    const a1 = ok(await client.callTool({ name: "create_agent", arguments: { id: "a1", ...base, colour: "aqua" } }));
    assert.equal(a1.agent.colour, "aqua");
    assert.ok(PROJECT_COLOURS.includes(a1.agent.projectColour));

    const a2 = ok(await client.callTool({ name: "create_agent", arguments: { id: "a2", ...base } }));
    assert.ok(AGENT_COLOURS.includes(a2.agent.colour));
    assert.notEqual(a2.agent.colour, "aqua");

    const listed = ok(await client.callTool({ name: "list_agents", arguments: {} }));
    const byId = Object.fromEntries(listed.agents.map((a) => [a.id, a]));
    assert.equal(byId.a1.colour, "aqua");
    assert.equal(byId.a1.projectColour, byId.reviewer.projectColour, "same project, same ground");
    assert.equal(byId.coder.projectColour, null);

    const projects = ok(await client.callTool({ name: "list_projects", arguments: {} }));
    assert.equal(projects.projects.find((p) => p.id === "demo").colour, byId.a1.projectColour);

    // Moved out of the project: aqua is free among the agents with no project, it stays.
    const moved = ok(await client.callTool({ name: "update_agent", arguments: { id: "a1", clear: ["project"] } }));
    assert.equal(moved.agent.colour, "aqua");
    assert.equal(moved.agent.projectColour, null);

    const badUpdate = await client.callTool({ name: "update_agent", arguments: { id: "a2", colour: "teal" } });
    assert.equal(badUpdate.isError, true, "a ground name is not a figure colour");
    const recoloured = ok(await client.callTool({ name: "update_agent", arguments: { id: "a2", colour: "blush" } }));
    assert.equal(recoloured.agent.colour, "blush");

    // overwrite: true keeps the stored colour (never re-rolled); a colour passed still wins.
    for (let i = 0; i < 4; i++) {
      const again = ok(
        await client.callTool({ name: "create_agent", arguments: { id: "a2", ...base, overwrite: true } }),
      );
      assert.equal(again.agent.colour, "blush", `overwrite ${i}`);
    }
    assert.equal(storedRows(dataDir).agents.get("a2"), "blush");
    const chosen = ok(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "a2", ...base, overwrite: true, colour: "chalk" },
      }),
    );
    assert.equal(chosen.agent.colour, "chalk");

    ok(await client.callTool({ name: "delete_agent", arguments: { id: "a2" } }));
    assert.equal(storedRows(dataDir).agents.has("a2"), false, "the colour of a deleted agent goes with it");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});
