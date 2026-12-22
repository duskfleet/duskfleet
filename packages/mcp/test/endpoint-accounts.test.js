/**
 * Endpoint accounts (issue #667): `base_url` on a Claude account sends its runs to a local model
 * server (Ollama). The load checks, the refusals (no model, inherit_mcp, dollar fields), the child
 * environment of an endpoint run and of the plain run after it (no leak either way), the recorded
 * billing (`local`, no cost, nothing counted by a budget), the failure code when the server is down,
 * and the doctor entry against a local HTTP stub. Fake CLIs only, no real Ollama.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "./helpers.js";
import {
  accountRefusal,
  agentBudget,
  baseUrlProblem,
  builtinHarnesses,
  ClaudeCodeExecutor,
  ConfigFileError,
  createAgentFromFields,
  failureFix,
  HarnessRegistry,
  loadConfig,
  openDatabase,
  probeEndpoint,
  RunManager,
  RunRepository,
  ScheduleRepository,
  Scheduler,
  withEndpointFailure,
} from "@duskfleet/core";
import { accountsReport, probeEndpointAccounts, renderDoctor } from "../dist/render/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeClaude = path.join(here, "fake-claude.js");

/** A stand-in for `ollama serve`: its version and its models, nothing else. */
async function startStub(models = ["qwen3.5:latest"], status = 200) {
  const server = createServer((req, res) => {
    // Another status: a gateway that has none of Ollama's own endpoints.
    if (status !== 200) {
      res.statusCode = status;
      return res.end("{}");
    }
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/version") return res.end(JSON.stringify({ version: "0.40.15" }));
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: models.map((name) => ({ name })) }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

/** A URL nothing listens on. */
async function deadUrl() {
  const stub = await startStub();
  await stub.close();
  return stub.url;
}

const AGENTS = {
  local: "permission_mode: dontAsk\naccount: ollama-local\nmodel: qwen3.5",
  "local-missing-model": "permission_mode: dontAsk\naccount: ollama-local\nmodel: llama9",
  "local-down": "permission_mode: dontAsk\naccount: ollama-down\nmodel: qwen3.5",
  "local-no-model": "permission_mode: dontAsk\naccount: ollama-local",
  "local-mcp": "permission_mode: dontAsk\naccount: ollama-local\nmodel: qwen3.5\ninherit_mcp: true",
  "local-budget": "permission_mode: dontAsk\naccount: ollama-local\nmodel: qwen3.5\nmax_budget_usd: 1",
  plain: "permission_mode: dontAsk",
};

function writeConfig(root, extra) {
  const configDir = path.join(root, "config");
  mkdirSync(path.join(configDir, "agents"), { recursive: true });
  writeFileSync(path.join(configDir, "duskfleet.yaml"), writeConfigText(root, extra));
  return configDir;
}

/** duskfleet.yaml with the fake claude; `extra` lines follow `claude:` (indented ones belong to it). */
function writeConfigText(root, extra) {
  return [
    "data_dir: ../data",
    `allowed_project_roots: ["${root}"]`,
    "claude:",
    `  binary: "${fakeClaude}"`,
    "  default_max_budget_usd: 2",
    ...extra,
    "",
  ].join("\n");
}

async function setup() {
  const stub = await startStub();
  const down = await deadUrl();
  const root = mkdtempSync(path.join(tmpdir(), "duskfleet-endpoint-"));
  const configDir = writeConfig(root, [
    "accounts:",
    `  ollama-local: { harness: claude, base_url: "${stub.url}/" }`,
    `  ollama-down: { harness: claude, base_url: "${down}" }`,
  ]);
  for (const [id, frontmatter] of Object.entries(AGENTS))
    writeFileSync(path.join(configDir, "agents", `${id}.md`), `---\n${frontmatter}\n---\nBe brief.\n`);
  const project = path.join(root, "project");
  mkdirSync(project);
  // Its runs inherit the user's MCP servers: no endpoint agent can run there.
  const connected = path.join(root, "connected");
  mkdirSync(connected);
  writeFileSync(
    path.join(configDir, "projects.yaml"),
    `projects:\n  demo:\n    path: ${JSON.stringify(realpathSync(project))}\n  connected:\n    path: ${JSON.stringify(realpathSync(connected))}\n    inherit_mcp: true\n`,
  );
  const config = loadConfig(configDir);
  const db = openDatabase(config.dataDir);
  const registry = new HarnessRegistry([
    new ClaudeCodeExecutor({ binary: fakeClaude, strictMcpConfig: true, allowBypassPermissions: false }),
  ]);
  const runs = new RunManager(config, new RunRepository(db), registry);
  const repo = new ScheduleRepository(db);
  const scheduler = new Scheduler(repo, runs, { tickMs: 1000, holder: "A" });
  /** One scheduled tick of `id`, waiting for the run it started; the schedule row after it. */
  const fire = async (id) => {
    repo.update(id, { nextRunAt: new Date(Date.now() - 1000).toISOString() });
    await scheduler.tick();
    await scheduler.settled();
    const s = repo.get(id);
    if (s.lastOutcome === "started") await runs.waitForRun(s.lastRunId, 15_000);
    return s;
  };
  // Yearly, so only `fire` makes a schedule due: with a minutely cron, a minute passing during a test
  // made the other schedule due in the same tick, and the project busy ("deferred").
  const schedule = (agentId, extra = {}) =>
    scheduler.create({ name: agentId, agentId, projectId: "demo", prompt: "ok", cron: "0 0 1 1 *", ...extra });
  const saved = { ...process.env };
  // What the service's environment may hold: a key, a login directory, a base URL of its own, a
  // proxy's headers and another provider.
  const inherited = {
    ANTHROPIC_API_KEY: "test-key-not-a-secret",
    CLAUDE_CONFIG_DIR: path.join(root, "inherited"),
    ANTHROPIC_BASE_URL: "http://inherited.invalid",
    ANTHROPIC_CUSTOM_HEADERS: "Authorization: test-header-not-a-secret",
    CLAUDE_CODE_USE_FOUNDRY: "1",
  };
  Object.assign(process.env, inherited);
  const cleanup = async () => {
    for (const key of Object.keys(inherited)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    scheduler.stop();
    runs.shutdown();
    db.close();
    rmSync(root, { recursive: true, force: true });
    await stub.close();
  };
  const run = async (agentId, prompt = "env-endpoint") =>
    runs.waitForRun((await runs.startRun({ agentId, projectPath: realpathSync(project), prompt })).id, 15_000);
  return {
    root,
    stub,
    down,
    config,
    configDir,
    db,
    runs,
    registry,
    repo,
    scheduler,
    schedule,
    fire,
    run,
    project: realpathSync(project),
    cleanup,
  };
}

test("base_url loads as an endpoint account, trailing slash dropped; a bad one is refused at load", async () => {
  const t = await setup();
  try {
    assert.deepEqual(t.config.accounts.get("ollama-local"), {
      id: "ollama-local",
      harness: "claude",
      baseUrl: t.stub.url,
    });
  } finally {
    await t.cleanup();
  }
  for (const [line, pattern] of [
    ["  x: { harness: claude, base_url: localhost }", /accounts\.x\.base_url: .*not a URL|must be http/],
    ["  x: { harness: claude, base_url: ftp://host }", /must be http or https/],
    ["  x: { harness: claude, base_url: http://me:pw@host }", /must not carry credentials/],
    [
      "  x: { harness: claude, base_url: http://host, env: [ANTHROPIC_API_KEY] }",
      /cannot be combined with home or env/,
    ],
  ]) {
    const root = mkdtempSync(path.join(tmpdir(), "duskfleet-endpoint-"));
    try {
      assert.throws(
        () => loadConfig(writeConfig(root, ["accounts:", line])),
        (err) => err instanceof ConfigFileError && pattern.test(err.message),
        line,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.equal(baseUrlProblem("http://localhost:11434"), null);
  assert.equal(baseUrlProblem("https://gpu-box.lan:11434"), null);
});

test("an endpoint run talks to the server with a placeholder token, no vendor credential, no dollar cap", async () => {
  const t = await setup();
  try {
    const local = await t.run("local");
    assert.equal(local.status, "completed");
    assert.equal(
      local.resultText,
      `ANTHROPIC_BASE_URL ${t.stub.url}; ANTHROPIC_AUTH_TOKEN duskfleet-local; ANTHROPIC_API_KEY unset; CLAUDE_CONFIG_DIR unset; ANTHROPIC_CUSTOM_HEADERS unset; CLAUDE_CODE_USE_FOUNDRY unset; max-budget-usd none`,
    );
    assert.equal(local.account, "ollama-local");

    // The plain run after it: none of the endpoint's variables, and the inherited base URL dropped.
    const plain = await t.run("plain");
    assert.equal(
      plain.resultText,
      `ANTHROPIC_BASE_URL unset; ANTHROPIC_AUTH_TOKEN unset; ANTHROPIC_API_KEY set; CLAUDE_CONFIG_DIR ${path.join(t.root, "inherited")}; ANTHROPIC_CUSTOM_HEADERS set; CLAUDE_CODE_USE_FOUNDRY set; max-budget-usd 1.5`,
    );
    assert.equal(plain.billingType, "api");
  } finally {
    await t.cleanup();
  }
});

test("a base URL named in env_passthrough reaches a run without an account, a header an endpoint run", async () => {
  const t = await setup();
  try {
    const yaml = path.join(t.configDir, "duskfleet.yaml");
    writeFileSync(
      yaml,
      writeConfigText(t.root, [
        '  env_passthrough: ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS"]',
        "accounts:",
        `  ollama-local: { harness: claude, base_url: "${t.stub.url}" }`,
        `  ollama-down: { harness: claude, base_url: "${t.down}" }`,
      ]),
    );
    const plain = await t.run("plain");
    assert.match(plain.resultText, /^ANTHROPIC_BASE_URL http:\/\/inherited\.invalid;/);
    // On the endpoint account the URL stays the account's; only the named header variable is kept.
    const local = await t.run("local");
    assert.ok(local.resultText.startsWith(`ANTHROPIC_BASE_URL ${t.stub.url};`), local.resultText);
    assert.match(local.resultText, /ANTHROPIC_CUSTOM_HEADERS set; CLAUDE_CODE_USE_FOUNDRY unset;/);
  } finally {
    await t.cleanup();
  }
});

test("local runs take no part in the usage-limit skip, in either direction", async () => {
  const t = await setup();
  try {
    const local = t.schedule("local");
    const plain = t.schedule("plain");

    // A limit message from the local server is a busy moment, never the account's quota.
    const busy = await t.run("local", "quota");
    assert.equal(busy.status, "failed");
    assert.equal(busy.errorCode, "transient_upstream");
    assert.equal(busy.errorDetail, null);
    assert.equal(t.runs.quotaResetAt(new Date(), "claude", null), null);
    assert.equal((await t.fire(plain.id)).lastOutcome, "started", "hosted schedules are not held back");

    // A hosted run on its usage limit: the local schedule still fires, and its completed run does not lift the skip.
    const limited = await t.run("plain", "quota");
    assert.equal(limited.errorCode, "provider_quota");
    const reset = limited.errorDetail.retryNotBefore;
    assert.equal(t.runs.quotaResetAt(new Date(), "claude", null), reset);
    const fired = await t.fire(local.id);
    assert.equal(fired.lastOutcome, "started");
    assert.equal(t.runs.getRun(fired.lastRunId).status, "completed");
    assert.equal(t.runs.quotaResetAt(new Date(), "claude", null), reset);
    assert.equal((await t.fire(plain.id)).lastOutcome, "skipped_quota");

    // Not a signal for its own account name either: that name may become a hosted account later.
    const { owner } = t.db.prepare("SELECT owner FROM runs WHERE id = ?").get(fired.lastRunId);
    const host = owner.slice(owner.indexOf("@") + 1, owner.lastIndexOf(":"));
    const signal = (account) => new RunRepository(t.db).lastQuotaSignalOnHost(host, "claude", account);
    assert.equal(signal(null).id, limited.id);
    assert.equal(signal("ollama-local"), null);
  } finally {
    await t.cleanup();
  }
});

test("a local schedule with a hosted gate agent waits for the gate's usage limit", async () => {
  const t = await setup();
  try {
    const gate = (agentId) => ({ agent: { agentId, prompt: "gate-work" } });
    const s = t.schedule("local", { gate: gate("plain") });
    const reset = (await t.run("plain", "quota")).errorDetail.retryNotBefore;
    const count = () => t.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n;
    const before = count();

    const skipped = await t.fire(s.id);
    assert.equal(skipped.lastOutcome, "skipped_quota");
    assert.equal(skipped.lastError, `usage limit until ${reset}`);
    assert.equal(count(), before, "neither the gate nor the run started");

    // A gate on the local server too: nothing this tick starts uses the limited account.
    t.scheduler.update(s.id, { gate: gate("local") });
    assert.equal((await t.fire(s.id)).lastOutcome, "started");

    // A manual fire is the caller's choice: the hosted gate runs.
    t.scheduler.update(s.id, { gate: gate("plain") });
    const manual = await t.scheduler.fireNow(s.id);
    assert.equal(manual.outcome, "started");
    await t.runs.waitForRun(manual.runId, 15_000);
  } finally {
    await t.cleanup();
  }
});

test("a spent hard-stop budget neither refuses a local run nor pauses its schedule", async () => {
  const t = await setup();
  try {
    const local = t.schedule("local", { gate: { agent: { agentId: "local", prompt: "gate-work" } } });
    const plain = t.schedule("plain");
    assert.equal((await t.run("plain", "ok")).status, "completed");
    t.runs.setBudget({ scope: "global", amountUsd: 0.01 });
    assert.equal(t.runs.budgetStatuses()[0].state, "over");

    assert.equal(t.runs.budgetReason({ agentId: "local", projectId: "demo" }), null);
    assert.equal((await t.run("local", "ok")).status, "completed");
    assert.equal(t.repo.get(plain.id).enabled, true, "a local run pauses nothing");

    // The hosted agent is refused and its schedule paused; the local one keeps firing, gate included.
    assert.equal((await t.fire(plain.id)).lastOutcome, "skipped_budget");
    assert.equal(t.repo.get(plain.id).enabled, false);
    assert.equal(t.repo.get(local.id).enabled, true);
    assert.equal((await t.fire(local.id)).lastOutcome, "started");
  } finally {
    await t.cleanup();
  }
});

test("a schedule's dollar budgets are refused for an endpoint agent on create and update", async () => {
  const t = await setup();
  try {
    const resume = /agent "local": resume_budget_usd is not supported on endpoint account "ollama-local"/;
    const gateBudget = /agent "local": gate\.agent\.budget_usd is not supported on endpoint account "ollama-local"/;
    const gate = { agent: { agentId: "local", prompt: "check", budgetUsd: 0.2 } };
    assert.throws(() => t.schedule("local", { onFailure: "resume_once", resumeBudgetUsd: 1 }), resume);
    assert.throws(() => t.schedule("plain", { gate }), gateBudget);
    assert.equal(t.repo.list().length, 0, "nothing stored");

    const local = t.schedule("local", { onFailure: "resume_once" });
    assert.throws(() => t.scheduler.update(local.id, { resumeBudgetUsd: 1 }), resume);
    const plain = t.schedule("plain", { onFailure: "resume_once", resumeBudgetUsd: 1 });
    assert.throws(() => t.scheduler.update(plain.id, { gate }), gateBudget);
    assert.equal(t.repo.get(local.id).resumeBudgetUsd, null);
    assert.equal(t.repo.get(plain.id).resumeBudgetUsd, 1, "a hosted agent keeps its resume budget");
    assert.equal(t.repo.get(plain.id).gate, null);
  } finally {
    await t.cleanup();
  }
});

test("agentBudget shows no cap and no reserve for an endpoint agent", async () => {
  const t = await setup();
  try {
    const none = { maxBudgetUsd: null, wrapUpReserveUsd: null };
    assert.deepEqual(agentBudget(t.config.agents.get("local"), t.config), none);
    assert.deepEqual(agentBudget(t.config.agents.get("plain"), t.config), { maxBudgetUsd: 2, wrapUpReserveUsd: 0.5 });
  } finally {
    await t.cleanup();
  }
});

test("an endpoint run is billed to nobody: no cost recorded, nothing counted by a budget", async () => {
  const t = await setup();
  try {
    // fake-claude reports total_cost_usd 0.0123, as Claude Code reports a cost for a local model.
    const local = await t.run("local");
    assert.equal(local.costUsd, null, "the reported dollar figure is fiction: never recorded");
    assert.equal(local.costStatus, "unpriced");
    assert.equal(local.billingType, "local");
    assert.equal(local.maxBudgetUsd, null);
    assert.ok(local.inputTokens > 0, "the tokens are kept");
    const row = t.db.prepare("SELECT billing_type, cost_usd, max_budget_usd FROM runs WHERE id = ?").get(local.id);
    assert.deepEqual({ ...row }, { billing_type: "local", cost_usd: null, max_budget_usd: null });

    t.runs.setBudget({ scope: "global", amountUsd: 0.01 });
    const [s] = t.runs.budgetStatuses();
    assert.equal(s.spentUsd, 0);
    assert.equal(s.unpricedRuns, 0, "a local run is not an unknown cost");
    assert.equal(s.countedUsd, 0);
    assert.equal(s.state, "ok");
    // The budget does not stop the next local run either.
    assert.equal((await t.run("local")).status, "completed");
  } finally {
    await t.cleanup();
  }
});

test("refusals on an endpoint account, by name, before anything is recorded", async () => {
  const t = await setup();
  try {
    for (const [agentId, pattern] of [
      ["local-no-model", /model is required on endpoint account "ollama-local"/],
      ["local-mcp", /inherit_mcp is not supported on endpoint account "ollama-local"/],
      ["local-budget", /max_budget_usd is not supported on endpoint account "ollama-local"/],
    ]) {
      await assert.rejects(t.runs.startRun({ agentId, projectPath: t.project, prompt: "x" }), pattern, agentId);
    }
    await assert.rejects(
      t.runs.startRun({ agentId: "local", projectPath: t.project, prompt: "x", maxBudgetUsd: 1 }),
      /max_budget_usd is not supported on endpoint account/,
    );
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);

    // The same rules at create time, nothing written.
    const reload = () => loadConfig(t.configDir);
    for (const [fields, pattern] of [
      [{}, /model is required/],
      [{ model: "qwen3.5", inherit_mcp: true }, /inherit_mcp is not supported/],
      [{ model: "qwen3.5", max_daily_cost_usd: 1 }, /max_daily_cost_usd is not supported/],
    ]) {
      assert.throws(
        () =>
          createAgentFromFields(
            "own",
            { id: "new-local", account: "ollama-local", system_prompt: "Hi.", ...fields },
            t.config,
            reload,
            builtinHarnesses,
          ),
        pattern,
      );
      assert.equal(existsSync(path.join(t.config.userAgentsDir, "new-local.md")), false);
    }
    assert.equal(
      accountRefusal({ account: "ollama-local", model: "qwen3.5" }, t.config.accounts, builtinHarnesses),
      null,
    );
  } finally {
    await t.cleanup();
  }
});

test("a project's inherit_mcp is refused for an endpoint agent at create, in doctor and at run start", async () => {
  const t = await setup();
  try {
    const refused = /inherit_mcp \(set by project connected\) is not supported on endpoint account "ollama-local"/;
    const fields = { id: "bound", account: "ollama-local", model: "qwen3.5", system_prompt: "Hi." };
    const reload = () => loadConfig(t.configDir);
    const create = (project) =>
      createAgentFromFields("own", { ...fields, project }, reload(), reload, builtinHarnesses);
    const file = path.join(t.config.userAgentsDir, "bound.md");
    assert.throws(() => create("connected"), refused);
    assert.equal(existsSync(file), false, "nothing written");
    assert.equal(create("demo").project, "demo", "a project without inherit_mcp is fine");

    // A hand-edited file still loads: doctor lists it, and its run is refused.
    writeFileSync(file, readFileSync(file, "utf8").replace("project: demo", "project: connected"));
    const report = accountsReport(reload(), t.registry.lookup, existsSync);
    assert.match(report.refused.find((r) => r.agentId === "bound").reason, refused);
    await assert.rejects(t.runs.startRun({ agentId: "bound", prompt: "x" }), refused);
    // An unbound agent is refused by the project of the run.
    await assert.rejects(t.runs.startRun({ agentId: "local", projectId: "connected", prompt: "x" }), refused);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 0);
  } finally {
    await t.cleanup();
  }
});

test("a server that answers with an HTTP error is reachable: the run keeps its own failure", async () => {
  const failed = { outcome: "failed", failure: { code: "max_turns_exhausted", family: "limit", detail: null } };
  for (const status of [401, 404, 500]) {
    const gateway = await startStub([], status);
    try {
      const probe = await probeEndpoint(gateway.url);
      assert.deepEqual(probe, { up: false, responded: true, version: null, error: `HTTP ${status}` });
      assert.equal(await withEndpointFailure(failed, { account: "gw", baseUrl: gateway.url }), failed);
    } finally {
      await gateway.close();
    }
  }
  const down = await deadUrl();
  assert.equal((await probeEndpoint(down)).responded, false);
  const unreachable = await withEndpointFailure(failed, { account: "gw", baseUrl: down });
  assert.equal(unreachable.failure.code, "endpoint_unreachable");
});

test("a failed run whose server does not answer is endpoint_unreachable, naming the account and the URL", async () => {
  const t = await setup();
  try {
    const down = await t.run("local-down", "error");
    assert.equal(down.status, "failed");
    assert.equal(down.errorCode, "endpoint_unreachable");
    assert.equal(down.errorFamily, "setup");
    assert.deepEqual(down.errorDetail, { account: "ollama-down", baseUrl: t.down });
    assert.match(failureFix(down.errorCode, down.errorDetail), /account "ollama-down" did not answer at http:\/\/127/);

    // A server that answers: the failure is whatever else it was, never this code.
    const up = await t.run("local", "error");
    assert.equal(up.status, "failed");
    assert.notEqual(up.errorCode, "endpoint_unreachable");
    // A run that did not fail is never probed into a failure.
    assert.equal((await t.run("local-down", "ok")).errorCode, null);
  } finally {
    await t.cleanup();
  }
});

test("doctor reports each endpoint, up or down, and the models its agents name that it lacks", async () => {
  const t = await setup();
  try {
    const probes = await probeEndpointAccounts(t.config);
    assert.equal(probes.get("ollama-local").up, true);
    assert.equal(probes.get("ollama-local").version, "0.40.15");
    assert.ok(probes.get("ollama-local").models.includes("qwen3.5"), "qwen3.5:latest answers to qwen3.5");
    assert.equal(probes.get("ollama-down").up, false);

    const report = accountsReport(t.config, t.registry.lookup, existsSync, {}, probes);
    const local = report.accounts.find((a) => a.id === "ollama-local");
    assert.equal(local.credentials, `local model server ${t.stub.url}`);
    assert.equal(local.endpoint.up, true);
    assert.deepEqual(local.endpoint.missingModels, [{ agentId: "local-missing-model", model: "llama9" }]);
    assert.equal(report.accounts.find((a) => a.id === "ollama-down").endpoint.up, false);

    const lines = renderDoctor(
      {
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
        accounts: report,
      },
      { color: false, width: 200 },
    ).join("\n");
    assert.match(lines, /account ollama-down: the model server at http:\/\/127\.0\.0\.1:\d+ does not answer/);
    assert.match(lines, /agent local-missing-model names model llama9, which the server .* does not have/);
    assert.match(lines, /ollama-local: local model server http:\/\/127\.0\.0\.1:\d+ · up \(0\.40\.15\)/);
    // Advice, never an error: other harnesses and accounts still run.
    assert.doesNotMatch(lines, /errors? [1-9]|· [1-9] errors?/);
  } finally {
    await t.cleanup();
  }
});
