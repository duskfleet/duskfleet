/**
 * Config loader: agent overrides, project registry merge, kind validation and what a
 * malformed agent file does to a reload. Each test builds its own config dir under tmp.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  agentToSpec,
  agentWriteTarget,
  assertAgentFileFree,
  assertAgentIdFree,
  assertAgentKind,
  assertAgentSpecClean,
  ConfigFileError,
  createAgentFromFields,
  deleteAgentFileAt,
  deleteSkippedUserAgentFiles,
  guessAgentId,
  loadAgentDir,
  loadAgents,
  loadConfig,
  parseAgentSpec,
  RunManager,
  skippedAgentError,
  skippedUserAgentFiles,
  writeAgentAndVerify,
} from "@duskfleet/core";

const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A config dir (`<root>/config`) with its data dir next to it, as in the repo. */
function makeConfig({ agents = {}, userAgents = {}, projects = null, userProjects = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "df-core-loader-"));
  roots.push(root);
  const configDir = path.join(root, "config");
  const dataDir = path.join(root, "data");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  mkdirSync(path.join(dataDir, "agents"), { recursive: true });
  writeFileSync(path.join(configDir, "duskfleet.yaml"), "data_dir: ../data\n");
  for (const [id, text] of Object.entries(agents)) writeFileSync(path.join(configDir, "agents", `${id}.md`), text);
  for (const [id, text] of Object.entries(userAgents)) writeFileSync(path.join(dataDir, "agents", `${id}.md`), text);
  if (projects) writeFileSync(path.join(configDir, "projects.yaml"), projects);
  if (userProjects) writeFileSync(path.join(dataDir, "projects.yaml"), userProjects);
  return { root, configDir, dataDir };
}

const agentFile = (description, extra = "") => `---\ndescription: ${description}\n${extra}---\nYou are a test agent.\n`;

test("a user agent in data/agents overrides the builtin with the same id", () => {
  const { configDir } = makeConfig({
    agents: { helper: agentFile("builtin helper"), other: agentFile("builtin other") },
    userAgents: { helper: agentFile("user helper", "model: haiku\n") },
  });
  const config = loadConfig(configDir);
  const helper = config.agents.get("helper");
  assert.equal(helper.source, "user");
  assert.equal(helper.description, "user helper");
  assert.equal(helper.model, "haiku");
  assert.equal(config.agents.get("other").source, "builtin", "untouched builtins stay");
});

test("scheduler.auto_pause: missing = true, a boolean is kept, anything else is refused", () => {
  const { configDir } = makeConfig();
  assert.equal(loadConfig(configDir).scheduler.autoPause, true);
  writeFileSync(path.join(configDir, "duskfleet.yaml"), "data_dir: ../data\nscheduler:\n  auto_pause: false\n");
  const off = loadConfig(configDir).scheduler;
  assert.equal(off.autoPause, false);
  assert.equal(off.autoPauseAfter, 5, "the threshold keeps its default while off");
  writeFileSync(path.join(configDir, "duskfleet.yaml"), 'data_dir: ../data\nscheduler:\n  auto_pause: "no"\n');
  assert.throws(() => loadConfig(configDir), /auto_pause/);
});

test("data/projects.yaml merges over config/projects.yaml, same id = the private entry wins", () => {
  const { root, configDir } = makeConfig({
    projects: "projects:\n  shared:\n    path: ../shared-public\n  public-only:\n    path: ../pub\n",
    userProjects:
      "projects:\n  shared:\n    path: ../shared-private\n    inherit_mcp: true\n  private-only:\n    path: ../priv\n",
  });
  const { projects } = loadConfig(configDir);
  assert.deepEqual([...projects.keys()].sort(), ["private-only", "public-only", "shared"]);
  assert.equal(projects.get("public-only").path, path.join(root, "pub"), "relative to config/");
  assert.equal(projects.get("shared").path, path.join(root, "shared-private"), "relative to data/, private wins");
  assert.equal(projects.get("shared").inheritMcp, true);
  assert.equal(projects.get("private-only").path, path.join(root, "priv"));
});

test("a schema error in data/projects.yaml names that file and the key, never a raw zod array (#527)", () => {
  const { configDir, dataDir } = makeConfig({
    projects: "projects:\n  fine:\n    path: ../fine\n",
    userProjects: "projects:\n  demo:\n    path: 42\n",
  });
  const file = path.join(dataDir, "projects.yaml");
  assert.throws(
    () => loadConfig(configDir),
    (err) => {
      assert.ok(err instanceof ConfigFileError);
      assert.equal(err.file, file);
      assert.match(err.message, /^invalid config file /);
      assert.ok(err.message.includes(file), err.message);
      assert.ok(err.message.includes("projects.demo.path: "), err.message);
      assert.ok(!err.message.includes("\n"), "one line");
      assert.ok(!err.message.includes(path.join(configDir, "projects.yaml")), "not the valid public file");
      return true;
    },
  );
});

test("a schema error in duskfleet.yaml names that file and the key (#527)", () => {
  const { configDir } = makeConfig();
  const file = path.join(configDir, "duskfleet.yaml");
  writeFileSync(file, "data_dir: ../data\nclaude:\n");
  assert.throws(
    () => loadConfig(configDir),
    (err) =>
      err instanceof ConfigFileError &&
      err.file === file &&
      err.message.startsWith(`invalid config file ${file}: claude: `) &&
      !err.message.includes("\n"),
  );
});

test("an empty data_dir is refused, naming the file and the key, never resolved to config/ (#649)", () => {
  const { configDir } = makeConfig();
  const file = path.join(configDir, "duskfleet.yaml");
  for (const value of ['""', '"  "']) {
    writeFileSync(file, `data_dir: ${value}\n`);
    assert.throws(
      () => loadConfig(configDir),
      (err) =>
        err instanceof ConfigFileError &&
        err.file === file &&
        err.message === `invalid config file ${file}: data_dir: must not be empty`,
    );
  }
  writeFileSync(file, 'allowed_project_roots: [""]\n');
  assert.throws(() => loadConfig(configDir), /allowed_project_roots\.0: must not be empty/);
  writeFileSync(file, "data_dir:\n");
  assert.equal(loadConfig(configDir).dataDir, path.resolve(configDir, "../data"), "null keeps the default");
});

test("an empty project path is refused, naming the file and the key, never resolved to its folder (#649)", () => {
  const { configDir, dataDir } = makeConfig({ userProjects: 'projects:\n  blank:\n    path: ""\n' });
  const file = path.join(dataDir, "projects.yaml");
  assert.throws(
    () => loadConfig(configDir),
    (err) =>
      err instanceof ConfigFileError &&
      err.file === file &&
      err.message === `invalid config file ${file}: projects.blank.path: must not be empty`,
  );
  writeFileSync(file, 'projects:\n  dirs:\n    path: ../p\n    add_dirs: [""]\n');
  assert.throws(() => loadConfig(configDir), /projects\.dirs\.add_dirs\.0: must not be empty/);
});

test("a malformed agent file is skipped by name, the other agents load", () => {
  const { configDir, dataDir } = makeConfig({ agents: { good: agentFile("fine") } });
  const bad = path.join(dataDir, "agents", "bad.md");
  writeFileSync(bad, "---\npermission_mode: not-a-mode\n---\nbody\n");
  const config = loadConfig(configDir);
  assert.deepEqual([...config.agents.keys()], ["good"]);
  assert.equal(config.skippedAgents.length, 1);
  const [s] = config.skippedAgents;
  assert.equal(s.sourcePath, bad);
  assert.equal(s.id, "bad");
  assert.equal(s.source, "user");
  assert.match(s.error, /permission_mode/);
  assert.match(skippedAgentError(config, "bad"), /agent "bad" is unavailable: its file .*bad\.md does not load/);
  assert.equal(skippedAgentError(config, "good"), null);

  rmSync(bad);
  assert.deepEqual(loadConfig(configDir).skippedAgents, [], "a fixed file loads again");
});

test("a hand-written agent file with a blank model is skipped, never run with --model blank (#619)", () => {
  const { configDir, dataDir } = makeConfig({
    agents: { blank: agentFile("builtin blank", "model: haiku\n") },
    userAgents: {
      blank: agentFile("user blank", 'model: "   "\n'),
      tabs: agentFile("tabs", 'model: "\\t"\n'),
      empty: agentFile("empty", 'model: ""\n'),
      ok: agentFile("ok", "model: haiku\n"),
    },
  });
  const config = loadConfig(configDir);
  assert.deepEqual([...config.agents.keys()], ["ok"], "the builtin of the same id is not a fallback");
  assert.equal(config.agents.get("ok").model, "haiku", "a valid model is kept as is");
  const byId = new Map(config.skippedAgents.map((s) => [s.id, s]));
  assert.deepEqual([...byId.keys()].sort(), ["blank", "empty", "tabs"]);
  assert.match(byId.get("blank").error, /model/);
  assert.match(byId.get("tabs").error, /model/);
  assert.equal(byId.get("blank").sourcePath, path.join(dataDir, "agents", "blank.md"));
});

test("a misspelled frontmatter key skips the file, naming the key and the one it meant (#503)", () => {
  const { configDir } = makeConfig({
    agents: { typo: agentFile("builtin typo", "max_budget_usd: 0.1\n") },
    userAgents: {
      typo: "---\nmodel: haiku\npermission_mode: dontAsk\nallowed-tools: [Read]\nmax_budget: 0.1\ntimeout: 1\nflavour: x\n---\nbody\n",
      ok: agentFile("ok", "max_budget_usd: 0.1\n"),
    },
  });
  const config = loadConfig(configDir);
  assert.deepEqual([...config.agents.keys()], ["ok"], "not loaded with the default budget, nor the builtin");
  assert.equal(config.agents.get("ok").maxBudgetUsd, 0.1);
  assert.equal(config.skippedAgents.length, 1);
  const [s] = config.skippedAgents;
  assert.equal(s.id, "typo");
  assert.match(s.error, /unknown frontmatter key "allowed-tools" \(did you mean allowed_tools\?\)/);
  assert.match(s.error, /unknown frontmatter key "max_budget" \(did you mean max_budget_usd\?\)/);
  assert.match(s.error, /unknown frontmatter key "timeout" \(did you mean timeout_minutes\?\)/);
  assert.match(s.error, /unknown frontmatter key "flavour"(;|$)/, "no guess when nothing is close");
});

test("a file without id: whose name is not a valid agent id is skipped, naming the file (#535)", () => {
  const { configDir, dataDir } = makeConfig({
    userAgents: {
      "My Agent": agentFile("hand written"),
      "x.y": agentFile("dotted"),
      named: agentFile("declared", "id: fine-id\n"),
      "Declared Ok": agentFile("declared in a badly named file", "id: declared-ok\n"),
      plain_ok: agentFile("valid file name"),
    },
  });
  const config = loadConfig(configDir);
  assert.deepEqual([...config.agents.keys()].sort(), ["declared-ok", "fine-id", "plain_ok"]);
  const byId = new Map(config.skippedAgents.map((s) => [s.id, s]));
  assert.deepEqual([...byId.keys()].sort(), ["My Agent", "x.y"]);
  const s = byId.get("My Agent");
  assert.equal(s.sourcePath, path.join(dataDir, "agents", "My Agent.md"));
  assert.equal(s.source, "user");
  assert.match(s.error, /My Agent\.md/);
  assert.match(s.error, /file name "My Agent" is not a valid agent id \(lowercase letters, digits, - or _\)/);
  assert.match(byId.get("x.y").error, /file name "x\.y" is not a valid agent id/);
});

/** A UTF-8 byte order mark, built from its code point so the source holds no invisible character. */
const BOM = String.fromCharCode(0xfeff);

test("a BOM, leading blank lines and trailing spaces on --- still read the frontmatter (#507)", () => {
  const fm =
    "id: IDX\ndescription: hand-written\nmodel: haiku\npermission_mode: dontAsk\nallowed_tools: [Read]\nmax_budget_usd: 0.1\ntimeout_minutes: 2\n";
  const variants = {
    bom: `${BOM}---\n${fm}---\nOnly read files.\n`,
    blank: `\n---\n${fm}---\nOnly read files.\n`,
    blanks: ` \n\t\r\n---\n${fm}---\nOnly read files.\n`,
    trailing: `--- \n${fm}---\t\nOnly read files.\n`,
    crlf: `${BOM}---\r\n${fm.replaceAll("\n", "\r\n")}---\r\nOnly read files.\r\n`,
    "no-body": `---\n${fm}---`,
  };
  const userAgents = Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, v.replace("IDX", k)]));
  const { configDir } = makeConfig({ userAgents });
  const config = loadConfig(configDir);
  assert.deepEqual(config.skippedAgents, []);
  for (const id of Object.keys(variants)) {
    const a = config.agents.get(id);
    assert.ok(a, `${id} loads`);
    assert.equal(a.model, "haiku", `${id}: model read`);
    assert.equal(a.permissionMode, "dontAsk", `${id}: permission mode read`);
    assert.deepEqual(a.allowedTools, ["Read"], `${id}: allow-list read`);
    assert.equal(a.maxBudgetUsd, 0.1, `${id}: budget read`);
    assert.equal(a.timeoutMinutes, 2, `${id}: timeout read`);
    assert.equal(a.systemPrompt, id === "no-body" ? "" : "Only read files.", `${id}: the YAML is not the body`);
  }
});

test("an opening --- that is never closed does not load; a file without --- is all body (#507)", () => {
  const { configDir } = makeConfig({
    userAgents: {
      unclosed: `${BOM}---\nid: unclosed\nmodel: haiku\npermission_mode: dontAsk\nOnly read files.\n`,
      plain: "You are a plain agent.\n---\nnot frontmatter\n",
      empty: `${BOM}---\n---\nUnbound.\n`,
    },
  });
  const config = loadConfig(configDir);
  assert.equal(config.agents.has("unclosed"), false);
  assert.equal(config.skippedAgents.length, 1);
  assert.equal(config.skippedAgents[0].id, "unclosed", "the id line is the guess, BOM or not");
  assert.match(config.skippedAgents[0].error, /never closed/);
  assert.equal(config.agents.get("plain").systemPrompt, "You are a plain agent.\n---\nnot frontmatter");
  assert.equal(config.agents.get("empty").systemPrompt, "Unbound.", "an empty frontmatter block is a frontmatter");
  assert.equal(guessAgentId(`\n${BOM}---\nid: nope\n---\n`), null, "a BOM is only a BOM at the very start");
  assert.equal(guessAgentId(`${BOM}\n--- \nid: guessed\n`), "guessed");
});

test("unreadable YAML, a duplicate id and an unknown project each skip one file only", () => {
  const { configDir, dataDir } = makeConfig({
    userAgents: {
      a: agentFile("first", "id: same\n"),
      b: agentFile("second", "id: same\n"),
      broken: "---\ndescription: [unclosed\n---\nbody\n",
      bound: agentFile("bound", "project: nowhere\n"),
      ok: agentFile("ok"),
    },
  });
  const config = loadConfig(configDir);
  assert.deepEqual([...config.agents.keys()].sort(), ["ok", "same"]);
  assert.equal(config.agents.get("same").description, "first", "the first file of a duplicate id stays");
  const byPath = new Map(config.skippedAgents.map((s) => [path.basename(s.sourcePath), s]));
  assert.deepEqual([...byPath.keys()].sort(), ["b.md", "bound.md", "broken.md"]);
  assert.match(byPath.get("b.md").error, /Duplicate agent id "same"/);
  assert.equal(byPath.get("broken.md").id, "broken", "unreadable frontmatter: the file name is the id");
  assert.match(byPath.get("bound.md").error, /project "nowhere" is not in projects.yaml/);
  assert.ok(byPath.get("bound.md").sourcePath.startsWith(path.join(dataDir, "agents")));
});

test("a broken user agent never falls back to the builtin of the same id", () => {
  const { configDir } = makeConfig({
    agents: { helper: agentFile("builtin helper"), other: agentFile("other") },
    userAgents: { helper: "---\nid: helper\nmodel: 3\n---\nbody\n", bound: agentFile("b", "project: gone\n") },
  });
  writeFileSync(path.join(configDir, "agents", "bound.md"), agentFile("builtin bound"));
  const config = loadConfig(configDir);
  assert.deepEqual([...config.agents.keys()], ["other"], "neither builtin is served in place of the broken file");
  assert.match(skippedAgentError(config, "helper"), /data\/agents\/helper\.md does not load/);
  assert.match(skippedAgentError(config, "bound"), /project "gone"/);
});

test("default_agent naming a skipped agent loads; a run without agent_id fails naming the file", async () => {
  const { configDir, dataDir } = makeConfig({
    userAgents: { main: "---\nmodel: 3\n---\nbody\n", ok: agentFile("ok") },
  });
  writeFileSync(path.join(configDir, "duskfleet.yaml"), "data_dir: ../data\ndefault_agent: main\n");
  const config = loadConfig(configDir);
  assert.equal(config.defaultAgent, "main");
  const runs = new RunManager(config, null, null, { owner: "test@host:1" });
  await assert.rejects(
    runs.startRun({ prompt: "x", projectPath: dataDir }),
    (err) => err.message.includes(path.join(dataDir, "agents", "main.md")) && /unavailable/.test(err.message),
  );
  writeFileSync(path.join(configDir, "duskfleet.yaml"), "data_dir: ../data\ndefault_agent: ghost\n");
  assert.throws(() => loadConfig(configDir), /default_agent "ghost" not found/, "an unknown default still fails");
});

test("an invalid duskfleet.yaml still fails the load, and a reload keeps the previous config", () => {
  const { configDir } = makeConfig({ agents: { good: agentFile("fine") } });
  const config = loadConfig(configDir);
  const runs = new RunManager(config, null, null, { owner: "test@host:1" });

  writeFileSync(path.join(configDir, "duskfleet.yaml"), "data_dir: ../data\nmax_concurrent_runs: lots\n");
  assert.throws(() => loadConfig(configDir), /max_concurrent_runs/);
  const reloaded = runs.reloadConfig();
  assert.equal(reloaded, config, "the previous config object is kept");
  assert.match(runs.configReloadError, /max_concurrent_runs/, "the failed reload is recorded");

  writeFileSync(path.join(configDir, "duskfleet.yaml"), "data_dir: ../data\n");
  assert.deepEqual([...runs.reloadConfig().agents.keys()], ["good"]);
  assert.equal(runs.configReloadError, null, "a successful reload clears it");
});

test("an unknown key in duskfleet.yaml, top level or nested, fails the load naming the file and the key (#526)", () => {
  const { configDir } = makeConfig();
  const file = path.join(configDir, "duskfleet.yaml");
  const refused = (yaml, pattern) => {
    writeFileSync(file, `data_dir: ../data\n${yaml}`);
    assert.throws(
      () => loadConfig(configDir),
      (err) => err.message.startsWith(`invalid config file ${file}: `) && pattern.test(err.message),
      yaml,
    );
  };
  refused(
    "claude:\n  default_max_budget: 0.05\n",
    /unknown key "claude\.default_max_budget" \(did you mean claude\.default_max_budget_usd\?\)/,
  );
  refused(
    "claude:\n  default_timeout: 1\n",
    /unknown key "claude\.default_timeout" \(did you mean claude\.default_timeout_minutes\?\)/,
  );
  refused("max_concurent_runs: 1\n", /unknown key "max_concurent_runs"/);
  refused(
    "scheduler:\n  tick-seconds: 10\n",
    /unknown key "scheduler\.tick-seconds" \(did you mean scheduler\.tick_seconds\?\)/,
  );
  refused("copilot:\n  bin: x\n", /unknown key "copilot\.bin" \(did you mean copilot\.binary\?\)/);
  refused("cursor:\n  path: x\n", /unknown key "cursor\.path"/);
  refused("codex:\n  binaries: x\n", /unknown key "codex\.binaries"/);
  // Every unknown key is named, not only the first.
  refused(
    "foo: 1\nclaude:\n  bar: 2\n",
    /unknown key "foo".*unknown key "claude\.bar"|unknown key "claude\.bar".*unknown key "foo"/,
  );

  writeFileSync(file, "data_dir: ../data\nclaude:\n  default_max_budget_usd: 0.05\n  default_timeout_minutes: 1\n");
  const ok = loadConfig(configDir).claude;
  assert.equal(ok.defaultMaxBudgetUsd, 0.05);
  assert.equal(ok.defaultTimeoutMinutes, 1);
});

test("the shipped config/duskfleet.yaml loads under the strict schema", () => {
  const { configDir } = makeConfig();
  const shipped = fileURLToPath(new URL("../../../config/duskfleet.yaml", import.meta.url));
  writeFileSync(path.join(configDir, "duskfleet.yaml"), readFileSync(shipped, "utf8"));
  assert.equal(loadConfig(configDir).claude.defaultMaxBudgetUsd, 5);
});

test("create still removes a file that does not load, and says why", () => {
  // other.md, written after the load, declares id x: the new x.md sorts after it, so the loader
  // skips x.md as a duplicate.
  const { configDir, dataDir } = makeConfig();
  const config = loadConfig(configDir);
  writeFileSync(path.join(dataDir, "agents", "other.md"), agentFile("taken", "id: x\n"));
  const runs = new RunManager(config, null, null, { owner: "test@host:1" });
  assert.throws(
    () => createAgentFromFields("own", { id: "x", system_prompt: "Hi." }, config, () => runs.reloadConfig()),
    /x\.md did not load \(Duplicate agent id "x".*\); it has been removed again/,
  );
  assert.equal(existsSync(path.join(dataDir, "agents", "x.md")), false, "rolled back");
  assert.equal(loadConfig(configDir).agents.get("x").description, "taken");
});

test("a write of a loaded user agent goes to its own file, whatever its name, and a failed one restores it (#508)", () => {
  const hand = agentFile("hand-written", "id: zed\n");
  const { configDir, dataDir } = makeConfig({ userAgents: { "a-hand": hand } });
  const config = loadConfig(configDir);
  const runs = new RunManager(config, null, null, { owner: "test@host:1" });
  const file = path.join(dataDir, "agents", "a-hand.md");
  assert.equal(agentWriteTarget(config, "zed"), file);
  assert.equal(agentWriteTarget(config, "new"), path.join(dataDir, "agents", "new.md"));

  // The reload does not serve the agent from the file just written: its old content comes back.
  assert.throws(
    () =>
      writeAgentAndVerify(config, { ...agentToSpec(config.agents.get("zed")), description: "lost" }, () => ({
        ...config,
        agents: new Map(),
        skippedAgents: [],
      })),
    /a-hand\.md did not load .*; its previous content has been restored/,
  );
  assert.equal(readFileSync(file, "utf8"), hand, "rolled back to the hand-written file");

  const fresh = writeAgentAndVerify(config, { ...agentToSpec(config.agents.get("zed")), description: "updated" }, () =>
    runs.reloadConfig(),
  );
  assert.equal(fresh.sourcePath, file, "updated in place");
  assert.equal(fresh.description, "updated");
  assert.equal(existsSync(path.join(dataDir, "agents", "zed.md")), false, "no second file of the same id");
  assert.deepEqual(loadConfig(configDir).skippedAgents, []);
});

test("create never writes over a file that holds another agent, overwrite or not (#501)", () => {
  // helper.md declares code-helper: creating "helper" would write helper.md and delete code-helper.
  const hand = agentFile("hand-written", "id: code-helper\n");
  const { configDir, dataDir } = makeConfig({
    userAgents: { helper: hand, broken: "---\nid: code-broken\nmodel: 3\n---\nbody\n" },
  });
  const config = loadConfig(configDir);
  const runs = new RunManager(config, null, null, { owner: "test@host:1" });
  const file = path.join(dataDir, "agents", "helper.md");
  for (const overwrite of [false, true]) {
    assert.doesNotThrow(() => assertAgentIdFree(config, "helper", overwrite, "overwrite: true", null));
    assert.throws(
      () => createAgentFromFields("own", { id: "helper", system_prompt: "New." }, config, () => runs.reloadConfig()),
      (err) => err.message.includes(file) && /holds agent "code-helper", not "helper"/.test(err.message),
    );
  }
  assert.throws(() => assertAgentFileFree(config, "broken"), /holds agent "code-broken"/, "a skipped file too");
  assert.equal(readFileSync(file, "utf8"), hand, "the hand-written file is untouched");
  assert.equal(loadConfig(configDir).agents.get("code-helper").description, "hand-written");

  // A file the loaded config does not know yet is refused as well.
  writeFileSync(path.join(dataDir, "agents", "late.md"), agentFile("late", "id: other\n"));
  assert.throws(() => assertAgentFileFree(config, "late"), /late\.md already exists and does not hold agent "late"/);
  // The agent's own file stays writable (overwrite / update).
  assert.doesNotThrow(() => assertAgentFileFree(loadConfig(configDir), "code-helper"));
  writeFileSync(path.join(dataDir, "agents", "same.md"), agentFile("same"));
  assert.doesNotThrow(() => assertAgentFileFree(loadConfig(configDir), "same"));
});

test("unparseable YAML: the id line is the guess, so the builtin it overrides is not served", () => {
  const { configDir } = makeConfig({
    agents: { reviewer: agentFile("builtin reviewer"), "my-reviewer": agentFile("builtin named like the file") },
    userAgents: { "my-reviewer": "---\nid: reviewer\ndescription: [unclosed\n---\nbody\n" },
  });
  const config = loadConfig(configDir);
  assert.equal(config.skippedAgents[0].id, "reviewer", "the declared id, read from the raw text");
  assert.equal(config.agents.has("reviewer"), false, "no fallback to the builtin reviewer");
  assert.equal(config.agents.get("my-reviewer").source, "builtin", "the builtin named like the file is untouched");
  assert.equal(guessAgentId("---\nid: 'abc'  # x\nmodel: [\n---\n"), "abc");
  assert.equal(guessAgentId("---\n  id: nested\n---\n"), null, "only a top-level id line");
  assert.equal(guessAgentId("no frontmatter"), null);
});

test("create refuses the id of a user file that does not load, unless overwrite is set", () => {
  const { configDir, dataDir } = makeConfig({
    agents: { helper: agentFile("builtin helper") },
    userAgents: { "hand-edited": "---\nid: helper\nmodel: 3\n---\nbody\n" },
  });
  const config = loadConfig(configDir);
  const broken = path.join(dataDir, "agents", "hand-edited.md");
  assert.throws(
    () => assertAgentIdFree(config, "helper", false, "overwrite: true", "update_agent"),
    (err) =>
      err.message.includes(broken) && /does not load .*model/.test(err.message) && /overwrite: true/.test(err.message),
  );
  assert.doesNotThrow(() => assertAgentIdFree(config, "helper", true, "overwrite: true", "update_agent"));
  assert.deepEqual(
    skippedUserAgentFiles(config, "helper").map((s) => s.sourcePath),
    [broken],
  );
  assert.deepEqual(deleteSkippedUserAgentFiles(config, "helper"), [broken], "deleted by path, not by id");
  assert.equal(existsSync(broken), false);
  assert.equal(loadConfig(configDir).agents.get("helper").source, "builtin", "the builtin is active again");
});

test("a broken builtin does not affect skippedUserAgentFiles, and deleteAgentFileAt stays in its directory", () => {
  const { configDir, dataDir } = makeConfig({ agents: { bad: "---\nmodel: 3\n---\nbody\n" } });
  const config = loadConfig(configDir);
  assert.deepEqual(skippedUserAgentFiles(config, "bad"), [], "builtin files are never deleted by tools");
  assert.throws(
    () => deleteAgentFileAt(path.join(dataDir, "agents"), path.join(configDir, "agents", "bad.md")),
    /not an agent file/,
  );
  assert.equal(loadAgentDir(path.join(configDir, "agents"), "builtin").agents.size, 0, "lenient read, no throw");
});

test("loadAgents (strict) still throws on the first file that does not load", () => {
  const { configDir } = makeConfig({ agents: { bad: "---\npermission_mode: nope\n---\nbody\n" } });
  assert.throws(() => loadAgents(path.join(configDir, "agents"), "builtin"), /invalid agent file .*bad\.md/);
});

test("the builtin agents shipped in config/agents load, are general-purpose and fit for a public repo", () => {
  const builtinDir = fileURLToPath(new URL("../../../config/agents", import.meta.url));
  const agents = loadAgents(builtinDir, "builtin");
  for (const agent of agents.values()) {
    assert.equal(agent.project, undefined, `${agent.id}: builtins are not bound to a project`);
    assert.equal(agent.claudeAgent, undefined, `${agent.id}: builtins are own agents`);
    assert.ok(agent.model, `${agent.id}: builtins set a model (the CLI default can cost far more)`);
    assert.ok(agent.systemPrompt.length > 0, `${agent.id}: own agents need a prompt`);
    assert.doesNotThrow(() => assertAgentSpecClean(agentToSpec(agent)), agent.id);
  }

  const loop = agents.get("pr-check-loop");
  assert.ok(loop, "pr-check-loop ships as a builtin");
  for (const tool of ["Bash(gh pr checks:*)", "Bash(gh run view:*)", "Bash(gh run rerun:*)", "Bash(git push:*)"]) {
    assert.ok(loop.allowedTools.includes(tool), `pr-check-loop allow-lists ${tool}`);
  }
  assert.match(loop.systemPrompt, /at most 5 iterations/);
  assert.match(loop.systemPrompt, /--interval 30/);
});

test("assertAgentKind: own vs link combinations", () => {
  const { root } = makeConfig();
  const projectPath = path.join(root, "target");
  mkdirSync(path.join(projectPath, ".claude", "agents"), { recursive: true });
  writeFileSync(path.join(projectPath, ".claude", "agents", "builder.md"), "---\nname: builder\n---\nBuild.\n");
  const resolve = (id) => (id === "target" ? projectPath : null);

  assert.doesNotThrow(() => assertAgentKind("own", { system_prompt: "You are X." }, resolve));
  assert.throws(() => assertAgentKind("own", { system_prompt: "  " }, resolve), /needs a system_prompt/);
  assert.throws(
    () => assertAgentKind("own", { system_prompt: "x", claude_agent: "builder" }, resolve),
    /cannot have claude_agent/,
  );

  assert.doesNotThrow(() => assertAgentKind("link", { claude_agent: "builder", project: "target" }, resolve));
  assert.throws(() => assertAgentKind("link", { project: "target" }, resolve), /needs claude_agent/);
  assert.throws(() => assertAgentKind("link", { claude_agent: "builder" }, resolve), /needs the folder/);
  assert.throws(
    () => assertAgentKind("link", { claude_agent: "builder", project: "nowhere" }, resolve),
    /unknown project "nowhere"/,
  );
  assert.throws(
    () => assertAgentKind("link", { claude_agent: "ghost", project: "target" }, resolve),
    /defines no agent "ghost".*available: builder/,
  );
});

test("parseAgentSpec refuses with one <field>: <message> line per problem, never the issue JSON (#509)", () => {
  assert.equal(parseAgentSpec({ id: "ok", system_prompt: "x" }).id, "ok");
  const refusal = (fields, label) => {
    try {
      parseAgentSpec(fields, label);
    } catch (err) {
      return err.message;
    }
    assert.fail("expected a refusal");
  };
  assert.equal(refusal({ id: "Upper" }), "id: agent id must be lowercase letters, digits, - or _");
  const both = refusal({ id: "x", max_budget_usd: 0, timeout_minutes: 0 });
  assert.match(both, /^timeout_minutes: must be a number > 0 .*; max_budget_usd: Too small: expected number to be >0$/);
  assert.doesNotMatch(both, /"code"|\n/);
  // A label renames the field, and a path below it keeps its index.
  const labelled = refusal({ id: "x", max_budget_usd: 0, allowed_tools: [""] }, (f) => `--${f}`);
  assert.match(labelled, /--max_budget_usd: Too small/);
  assert.match(labelled, /--allowed_tools\.0: /);
});
