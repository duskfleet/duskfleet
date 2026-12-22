/**
 * Named accounts (issue #481): `accounts:` in duskfleet.yaml, `account:` in agent frontmatter. The
 * config load, the refusals (unknown, another harness, a field the harness cannot honour), the child
 * environment of each kind through the fake CLIs, the recorded `runs.account`, the unchanged agent
 * hash without an account, and the doctor entry. Fake CLIs only.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "./helpers.js";
import {
  accountEnvFor,
  accountEnvRefusal,
  accountRefusal,
  agentDefinitionHash,
  builtinHarnesses,
  CLAUDE_CAPABILITIES,
  ClaudeCodeExecutor,
  CODEX_CAPABILITIES,
  COPILOT_CAPABILITIES,
  CodexExecutor,
  ConfigFileError,
  CopilotExecutor,
  childEnv,
  continueMismatch,
  copilotEnv,
  createAgentFromFields,
  HarnessRegistry,
  loadConfig,
  missingAccountEnv,
  openDatabase,
  RunManager,
  RunRepository,
  summarizeRun,
  withAccountEnv,
} from "@duskfleet/core";
import { accountsReport, renderDoctor, renderRunInfo } from "../dist/render/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeClaude = path.join(here, "fake-claude.js");
const fakeCopilot = path.join(here, "fake-copilot.js");
const fakeCodex = path.join(here, "fake-codex.js");

function writeConfig(root, accountsYaml) {
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  writeFileSync(
    path.join(configDir, "duskfleet.yaml"),
    [
      "data_dir: ../data",
      `allowed_project_roots: ["${root}"]`,
      "claude:",
      `  binary: "${fakeClaude}"`,
      "  default_max_budget_usd: 2",
      '  env_passthrough: ["FAKE_CODEX_*", "FAKE_COPILOT_*"]',
      "copilot:",
      `  binary: "${fakeCopilot}"`,
      "codex:",
      `  binary: "${fakeCodex}"`,
      ...accountsYaml,
      "",
    ].join("\n"),
  );
  return configDir;
}

const AGENTS = {
  "claude-none": "permission_mode: dontAsk",
  "claude-home": "permission_mode: dontAsk\naccount: claude-second",
  "claude-api": "permission_mode: dontAsk\naccount: claude-api",
  "claude-default": "permission_mode: dontAsk\naccount: claude-personal",
  "claude-wrong": "permission_mode: dontAsk\naccount: openai-personal",
  "claude-unknown": "permission_mode: dontAsk\naccount: nobody",
  "codex-home": "harness: codex\npermission_mode: acceptEdits\naccount: openai-personal",
  "copilot-home": "harness: copilot\nallowed_tools: [write]\naccount: copilot-work",
};

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-accounts-"));
  const homes = {
    claude: path.join(root, "claude-second"),
    codex: path.join(root, "codex-home"),
    copilot: path.join(root, "copilot-work"),
  };
  for (const dir of Object.values(homes)) mkdirSync(dir);
  const configDir = writeConfig(root, [
    "accounts:",
    "  claude-personal: { harness: claude }",
    `  claude-second: { harness: claude, home: "${homes.claude}" }`,
    "  claude-api: { harness: claude, env: [ANTHROPIC_API_KEY] }",
    `  openai-personal: { harness: codex, home: "${homes.codex}" }`,
    `  copilot-work: { harness: copilot, home: "${homes.copilot}" }`,
    "  cursor-default: { harness: cursor }",
  ]);
  for (const [id, frontmatter] of Object.entries(AGENTS)) {
    writeFileSync(path.join(configDir, "agents", `${id}.md`), `---\n${frontmatter}\n---\nBe brief.\n`);
  }
  const project = path.join(root, "project");
  mkdirSync(project);
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const registry = new HarnessRegistry([
    new ClaudeCodeExecutor({ binary: fakeClaude, strictMcpConfig: true, allowBypassPermissions: false }),
    new CopilotExecutor({ binary: config.copilot.binary }),
    new CodexExecutor({ binary: config.codex.binary }),
  ]);
  const repo = new RunRepository(db);
  const runs = new RunManager(config, repo, registry);
  const codexRecord = path.join(root, "codex.json");
  const copilotRecord = path.join(root, "copilot.json");
  const saved = { ...process.env };
  process.env.FAKE_CODEX_RECORD = codexRecord;
  process.env.FAKE_COPILOT_RECORD = copilotRecord;
  // What the service's environment may hold: a key that would switch to API billing, a login directory.
  process.env.ANTHROPIC_API_KEY = "test-key-not-a-secret";
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "inherited");
  const cleanup = () => {
    for (const key of ["FAKE_CODEX_RECORD", "FAKE_COPILOT_RECORD", "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    runs.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return {
    root,
    homes,
    config,
    configDir,
    db,
    repo,
    runs,
    registry,
    project: realpathSync(project),
    record: (file) => JSON.parse(readFileSync(file, "utf8")),
    codexRecord,
    copilotRecord,
    cleanup,
  };
}

const run = async (t, agentId, prompt = "env-account") =>
  t.runs.waitForRun((await t.runs.startRun({ agentId, projectPath: t.project, prompt })).id, 15_000);

test("accounts load from duskfleet.yaml: harness, home expanded, env names", () => {
  const t = setup();
  try {
    assert.deepEqual(t.config.accounts.get("claude-personal"), { id: "claude-personal", harness: "claude" });
    assert.equal(t.config.accounts.get("claude-second").home, t.homes.claude);
    assert.deepEqual(t.config.accounts.get("claude-api").env, ["ANTHROPIC_API_KEY"]);
    assert.equal(t.config.agents.get("claude-home").account, "claude-second");
    assert.equal(t.config.agents.get("claude-none").account, undefined);
  } finally {
    t.cleanup();
  }
});

test("a config with no accounts: section has none", () => {
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-accounts-"));
  try {
    assert.equal(loadConfig(writeConfig(root, [])).accounts.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an account of an unknown harness, a secret-looking value or an unknown key is refused at load", () => {
  for (const [lines, pattern] of [
    [["accounts:", "  x: { harness: gemini }"], /accounts\.x\.harness: unknown harness "gemini"/],
    [["accounts:", "  x: { harness: claude, home: sk-ant-abcdefghijklmnopqrst }"], /accounts\.x\.home: looks like/],
    [["accounts:", "  x: { harness: claude, env: [sk-ant-abcdefghijklmnopqrst] }"], /exact variable names/],
    [["accounts:", "  x: { harness: claude, token: abc }"], /unrecognized|unknown key/i],
  ]) {
    const root = mkdtempSync(path.join(tmpdir(), "duskfleet-accounts-"));
    try {
      assert.throws(
        () => loadConfig(writeConfig(root, lines)),
        (err) => err instanceof ConfigFileError && pattern.test(err.message),
        lines.join(" / "),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("accountRefusal: matching, other harness, unknown, and a field the harness cannot honour", () => {
  const t = setup();
  try {
    const accounts = t.config.accounts;
    assert.equal(accountRefusal({ account: "claude-second" }, accounts, builtinHarnesses), null);
    assert.equal(accountRefusal({}, accounts, builtinHarnesses), null);
    assert.match(
      accountRefusal({ account: "openai-personal" }, accounts, builtinHarnesses),
      /belongs to harness codex, this agent runs on harness claude/,
    );
    assert.match(accountRefusal({ account: "nobody" }, accounts, builtinHarnesses), /not in accounts:/);
    // Cursor: the default login only (#481): home and env refused, naming the field.
    assert.equal(accountRefusal({ harness: "cursor", account: "cursor-default" }, accounts, builtinHarnesses), null);
    const cursor = new Map([
      ["c-home", { id: "c-home", harness: "cursor", home: "/x" }],
      ["c-env", { id: "c-env", harness: "cursor", env: ["CURSOR_API_KEY"] }],
    ]);
    assert.match(
      accountRefusal({ harness: "cursor", account: "c-home" }, cursor, builtinHarnesses),
      /accounts\.c-home\.home is not supported by harness cursor/,
    );
    assert.match(
      accountRefusal({ harness: "cursor", account: "c-env" }, cursor, builtinHarnesses),
      /accounts\.c-env\.env is not supported by harness cursor/,
    );
  } finally {
    t.cleanup();
  }
});

test("each account kind gets its own credential source; no account keeps today's environment", async () => {
  const t = setup();
  try {
    const none = await run(t, "claude-none");
    assert.equal(none.status, "completed");
    assert.equal(none.resultText, `CLAUDE_CONFIG_DIR ${path.join(t.root, "inherited")}; ANTHROPIC_API_KEY set`);
    assert.equal(none.account, null);
    assert.equal(none.billingType, "api");

    const home = await run(t, "claude-home");
    assert.equal(home.resultText, `CLAUDE_CONFIG_DIR ${t.homes.claude}; ANTHROPIC_API_KEY unset`);
    assert.equal(home.account, "claude-second");
    assert.equal(home.billingType, "subscription", "the account decides the billing, not the service's env");

    const api = await run(t, "claude-api");
    assert.equal(api.resultText, "CLAUDE_CONFIG_DIR unset; ANTHROPIC_API_KEY set");
    assert.equal(api.account, "claude-api");
    assert.equal(api.billingType, "api");

    const def = await run(t, "claude-default");
    assert.equal(def.resultText, "CLAUDE_CONFIG_DIR unset; ANTHROPIC_API_KEY unset");
    assert.equal(def.account, "claude-personal");

    assert.equal(t.db.prepare("SELECT account FROM runs WHERE id = ?").get(home.id).account, "claude-second");
    assert.equal(t.db.prepare("SELECT account FROM runs WHERE id = ?").get(none.id).account, null);
    assert.equal(summarizeRun(home).account, "claude-second");
    assert.equal(summarizeRun(none).account, null);
  } finally {
    t.cleanup();
  }
});

test("codex and copilot accounts point the run at their login directory", async () => {
  const t = setup();
  try {
    const codex = await run(t, "codex-home", "fixture:edit");
    assert.equal(codex.account, "openai-personal");
    assert.equal(t.record(t.codexRecord).codexHome, t.homes.codex);
    const copilot = await run(t, "copilot-home", "fixture:edit");
    assert.equal(copilot.account, "copilot-work");
    assert.equal(t.record(t.copilotRecord).copilotHome, t.homes.copilot);
  } finally {
    t.cleanup();
  }
});

/**
 * The child environment of a run on `account` when the service's environment holds every credential
 * of the harness family, passed through globally (the reviewer's case: a token beats the login).
 */
function accountChildEnv(caps, account, family, build = childEnv) {
  const source = { PATH: "/bin", HOME: "/home/me" };
  for (const name of family) source[name] = "test-value-not-a-secret";
  const env = build([...family, ...(account.env ?? [])], source, "linux");
  return withAccountEnv(env, accountEnvFor(account, caps), "linux");
}

const FAMILIES = [
  [
    "claude",
    CLAUDE_CAPABILITIES,
    [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ],
    childEnv,
  ],
  ["copilot", COPILOT_CAPABILITIES, ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"], copilotEnv],
  ["codex", CODEX_CAPABILITIES, ["OPENAI_API_KEY", "CODEX_API_KEY"], childEnv],
];

for (const [harness, caps, family, build] of FAMILIES) {
  test(`${harness}: an account run drops every credential and provider variable it does not name`, () => {
    const home = accountChildEnv(caps, { id: "a", harness, home: "/tmp/login" }, family, build);
    for (const name of family) assert.equal(home[name], undefined, `${name} must not beat the account's login`);
    assert.equal(home[caps.accountHomeEnv], "/tmp/login");

    const [named, ...others] = family;
    const keyed = accountChildEnv(caps, { id: "a", harness, env: [named] }, family, build);
    assert.equal(keyed[named], "test-value-not-a-secret", "a variable the account names reaches the run");
    for (const name of others) assert.equal(keyed[name], undefined, name);

    // Without an account nothing is dropped: today's environment.
    const none = withAccountEnv(build(family, Object.fromEntries(family.map((n) => [n, "v"])), "linux"), undefined);
    for (const name of family) assert.equal(none[name], "v", name);
  });
}

test("an account of another harness or an unknown one is refused at run start, nothing recorded", async () => {
  const t = setup();
  try {
    await assert.rejects(
      t.runs.startRun({ agentId: "claude-wrong", projectPath: t.project, prompt: "x" }),
      /agent "claude-wrong": account "openai-personal" belongs to harness codex/,
    );
    await assert.rejects(
      t.runs.startRun({ agentId: "claude-unknown", projectPath: t.project, prompt: "x" }),
      /agent "claude-unknown": account "nobody" is not in accounts:/,
    );
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);
  } finally {
    t.cleanup();
  }
});

test("an account whose env credential is not set is refused at run start, the variable named, nothing recorded (#646)", async () => {
  const t = setup();
  try {
    for (const value of [undefined, ""]) {
      if (value === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = value;
      await assert.rejects(
        t.runs.startRun({ agentId: "claude-api", projectPath: t.project, prompt: "env-account" }),
        /agent "claude-api": account "claude-api": ANTHROPIC_API_KEY is not set .*the run was refused, not started on the CLI's default login/,
      );
    }
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);
    // Accounts without env and agents without an account are unaffected.
    assert.equal((await run(t, "claude-default")).status, "completed");
    assert.equal((await run(t, "claude-none")).status, "completed");
  } finally {
    t.cleanup();
  }
});

test("missingAccountEnv / accountEnvRefusal: every name must be set, case folded on Windows only", () => {
  const account = { id: "a", harness: "codex", env: ["CODEX_API_KEY", "OPENAI_API_KEY"] };
  assert.deepEqual(missingAccountEnv(account, { CODEX_API_KEY: "v", OPENAI_API_KEY: "v" }, "linux"), []);
  assert.deepEqual(missingAccountEnv(account, { CODEX_API_KEY: "v" }, "linux"), ["OPENAI_API_KEY"]);
  assert.deepEqual(missingAccountEnv(account, { codex_api_key: "v", openai_api_key: "v" }, "linux"), [
    "CODEX_API_KEY",
    "OPENAI_API_KEY",
  ]);
  assert.deepEqual(missingAccountEnv(account, { codex_api_key: "v", openai_api_key: "v" }, "win32"), []);
  assert.deepEqual(missingAccountEnv({ id: "b", harness: "claude" }, {}, "linux"), []);
  assert.equal(accountEnvRefusal(account, { CODEX_API_KEY: "v", OPENAI_API_KEY: "v" }, "linux"), null);
  assert.match(accountEnvRefusal(account, {}, "linux"), /CODEX_API_KEY, OPENAI_API_KEY are not set/);
});

test("create refuses an unknown account or one of another harness, with the field named", () => {
  const t = setup();
  try {
    const reload = () => loadConfig(t.configDir);
    for (const [account, pattern] of [
      ["nobody", /account "nobody" is not in accounts:/],
      ["openai-personal", /belongs to harness codex/],
    ]) {
      assert.throws(
        () =>
          createAgentFromFields(
            "own",
            { id: "new-one", account, system_prompt: "Hi." },
            t.config,
            reload,
            builtinHarnesses,
          ),
        pattern,
      );
      assert.equal(existsSync(path.join(t.config.userAgentsDir, "new-one.md")), false);
    }
    const fresh = createAgentFromFields(
      "own",
      { id: "new-one", account: "claude-api", system_prompt: "Hi." },
      t.config,
      reload,
      builtinHarnesses,
    );
    assert.equal(fresh.account, "claude-api");
  } finally {
    t.cleanup();
  }
});

test("an agent without account keeps its hash; the account is part of it when set", () => {
  const t = setup();
  try {
    const agent = t.config.agents.get("claude-none");
    const before = agentDefinitionHash(agent, t.project);
    assert.equal(agentDefinitionHash({ ...agent, account: undefined }, t.project), before);
    assert.notEqual(agentDefinitionHash({ ...agent, account: "claude-api" }, t.project), before);
  } finally {
    t.cleanup();
  }
});

test("a continuation under another account starts a fresh session", () => {
  const from = { agentId: "a", projectPath: "/p", agentHash: "h", account: "claude-api" };
  assert.equal(continueMismatch(from, "a", "/p", "h", "claude-api"), null);
  assert.match(continueMismatch(from, "a", "/p", "h", null), /account claude-api, now the default login/);
  assert.equal(continueMismatch({ ...from, account: null }, "a", "/p", "h"), null);
});

test("doctor lists every account, its harness, its credentials location and its agents, never a value", () => {
  const t = setup();
  try {
    const report = accountsReport(t.config, t.registry.lookup, existsSync, {
      ANTHROPIC_API_KEY: "test-key-not-a-secret",
    });
    const second = report.accounts.find((a) => a.id === "claude-second");
    assert.equal(second.harness, "claude");
    assert.equal(second.homeExists, true);
    assert.match(second.credentials, /CLAUDE_CONFIG_DIR/);
    assert.deepEqual(second.agents, ["claude-home"]);
    assert.deepEqual(report.accounts.find((a) => a.id === "claude-api").env, [
      { name: "ANTHROPIC_API_KEY", set: true },
    ]);
    assert.equal(report.accounts.find((a) => a.id === "claude-personal").credentials, "default login");
    assert.deepEqual(report.refused.map((r) => r.agentId).sort(), ["claude-unknown", "claude-wrong"]);

    const base = {
      node: "v24",
      claudeBinary: "claude",
      claudeVersion: "2",
      path: "/bin",
      pathDefaulted: false,
      error: null,
      configDir: "/c",
      configSource: "repo",
      configLookup: { env: null, repo: "/c", user: "/u" },
      dataDir: "/d",
      dataSource: "config",
      agents: ["a"],
      scheduler: {
        enabled: true,
        ticking: true,
        holder: null,
        service: { supported: false },
        keepAwake: null,
        advice: null,
        duplicateSchedules: [],
      },
      unpricedRuns: [],
      orphans: { recovered: [], advice: null },
    };
    const lines = renderDoctor({ ...base, accounts: report }, { color: false, width: 120 }).join("\n");
    assert.match(lines, /accounts {8}claude-personal \(claude, 1 agent\)/);
    assert.match(lines, /agent claude-wrong: account "openai-personal" belongs to harness codex/);
    assert.doesNotMatch(lines, /test-key-not-a-secret/);
    // No accounts and no agent naming one: no line at all.
    const empty = renderDoctor({ ...base, accounts: { accounts: [], refused: [] } }, { color: false, width: 120 });
    assert.ok(!empty.some((l) => l.includes("accounts")));
  } finally {
    t.cleanup();
  }
});

test("run-info shows an account line only for a named account", async () => {
  const t = setup();
  try {
    const opts = { color: false, width: 100, now: new Date("2026-12-15T12:00:00Z") };
    const lines = (r) => renderRunInfo({ run: r, label: "x", costLabel: "Cost", diff: null, subagents: [] }, opts);
    assert.ok(lines(await run(t, "claude-api")).includes("  account       claude-api"));
    assert.ok(!lines(await run(t, "claude-none")).some((l) => l.startsWith("  account")));
  } finally {
    t.cleanup();
  }
});
