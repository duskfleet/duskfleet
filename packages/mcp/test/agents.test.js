/**
 * Agent management over MCP: create_agent / update_agent / delete_agent write
 * Markdown files into user_agents_dir, never into config/agents, and the new
 * agent is runnable right away (config is re-read per call).
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { testEnv } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBinary = path.join(here, "fake-claude.js");
const serverEntry = path.join(here, "..", "dist", "index.js");

function ok(result) {
  assert.equal(result.isError ?? false, false, `tool returned error: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}
function fails(result, pattern) {
  assert.equal(result.isError, true, "expected the tool to fail");
  assert.match(result.content[0].text, pattern);
}

test("list_agents shows no budget for an agent whose harness cannot stop at one (#559)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-agents-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\nclaude:\n  binary: "${fakeBinary}"\n  default_max_budget_usd: 5\n`,
  );
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\nname: Coder\n---\nBe brief.\n`);
  for (const harness of ["codex", "cursor"])
    writeFileSync(
      path.join(configDir, "agents", `${harness}-agent.md`),
      `---\nharness: ${harness}\npermission_mode: dontAsk\n---\nBe brief.\n`,
    );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" }),
    stderr: "pipe",
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    await client.connect(transport);
    const listed = ok(await client.callTool({ name: "list_agents", arguments: {} }));
    const byId = Object.fromEntries(listed.agents.map((a) => [a.id, a]));
    assert.equal(byId.coder.maxBudgetUsd, 5, "claude: the global default");
    assert.equal(byId.coder.wrapUpReserveUsd, 0.5);
    for (const id of ["codex-agent", "cursor-agent"]) {
      assert.equal(byId[id].maxBudgetUsd, null, `${id}: no cap that nothing enforces`);
      assert.equal(byId[id].wrapUpReserveUsd, null, `${id}: no wrap-up reserve`);
    }
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents can be created, updated, run and deleted over MCP without touching config/agents", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-agents-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    `data_dir: ../data\ndefault_agent: coder\nclaude:\n  binary: "${fakeBinary}"\n`,
  );
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\nname: Coder\n---\nBe brief.\n`);
  const userDir = path.join(root, "data", "agents");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" }),
    stderr: "pipe",
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    await client.connect(transport);

    // create
    const created = ok(
      await client.callTool({
        name: "create_agent",
        arguments: {
          id: "test-fixer",
          kind: "own",
          description: "Fixes tests",
          model: "haiku",
          allowed_tools: ["Bash(npm test:*)"],
          max_budget_usd: 1,
          system_prompt: "Fix the tests. Never edit them.",
        },
      }),
    );
    assert.equal(created.created, true);
    assert.equal(created.agent.source, "user");
    assert.equal(created.agent.path, path.join(userDir, "test-fixer.md"));
    assert.ok(existsSync(created.agent.path));
    assert.deepEqual(readdirSync(path.join(configDir, "agents")), ["coder.md"], "config/agents must stay untouched");
    const md = readFileSync(created.agent.path, "utf8");
    assert.match(md, /^---\n/);
    assert.match(md, /model: haiku/);
    assert.match(md, /Fix the tests\. Never edit them\./);

    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "blank-model", kind: "own", model: "   ", system_prompt: "x" },
      }),
      /model/,
    );
    assert.equal(existsSync(path.join(userDir, "blank-model.md")), false, "blank model create writes nothing");

    const beforeBlankUpdate = readFileSync(created.agent.path, "utf8");
    fails(
      await client.callTool({ name: "update_agent", arguments: { id: "test-fixer", model: "  " } }),
      /model/,
    );
    assert.equal(readFileSync(created.agent.path, "utf8"), beforeBlankUpdate, "blank model update is atomic");

    // visible immediately, and runnable
    const listed = ok(await client.callTool({ name: "list_agents", arguments: {} }));
    assert.deepEqual(listed.agents.map((a) => `${a.id}:${a.source}`).sort(), ["coder:builtin", "test-fixer:user"]);
    assert.equal(listed.userAgentsDir, userDir);

    const run = ok(
      await client.callTool({
        name: "run_agent",
        arguments: { prompt: "go", project_path: project, agent_id: "test-fixer", wait_seconds: 10 },
      }),
    );
    assert.equal(run.status, "completed");
    assert.equal(run.agentId, "test-fixer");
    assert.ok(run.command.argv.includes("--allowedTools"));
    assert.ok(run.command.argv.includes("Bash(npm test:*)"));
    // max_budget_usd 1 → $0.50 for the main pass, $0.50 reserve for the wrap-up pass (10% floored at $0.50, capped at half)
    assert.equal(run.command.argv[run.command.argv.indexOf("--max-budget-usd") + 1], "0.5");
    assert.equal(created.agent.wrapUpReserveUsd, 0.5, "list/create report the effective reserve");

    assert.equal(created.kind, "own");
    assert.equal(created.agent.kind, "own");
    // duplicate id without overwrite
    fails(
      await client.callTool({ name: "create_agent", arguments: { id: "test-fixer", kind: "own", system_prompt: "x" } }),
      /already exists/,
    );
    // builtin id without overwrite
    fails(
      await client.callTool({ name: "create_agent", arguments: { id: "coder", kind: "own", system_prompt: "x" } }),
      /builtin agent/,
    );
    // bypassPermissions is not offered
    const bypass = await client.callTool({
      name: "create_agent",
      arguments: { id: "danger", kind: "own", system_prompt: "x", permission_mode: "bypassPermissions" },
    });
    assert.equal(bypass.isError, true);
    // the kind is mandatory and must be consistent with the fields
    const noKind = await client.callTool({ name: "create_agent", arguments: { id: "nokind", system_prompt: "x" } });
    assert.equal(noKind.isError, true, "kind is required");
    fails(
      await client.callTool({ name: "create_agent", arguments: { id: "empty-own", kind: "own" } }),
      /needs a system_prompt/,
    );
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "mixed", kind: "own", system_prompt: "x", claude_agent: "whatever" },
      }),
      /cannot have claude_agent/,
    );
    fails(
      await client.callTool({ name: "create_agent", arguments: { id: "link-no-target", kind: "link" } }),
      /needs claude_agent/,
    );
    // a reserve above half of the budget is refused, not silently capped (default budget is $5 when max_budget_usd is unset)
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "big-reserve", kind: "own", system_prompt: "x", max_budget_usd: 1, wrap_up_reserve_usd: 2 },
      }),
      /cannot exceed half of the budget/,
    );
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "big-reserve", kind: "own", system_prompt: "x", wrap_up_reserve_usd: 3 },
      }),
      /default max budget 5/,
    );
    fails(
      await client.callTool({ name: "update_agent", arguments: { id: "test-fixer", wrap_up_reserve_usd: 0.6 } }),
      /cannot exceed half of the budget/,
    );
    assert.ok(!existsSync(path.join(userDir, "big-reserve.md")), "nothing written for a refused reserve");

    // public-repo hygiene (#72): home paths and secrets are refused before writing; add_dirs fold to ~
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "leaky", kind: "own", system_prompt: `Edit ${["", "home", "bob"].join("/")}/repo` },
      }),
      /not written.*system_prompt: Linux home path/,
    );
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "leaky", kind: "own", system_prompt: `Use ${"sk-ant-"}${"x".repeat(24)}` },
      }),
      /Anthropic API key/,
    );
    assert.ok(!existsSync(path.join(userDir, "leaky.md")), "nothing written for a refused spec");
    const tilde = ok(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "tilde", kind: "own", system_prompt: "x", add_dirs: [path.join(homedir(), "elsewhere")] },
      }),
    );
    assert.match(readFileSync(tilde.agent.path, "utf8"), /add_dirs:\n\s+- ~\/elsewhere\n/);
    assert.deepEqual(tilde.agent.addDirs, [path.join(homedir(), "elsewhere")], "the loader expands it again");
    ok(await client.callTool({ name: "update_agent", arguments: { id: "tilde", description: "round trip" } }));
    ok(await client.callTool({ name: "delete_agent", arguments: { id: "tilde" } }));

    // update merges and can clear optional fields
    const updated = ok(
      await client.callTool({
        name: "update_agent",
        arguments: { id: "test-fixer", description: "Fixes failing tests", clear: ["max_budget_usd"] },
      }),
    );
    assert.equal(updated.agent.description, "Fixes failing tests");
    assert.equal(updated.agent.model, "haiku", "untouched fields are kept");
    assert.deepEqual(updated.agent.allowedTools, ["Bash(npm test:*)"]);
    assert.equal(updated.agent.maxBudgetUsd, 5, "cleared field falls back to the global default");
    assert.equal(updated.agent.systemPrompt, "Fix the tests. Never edit them.");

    // an explicit harness can be cleared back to unset (the default, out of the agent hash)
    const fixerFile = path.join(userDir, "test-fixer.md");
    ok(await client.callTool({ name: "update_agent", arguments: { id: "test-fixer", harness: "claude" } }));
    assert.match(readFileSync(fixerFile, "utf8"), /^harness: claude$/m);
    const unset = ok(
      await client.callTool({ name: "update_agent", arguments: { id: "test-fixer", clear: ["harness"] } }),
    );
    assert.doesNotMatch(readFileSync(fixerFile, "utf8"), /^harness:/m);
    assert.equal(unset.agent.harness ?? "claude", "claude");

    // builtin agents are protected
    fails(
      await client.callTool({ name: "update_agent", arguments: { id: "coder", description: "x" } }),
      /builtin agent/,
    );
    fails(await client.callTool({ name: "delete_agent", arguments: { id: "coder" } }), /cannot be deleted/);

    // user override of a builtin, then delete falls back to the builtin
    const override = ok(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "coder", kind: "own", overwrite: true, model: "haiku", system_prompt: "Override." },
      }),
    );
    assert.equal(override.overrode, "builtin");
    assert.equal(
      ok(await client.callTool({ name: "list_agents", arguments: {} })).agents.find((a) => a.id === "coder").source,
      "user",
    );
    const deleted = ok(await client.callTool({ name: "delete_agent", arguments: { id: "coder" } }));
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.nowResolvesTo.source, "builtin");

    // link to an agent the project defines
    mkdirSync(path.join(project, ".claude", "agents"), { recursive: true });
    writeFileSync(
      path.join(project, ".claude", "agents", "coordinator.md"),
      `---\nname: coordinator\ndescription: Runs the show\ntools: Read, Grep\nmodel: claude-sonnet-5\n---\nYou coordinate.\n`,
    );
    const projectAgents = ok(
      await client.callTool({ name: "list_project_agents", arguments: { project_path: project } }),
    );
    assert.deepEqual(
      projectAgents.agents.map((a) => [a.name, a.tools, a.model]),
      [["coordinator", ["Read", "Grep"], "claude-sonnet-5"]],
    );
    // a link needs the folder that defines the agent
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "sl-coordinator", kind: "link", claude_agent: "coordinator" },
      }),
      /pass project_path/,
    );
    // pointing at a folder without .claude/agents is refused
    const bare = path.join(root, "bare");
    mkdirSync(bare);
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "sl-coordinator", kind: "link", claude_agent: "coordinator", project_path: bare },
      }),
      /no \.claude\/agents/,
    );
    // a folder with agents but not yet a project: registered privately under the folder name, agent bound to it
    const linkedByPath = ok(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "by-path", kind: "link", claude_agent: "coordinator", project_path: project },
      }),
    );
    assert.equal(linkedByPath.kind, "link");
    assert.equal(linkedByPath.agent.project, "project", "slug of the folder name");
    assert.equal(linkedByPath.project.path, realpathSync(project));
    assert.match(readFileSync(path.join(root, "data", "projects.yaml"), "utf8"), /project:\n\s+path: /);
    assert.ok(
      ok(await client.callTool({ name: "list_projects", arguments: {} })).projects.some((p) => p.id === "project"),
    );
    // same folder again with a different id → refused (already registered)
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: {
          id: "by-path-2",
          kind: "link",
          claude_agent: "coordinator",
          project_path: project,
          project: "other",
        },
      }),
      /already registered as project "project"/,
    );
    ok(await client.callTool({ name: "delete_agent", arguments: { id: "by-path" } }));
    // now register the same folder under the id "demo" the rest of the test expects
    writeFileSync(path.join(configDir, "projects.yaml"), `projects:\n  demo:\n    path: ${project}\n`);
    writeFileSync(path.join(root, "data", "projects.yaml"), `projects: {}\n`);
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "sl-coordinator", kind: "link", claude_agent: "nope", project: "demo" },
      }),
      /defines no agent "nope".*available: coordinator/,
    );
    const linked = ok(
      await client.callTool({
        name: "create_agent",
        arguments: {
          id: "sl-coordinator",
          kind: "link",
          claude_agent: "coordinator",
          project: "demo",
          permission_mode: "dontAsk",
        },
      }),
    );
    assert.equal(linked.kind, "link");
    assert.equal(linked.agent.kind, "link");
    assert.equal(linked.agent.claudeAgent, "coordinator");
    // unlink via update: becomes "own", so it needs a prompt
    fails(
      await client.callTool({ name: "update_agent", arguments: { id: "sl-coordinator", clear: ["claude_agent"] } }),
      /needs a system_prompt/,
    );
    const unlinked = ok(
      await client.callTool({
        name: "update_agent",
        arguments: { id: "sl-coordinator", clear: ["claude_agent"], system_prompt: "Now on my own." },
      }),
    );
    assert.equal(unlinked.kind, "own");
    const relinked = ok(
      await client.callTool({
        name: "update_agent",
        arguments: { id: "sl-coordinator", kind: "link", claude_agent: "coordinator" },
      }),
    );
    assert.equal(relinked.agent.claudeAgent, "coordinator");
    assert.deepEqual(relinked.warnings, [], "no allowed_tools: nothing to warn about");
    // allowed_tools the project agent (tools: Read, Grep) does not declare: a warning, never a refusal
    const figmaLink = ok(
      await client.callTool({
        name: "create_agent",
        arguments: {
          id: "figma-link",
          kind: "link",
          claude_agent: "coordinator",
          project: "demo",
          allowed_tools: ["Read(src/**)", "Grep", "mcp__claude_ai_Figma"],
        },
      }),
    );
    assert.equal(figmaLink.created, true);
    assert.equal(figmaLink.warnings.length, 1);
    assert.match(figmaLink.warnings[0], /"mcp__claude_ai_Figma" is not in the tools: of .*coordinator\.md/);
    const covered = ok(
      await client.callTool({ name: "update_agent", arguments: { id: "figma-link", allowed_tools: ["Read", "Grep"] } }),
    );
    assert.deepEqual(covered.warnings, [], "fully covered by the project agent's tools:");
    const uncovered = ok(
      await client.callTool({
        name: "update_agent",
        arguments: { id: "figma-link", allowed_tools: ["Bash(npm test:*)"] },
      }),
    );
    assert.equal(uncovered.updated, true);
    assert.match(uncovered.warnings[0], /"Bash\(npm test:\*\)" is not in the tools:/);
    ok(await client.callTool({ name: "delete_agent", arguments: { id: "figma-link" } }));
    const linkedRun = ok(
      await client.callTool({
        name: "run_agent",
        arguments: { prompt: "go", agent_id: "sl-coordinator", wait_seconds: 10 },
      }),
    );
    assert.equal(linkedRun.status, "completed");
    const ai = linkedRun.command.argv.indexOf("--agent");
    assert.ok(ai >= 0 && linkedRun.command.argv[ai + 1] === "coordinator", "--agent is passed to claude");

    // project binding: default target, refused elsewhere, grouped in list_agents
    const bound = ok(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "demo-bot", kind: "own", project: "demo", system_prompt: "Demo only." },
      }),
    );
    assert.equal(bound.agent.project, "demo");
    const grouped = ok(await client.callTool({ name: "list_agents", arguments: {} }));
    assert.deepEqual(grouped.byProject["demo"].sort(), ["demo-bot", "sl-coordinator"]);
    assert.ok(grouped.byProject["(any project)"].includes("coder"));
    const defaulted = ok(
      await client.callTool({ name: "run_agent", arguments: { prompt: "ok", agent_id: "demo-bot", wait_seconds: 10 } }),
    );
    assert.equal(defaulted.projectId, "demo");
    assert.equal(defaulted.status, "completed");
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    fails(
      await client.callTool({
        name: "run_agent",
        arguments: { prompt: "ok", agent_id: "demo-bot", project_path: elsewhere },
      }),
      /belongs to project "demo"/,
    );
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { id: "ghost", kind: "own", system_prompt: "x", project: "no-such-project" },
      }),
      /not in projects.yaml/,
    );

    // delete a plain user agent
    const gone = ok(await client.callTool({ name: "delete_agent", arguments: { id: "test-fixer" } }));
    assert.equal(gone.deleted, true);
    assert.equal(gone.nowResolvesTo, null);
    assert.ok(!existsSync(path.join(userDir, "test-fixer.md")));
    fails(await client.callTool({ name: "delete_agent", arguments: { id: "test-fixer" } }), /unknown agent/);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("list_agents names an agent file that does not load; its run fails with that error, never the builtin", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-agents-skip-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  const project = path.join(root, "project");
  mkdirSync(project);
  writeFileSync(path.join(configDir, "duskfleet.yaml"), `data_dir: ../data\nclaude:\n  binary: "${fakeBinary}"\n`);
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\nname: Coder\n---\nBe brief.\n`);
  writeFileSync(path.join(configDir, "agents", "helper.md"), `---\nname: Helper\n---\nHelp.\n`);
  const userDir = path.join(root, "data", "agents");
  mkdirSync(userDir, { recursive: true });
  const bad = path.join(userDir, "helper.md");
  writeFileSync(bad, "---\nmodel: 3\n---\nOverride.\n");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" }),
    stderr: "pipe",
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    await client.connect(transport);
    const listed = ok(await client.callTool({ name: "list_agents", arguments: {} }));
    assert.deepEqual(
      listed.agents.map((a) => a.id),
      ["coder"],
      "the builtin helper is not served in place of the broken override",
    );
    assert.equal(listed.skippedAgents.length, 1);
    assert.equal(listed.skippedAgents[0].id, "helper");
    assert.equal(listed.skippedAgents[0].sourcePath, bad);
    assert.match(listed.skippedAgents[0].error, /model/);

    fails(
      await client.callTool({
        name: "run_agent",
        arguments: { prompt: "go", project_path: project, agent_id: "helper", wait_seconds: 5 },
      }),
      /agent "helper" is unavailable: its file .*helper\.md does not load/,
    );
    const run = ok(
      await client.callTool({
        name: "run_agent",
        arguments: { prompt: "go", project_path: project, agent_id: "coder", wait_seconds: 10 },
      }),
    );
    assert.equal(run.status, "completed", "the other agents still run");

    // Its id stays taken: create needs overwrite, update names the file, delete removes it.
    fails(
      await client.callTool({ name: "create_agent", arguments: { id: "helper", kind: "own", system_prompt: "New." } }),
      /helper\.md does not load .*overwrite: true/,
    );
    assert.ok(existsSync(bad), "the broken file was not overwritten");
    fails(
      await client.callTool({ name: "update_agent", arguments: { id: "helper", description: "x" } }),
      /agent "helper" is unavailable: its file .*helper\.md does not load.*delete_agent/,
    );
    const deleted = ok(await client.callTool({ name: "delete_agent", arguments: { id: "helper" } }));
    assert.deepEqual(deleted.files, [bad]);
    assert.equal(existsSync(bad), false);
    assert.equal(deleted.nowResolvesTo.source, "builtin", "the builtin helper is served again");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("update_agent and delete_agent act on the file a user agent was loaded from, whatever its name (#508)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-agents-named-"));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  writeFileSync(path.join(configDir, "duskfleet.yaml"), `data_dir: ../data\nclaude:\n  binary: "${fakeBinary}"\n`);
  writeFileSync(path.join(configDir, "agents", "coder.md"), `---\nname: Coder\n---\nBe brief.\n`);
  const userDir = path.join(root, "data", "agents");
  mkdirSync(userDir, { recursive: true });
  const hand = (id, body) =>
    `---\nid: ${id}\ndescription: hand-written\nmodel: haiku\npermission_mode: dontAsk\nallowed_tools: [Read]\n---\n${body}\n`;
  // `a-hand.md` sorts before `zed.md`, `zz-hand.md` after `yak.md`: both orders of a stray `<id>.md`.
  const zedFile = path.join(userDir, "a-hand.md");
  const yakFile = path.join(userDir, "zz-hand.md");
  writeFileSync(zedFile, hand("zed", "Zed body v1"));
  writeFileSync(yakFile, hand("yak", "Yak body v1"));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" }),
    stderr: "pipe",
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    await client.connect(transport);
    const zed = ok(await client.callTool({ name: "update_agent", arguments: { id: "zed", description: "updated" } }));
    assert.equal(zed.agent.path, zedFile, "updated in place");
    assert.equal(zed.agent.description, "updated");
    const yak = ok(
      await client.callTool({
        name: "update_agent",
        arguments: { id: "yak", description: "updated", system_prompt: "Yak body v2" },
      }),
    );
    assert.equal(yak.agent.path, yakFile, "updated in place");
    assert.deepEqual(readdirSync(userDir).sort(), ["a-hand.md", "zz-hand.md"], "one file per agent, no new <id>.md");
    assert.match(readFileSync(yakFile, "utf8"), /Yak body v2/);
    assert.match(readFileSync(zedFile, "utf8"), /^id: zed$/m, "the file keeps the id it declares");

    const listed = ok(await client.callTool({ name: "list_agents", arguments: {} }));
    assert.deepEqual(listed.skippedAgents, [], "no duplicate was created");

    for (const [id, file] of [
      ["yak", yakFile],
      ["zed", zedFile],
    ]) {
      const deleted = ok(await client.callTool({ name: "delete_agent", arguments: { id } }));
      assert.deepEqual(deleted.files, [file]);
      assert.equal(deleted.nowResolvesTo, null, `no definition of ${id} is left`);
      assert.equal(existsSync(file), false);
    }
    assert.deepEqual(readdirSync(userDir), []);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a linked folder under the home directory is registered as ~/..., without the path in its description", {
  skip: process.platform === "win32",
}, async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "duskfleet-home-link-")));
  const home = path.join(root, "home");
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  writeFileSync(path.join(configDir, "duskfleet.yaml"), `data_dir: ../data\nclaude:\n  binary: "${fakeBinary}"\n`);
  const defineAgent = (dir) => {
    mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    writeFileSync(path.join(dir, ".claude", "agents", "helper.md"), "---\nname: helper\n---\nYou help.\n");
  };
  const app = path.join(home, "code", "app");
  const legacy = path.join(home, "code", "legacy");
  defineAgent(app);
  defineAgent(legacy);
  const registry = path.join(root, "data", "projects.yaml");
  mkdirSync(path.dirname(registry), { recursive: true });
  // an entry written before #460: absolute home path
  writeFileSync(registry, `projects:\n  legacy:\n    path: ${legacy}\n`);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn", HOME: home }),
    stderr: "pipe",
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    await client.connect(transport);
    const link = (id, dir) =>
      client.callTool({
        name: "create_agent",
        arguments: { id, kind: "link", claude_agent: "helper", project_path: dir },
      });

    const first = ok(await link("app-helper", app));
    assert.equal(first.agent.project, "app");
    assert.equal(first.project.path, app, "runs resolve the same directory as before");
    const text = readFileSync(registry, "utf8");
    assert.match(text, /app:\n\s+path: ~\/code\/app\n\s+description: Registered by create_agent \(link\)\n/);
    assert.ok(!text.includes(app), "no home path anywhere in the new entry");

    const second = ok(await link("app-helper-2", app));
    assert.equal(second.agent.project, "app", "a second link to the same folder reuses the entry");

    const old = ok(await link("legacy-helper", legacy));
    assert.equal(old.agent.project, "legacy", "an older entry with an absolute path is still matched");
    assert.equal(readFileSync(registry, "utf8"), text, "no new entry for either folder");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refused create_agent or update_agent with project_path leaves the project registry as it was (#536)", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "duskfleet-link-rollback-")));
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  writeFileSync(path.join(configDir, "duskfleet.yaml"), `data_dir: ../data\nclaude:\n  binary: "${fakeBinary}"\n`);
  const defineAgent = (dir) => {
    mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    writeFileSync(
      path.join(dir, ".claude", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: reviews\ntools: Read, Grep\n---\nReview.\n",
    );
  };
  const proj = path.join(root, "proj");
  const other = path.join(root, "other");
  defineAgent(proj);
  defineAgent(other);
  const registry = path.join(root, "data", "projects.yaml");
  const userAgent = path.join(root, "data", "agents", "rev-link.md");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: testEnv({ DUSKFLEET_CONFIG: configDir, DUSKFLEET_LOG_LEVEL: "warn" }),
    stderr: "pipe",
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  try {
    await client.connect(transport);
    const base = { id: "rev-link", kind: "link", project_agent: "reviewer" };
    const tooMuchReserve = { max_budget_usd: 0.1, wrap_up_reserve_usd: 5 };

    // no registry yet: the refused create leaves none behind, and writes no agent
    fails(
      await client.callTool({ name: "create_agent", arguments: { ...base, project_path: proj, ...tooMuchReserve } }),
      /cannot exceed half of the budget/,
    );
    assert.equal(existsSync(registry), false, "no registry file left by a refused create");
    assert.equal(existsSync(userAgent), false);
    const projects = ok(await client.callTool({ name: "list_projects", arguments: {} })).projects;
    assert.ok(!projects.some((p) => sameDir(p.path, proj)), "the folder is not a project");

    // the retry with the id the user chose registers the folder under it
    const created = ok(
      await client.callTool({ name: "create_agent", arguments: { ...base, project_path: proj, project: "reviews" } }),
    );
    assert.equal(created.agent.project, "reviews");
    const text = readFileSync(registry, "utf8");
    assert.match(text, /reviews:\n\s+path: /);

    // an existing registry keeps its exact content when an update moving the link to a new folder is refused
    fails(
      await client.callTool({
        name: "update_agent",
        arguments: { id: "rev-link", project_path: other, ...tooMuchReserve },
      }),
      /cannot exceed half of the budget/,
    );
    assert.equal(readFileSync(registry, "utf8"), text, "the refused update registered nothing");
    assert.equal(
      ok(await client.callTool({ name: "list_agents", arguments: {} })).agents.find((a) => a.id === "rev-link").project,
      "reviews",
    );

    // and a refused create onto the existing registry too
    fails(
      await client.callTool({
        name: "create_agent",
        arguments: { ...base, id: "rev-other", project_path: other, ...tooMuchReserve },
      }),
      /cannot exceed half of the budget/,
    );
    assert.equal(readFileSync(registry, "utf8"), text, "the refused create registered nothing");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const sameDir = (a, b) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
};
