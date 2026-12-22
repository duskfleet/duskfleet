# Development

## Getting started as a contributor

[CONTRIBUTING.md](../CONTRIBUTING.md) is the entry point: setup from a fresh clone to a green
`npm run check`, the rules a pull request must keep, branch naming, the issue and pull request
templates, and the `good first issue` label to start from. This page is the reference behind it.

## Repository layout

npm workspaces, three deliverables sharing one `config/` and one SQLite database:

```
duskfleet/
├── config/              declarative config: duskfleet.yaml, agents/*.md, projects.yaml (Git)
├── data/                runtime: duskfleet.db, logs/<run_id>.jsonl, agents/*.md (git-ignored)
├── packages/
│   ├── core/            @duskfleet/core — domain: config, storage, execution, orchestration, scheduler, evals
│   ├── mcp/             @duskfleet/mcp  — MCP server (stdio) + CLI + tests
│   └── duskfleet/       duskfleet       — the published npm package: mcp + core bundled (no source)
└── apps/
    └── web/             @duskfleet/web  — Next.js dashboard (never writes runs), published too
```

A local `playground/` directory is ignored by version control: put a throwaway project there
(or anywhere else) to use as a run target while trying things out, and register it in the
private `data/projects.yaml`.

`core` has no knowledge of MCP or React. `mcp` and `web` both depend on `core` and nothing else
from each other. The dashboard reads the database the MCP server writes (SQLite WAL allows this).

Three runtime dependencies (`@modelcontextprotocol/sdk`, `zod`, `yaml`), no native addons
(`node:sqlite`), no component library.

## Code map

```
packages/core/src/config         YAML/Markdown loaders, agent files, repo-root discovery
packages/core/src/storage        node:sqlite, migrations, RunRepository, schedules, lease
packages/core/src/execution      Executor interface, ClaudeCodeExecutor, stream-json parser
packages/core/src/orchestration  RunManager, state machine, project validation
packages/core/src/scheduler      cron parser, scheduler engine, lease
packages/core/src/observability  Run model
packages/core/src/evals          types + repository (foundation only)
packages/core/src/index.ts       public API of @duskfleet/core
packages/mcp/src/mcp             MCP server + tools (one file per tool group)
packages/mcp/src/cli.ts          CLI bin: Node version check, then cli-main.ts (the local CLI)
packages/mcp/src/index.ts        MCP server bin: Node version check, then server-main.ts
packages/mcp/src/node-version.ts the Node 24 gate; no imports, loads on old runtimes
packages/core/test               unit tests of core modules (nothing spawned)
packages/mcp/test                fake Claude binary + end-to-end tests
apps/web/app                     Next.js routes: /, /agents, /runs/[id], /schedules, /mcp
apps/web/lib/data.ts             server-only read access to config + SQLite
```

## Build and test

```bash
npm run build          # core + mcp (tsc). The CLI, the MCP server and the dashboard import from dist/
npm run typecheck      # core + mcp; dashboard: npm run typecheck -w @duskfleet/web
npm test               # packages/core/test, packages/mcp/test, then apps/web/test; node --test, ~25 s, no network, no cost
npm test -w @duskfleet/core   # core unit tests alone, under a second
npm test -w @duskfleet/web    # dashboard helpers and component render tests (after npm run build), a few seconds
npm run check          # everything CI runs, in the same order (hygiene, lint, build, pack, typecheck, tests)
npm run up             # after a pull: install, build, install-service (restarts the service on the new build), then the dashboard
```

## Published packages

Two packages go to npm, always at the same version (one bump touches both `package.json` files):

- `duskfleet` (`packages/duskfleet`): the `duskfleet` and `duskfleet-mcp` bins, for
  `npx duskfleet`. It has no source of its own: `npm run build` ends with
  `scripts/assemble-package.mjs`, which copies the built `packages/mcp/dist` to
  `packages/duskfleet/dist` and `packages/core/dist` to `dist/core` (`.js` and `tools.json` only),
  and rewrites the `@duskfleet/core` imports into relative paths. `@duskfleet/core` and
  `@duskfleet/mcp` stay private and are never published; the runtime dependencies of `duskfleet`
  must equal those of core + mcp (the script fails otherwise). A thin package rather than renaming
  `packages/mcp`: the workspace keeps importing `@duskfleet/core` and the tests keep running on
  `packages/mcp/dist`, and only the copy is rewritten. The script also writes the npm copy of
  `README.md`: relative image paths become `raw.githubusercontent.com` URLs (so the banner renders
  on npmjs.com), relative links become GitHub URLs, and the duskfleet.com links carry
  `utm_source=npm` instead of the GitHub parameters. Both manifests carry `homepage`,
  `repository` (with `directory`) and `bugs`.
- `@duskfleet/web` (`apps/web`): the built dashboard (`.next/`, `public/`, `next.config.mjs`, and
  `tools.json`, the MCP catalogue copied from `packages/mcp/dist` by `scripts/copy-tools.mjs` at
  the end of its build, so run `npm run build` first) and
  `bin/start.mjs` (bin `duskfleet-web`), which runs `next start` on 127.0.0.1 (`PORT`, default
  4777) and passes the working directory and the environment through, so `DUSKFLEET_CONFIG`
  points it at a config. Core is bundled into the server build by Next (it is not a
  `serverExternalPackages` entry), so `@duskfleet/core` is only a dev dependency.

`npm run check:pack` (`scripts/check-pack.mjs`) runs `npm pack --dry-run` on both and fails on a
file outside the allow-list, test files, source maps, `data/`, `.env*`, `@duskfleet/core` in a
published dependency field, or two different versions; it prints both tarball sizes. To try the
real thing: `npm pack -w duskfleet`, then `npx ./duskfleet-0.1.0.tgz --help` from another directory.

### Publishing

Nothing is published from a laptop. `.github/workflows/release.yml` is the one the maintainer
runs, from the Actions tab (`workflow_dispatch` on `main`, input: the version). Its `tag` job
checks that `main` already carries that version (both packages and a dated
`## [<version>] - YYYY-MM-DD` section in `CHANGELOG.md`), creates the annotated tag `v<version>`
and the GitHub release with that section as its notes, then calls the `publish` job below for
the tag. GitHub never starts a workflow from a tag that a workflow's own token pushed, which is
why the release workflow calls publish.yml (`workflow_call`) instead of relying on the tag event.
Re-running it is safe: an existing tag or release is kept, a published version is skipped.

`.github/workflows/publish.yml` has two jobs:

- `publish`, called by release.yml with the tag, or on a tag `v*` pushed by hand: it first checks
  that the tag matches the `version` of **both**
  packages (`v0.1.0` and `"0.1.0"`) and fails before anything else otherwise, then runs `npm ci`,
  `npm run check`, `npm run build:web` and `npm run check:pack -- --require-web-build`, and
  publishes `duskfleet`, then `@duskfleet/web`, with `npm publish --provenance --access public`
  from their package directories. The job authenticates with **npm trusted publishing (OIDC)**,
  the path 0.2.0 shipped through on 2026-11-05: on npmjs.com each package names this repository
  and `release.yml` (the workflow that starts the run; publish.yml runs as a reusable workflow it
  calls) as its trusted publisher, with the environment left empty and **"Allow npm publish"
  ticked** (without it the publisher may only stage). Two npm settings decide whether that
  publish goes live or waits: the trusted publisher configuration **expires** (npm showed the
  0.1.0-era one as "Expired" four days later; a release that fails with `OIDC token exchange
  error - package not found` means delete it and create it again), and the package's
  **Publishing access must be "Require two-factor authentication or a granular access token with
  bypass 2fa enabled"**: with the "recommended" option (disallow bypass tokens) the registry
  accepts an OIDC publish with `202` but keeps it **staged** until someone approves it with 2FA,
  and a later `npm publish` of the same number fails with "previously staged version". The
  `NPM_TOKEN` secret (a granular token with "Read and write (publish and stage)" on the two
  packages and "Bypass two-factor authentication", 90 days at most) is only the fallback npm
  reaches when the OIDC exchange fails; it can be deleted once it has stayed unused, and npm
  removes direct publishing from such tokens in January 2027 anyway. Before each publish the
  same command runs as `npm publish --dry-run` and the step fails if npm reports an
  auto-corrected manifest, whatever the tag's code says. A version already on the registry is
  skipped, so re-running a release whose second package failed finishes it. Provenance requires
  `id-token: write` and each `package.json` `repository` naming this repository.
- `publish dry-run`, on every pull request: the same steps without publishing, ending in
  `npm publish --dry-run` for both packages, so a broken pack shows up before the tag. Instead of
  the tag guard it checks that the two versions are equal. Between releases the manifest still
  carries the version already on npm and the dry-run refuses it ("cannot publish over the
  previously published versions"); that refusal comes after the pack is built and checked, so
  it is the one failure the job accepts (a notice, not a red check).

Like every workflow here, it pins its actions by commit SHA.

One home per module: a test that only calls core functions (state machine, loader, parser, cron,
tool summaries) lives in `packages/core/test` and imports `@duskfleet/core`; a test that needs the
CLI, the MCP server or a spawned fake Claude lives in `packages/mcp/test`. Both import the built
`dist/`, so run `npm run build` first. `npm run test:coverage` runs both suites in one process set,
so the 80 % gate still counts the core tests.

The tests use `packages/mcp/test/fake-claude.js`, a stand-in for the Claude binary that replays
the real `stream-json` event shapes, so they never launch a real Claude. They cover the
executor, state machine, SQLite storage, validation, scheduler, legacy database adoption and the
MCP server driven over stdio. Add a case to the fake binary when the parser learns a new event.

## Releasing

`CHANGELOG.md` ([Keep a Changelog](https://keepachangelog.com/en/1.1.0/)) is the release notes:
every user-facing pull request adds a line, linking itself, under `## [Unreleased]` (Added,
Changed or Fixed). A release is one pull request, then the Release workflow run by the maintainer. In order,
with `0.2.0` standing for the new version:

1. **Bump the version, in one commit on a branch.** Set `"version": "0.2.0"` in all five
   `package.json` files (`package.json`, `packages/core`, `packages/mcp`, `packages/duskfleet`,
   `apps/web`) and the two exact `"@duskfleet/core": "0.2.0"` pins (in `packages/mcp` and
   `apps/web`), then refresh the lockfile:

   ```bash
   npm install --package-lock-only
   npm run check:pack     # fails if duskfleet and @duskfleet/web differ
   ```

2. **Date the changelog.** Rename `## [Unreleased]` to `## [0.2.0] - YYYY-MM-DD` (the day of the
   tag), add a new empty `## [Unreleased]` above it, and update the two link lines at the bottom
   (`[Unreleased]` compares `v0.2.0...HEAD`, `[0.2.0]` points to the release tag).
3. **Open the pull request** with both commits and the release notes (the CHANGELOG section
   without its heading) in its description; `npm run check` must pass, and the `publish dry-run`
   job proves the packages build and pack.
4. **After the merge, run the Release workflow** (maintainer only): Actions tab, "Release (tag, GitHub
   release, npm publish)", "Run workflow" on `main`, version `0.2.0`. From the terminal:

   ```bash
   gh workflow run release.yml --ref main -f version=0.2.0
   gh run list --workflow release.yml --limit 1
   gh run watch <run id>
   ```

   It refuses to run when `main` does not carry the version or the CHANGELOG section is not
   dated, creates the annotated tag `v0.2.0` and the GitHub release with the CHANGELOG section
   as its notes, and runs the `publish` job ([Publishing](#publishing)). A failure after the
   first package published is fixed by dispatching the workflow again with the same version,
   even once `main` has moved on: when the tag exists, the checks and the notes read from the
   tag, the tag and the release are kept, and a version already on the registry is skipped.
5. **By hand, if the Actions tab is not an option:** an annotated tag
   (`git tag -a v0.2.0 -m "Duskfleet 0.2.0"`, then `git push origin v0.2.0`, which runs the
   `publish` job on its own) and `gh release create v0.2.0 --verify-tag --title "Duskfleet 0.2.0"
   --notes-file <notes file>` with the CHANGELOG section saved outside the repository.
6. **Verify from outside the repository**:

   ```bash
   npx duskfleet@latest --version        # prints 0.2.0
   npm view @duskfleet/web version       # prints 0.2.0
   ```

For `0.1.0` the versions already read `0.1.0`: skip step 1, and set the date of its CHANGELOG
section to the day of the tag if it differs.

## Quality gates

Every pull request runs the `checks` job in `.github/workflows/ci.yml`; a ruleset on `main` refuses
the merge while it is red, refuses pushes that bypass a pull request, and requires a review from a
code owner (`.github/CODEOWNERS`: the maintainer owns every file, so a community pull request merges only
once they approve it; repository admins may bypass that requirement for their own pull requests). The job needs no Claude
login and spends nothing: the tests use the fake binary. In order:

| Step | Command | Fails when |
|------|---------|------------|
| Public-repo hygiene | `npm run check:public` | A versioned file contains a home path, the committing machine's user or host name, a reference to the private notes directory, or the index holds a symlink. Placeholders `<you>`, `you`, `me` are fine. |
| Lint + format | `npm run lint` (`biome ci .`; `npm run lint:fix` repairs) | A Biome lint error or an unformatted file. Warnings (`noNonNullAssertion`, `noExplicitAny`, …) do not block. In `packages/core` an import of the MCP SDK, React or Next.js is an error. |
| Build | `npm run build` | `tsc` errors in core or mcp |
| Docs sync | `npm run check:docs` (after the build: it reads `packages/mcp/dist/tools.json`) | An MCP tool the server registers has no row in `docs/mcp-server.md`, a `ScheduleOutcome` value is not listed there, a `docs/*.md` page is not linked from `README.md`, or the README's tool count or its "MCP tools" badge is stale. |
| README Quick start | `npm run check:quickstart` (after the build: `scripts/check-quickstart.mjs` drives `packages/mcp/dist/cli.js`) | A `npx duskfleet ...` (or `npm run cli -- ...`) line of the README Quick start exits non-zero when replayed as `node packages/mcp/dist/cli.js ...` against `fake-claude.js` (temporary copy of `config/`, scratch project with a failing test), `run` does not record a completed run, `runs` does not list it, an `init` / `doctor` / `agents create` / `run` / `runs` step is gone, or a new line is neither replayed nor on the script's skip list. |
| Typecheck | `npm run typecheck`, `npm run typecheck -w @duskfleet/web` | Type errors anywhere |
| Tests + coverage | `npm run test:coverage` (core and mcp with coverage, then `npm test -w @duskfleet/web`) | A failing test, or line coverage of the in-process code of core and mcp under 80 % |
| Dashboard build | `npm run build:web` | `next build` errors (Server Component rules `tsc` does not see) |
| Pack check | `npm run check:pack -- --require-web-build` | A published tarball holds a file outside its allow-list (tests, maps, `data/`, `.env*`), lists `@duskfleet/core` as a dependency, misses the dashboard build, or the two versions differ. `npm run check` runs it without the flag: an unbuilt dashboard is only a warning there. |
| Packed CLI smoke | `npm pack -w duskfleet`, then `npx ./duskfleet-*.tgz --help` outside the repository | The tarball does not install or its CLI does not start. |
| Audit | `npm audit --audit-level=high` | Report-only until the Next 16 upgrade clears the `postcss` advisory Next 15 pins; then blocking on high / critical. |

Dashboard components have render tests (rule since 2026-11-02, harness and first tests in #344):
every new or changed component in `apps/web/components` ships with a test in `apps/web/test` that
renders it with `react-dom/server` and asserts the markup of each visible state (text, token-driving
classes, disabled controls, `title` / `aria-*`); no snapshot files. State transitions are tested
through the pure helpers in `apps/web/lib` the component calls. Layout and interaction in a real
browser are not covered here (#79). The reviewer treats a component PR without its test as incomplete.

Two tests are gates in themselves: `test/migrations.test.js` pins the SHA-256 of every shipped
migration (edit one and it fails; add one and it tells you the digest to append), and the layering of
the three packages is a Biome rule, not just this page. Dependabot opens grouped weekly PRs for npm
and GitHub Actions. Workflows pin every action by full commit SHA with a version comment
(`uses: actions/checkout@<sha> # v7.0.1`); Dependabot bumps the SHA and the comment together. Not built yet: a periodic `claude --help` flag-drift check (needs the CLI, so a
local schedule rather than Actions) and a manual-dispatch smoke run with `--model haiku`.

### Dashboard component tests

`apps/web/test/components/*.test.tsx` render the components of `apps/web/components` with
`react-dom/server`'s `renderToStaticMarkup` and assert the markup; no browser, no snapshot files.
Node strips types but not JSX, so `pretest` compiles the tests and what they import with
`tsc -p tsconfig.test.json` into the git-ignored `apps/web/.test-build/`; `test/register.mjs` then
resolves the `@/` alias and swaps in the stubs of `test/stubs/` (`next/link` as a plain `<a>`,
`next/navigation` with a no-op router and a settable path and query, the schedule server actions).
Components never import a stub. To test a new component:

1. Add `test/components/<name>.test.tsx`, import the component by relative path, render it with fixture data.
2. One `test()` per visible state: text, the classes that pick the tokens, disabled controls, `title` / `aria-*`.
3. A client component renders its initial state only. When a state needs a click (open, confirm, edit),
   split the markup into an exported `<Name>View` taking that state as props (`AgentRunNowView`,
   `ScheduleActionsView`) and render the view in each state; pure logic goes to `apps/web/lib` and its own test.
4. A Next.js module that a component imports and Node cannot run gets a stub in `test/stubs/` and a line in `test/register.mjs`.

## Issue and review flow by agents

This repository's issues and PRs are planned, implemented and reviewed by scheduled Duskfleet
agents through `flow:` labels, with `scripts/pr-gate.mjs` keeping the labels true to the merge
state and `scripts/project-sync.mjs` mirroring them to a project board. The pattern, with the
labels, an example agent and schedule: [Run a development loop with agents](guides/agent-development-loop.md).
Only Dependabot patch and minor bumps approved by the reviewer merge on their own (the gate
approves them and turns on GitHub auto-merge); every other PR waits for a human merge.
`scripts/traffic-snapshot.mjs` saves the repository's GitHub traffic (kept 14 days by GitHub)
under the git-ignored `data/traffic/`; its header documents the flags.

## Security model

See [What Duskfleet does and does not confine](security.md) for verified execution boundaries,
local run-data handling, and recommended configuration.

## Extending

- **New MCP tool**: add a file in `packages/mcp/src/mcp/tools/`, register it in `packages/mcp/src/mcp/server.ts`.
- **New builtin agent**: Duskfleet ships no starter or default agent (a user's first agent comes
  from `agents create` or `create_agent`), so a builtin is only ever a specialised pattern nobody
  runs without naming it. Drop a Markdown file in `config/agents/` and list it under "Builtin
  agents" in `docs/agents.md`. Builtins are general-purpose (no `project:`, no `add_dirs`, no
  personal paths) and unattended: an explicit `permission_mode` (`acceptEdits` or `dontAsk`),
  `model`, `timeout_minutes` and `max_budget_usd`, and a prompt that says it runs unattended and
  nobody can answer a question. One marked `isolated: true` is read-only: `dontAsk` with `Edit`,
  `Write` and `NotebookEdit` in `disallowed_tools`. `packages/core/test/builtin-agents.test.js`
  checks all of it, and fails when `config/agents` is empty.
- **Schema change**: append a migration in `packages/core/src/storage/db.ts`; never edit an existing one. Then pin its digest in `packages/mcp/test/migrations.test.js` (the failing test prints it).
- **Run status changes**: only `RunManager`, through `assertTransition`.
- **Adding a harness** (a second agent CLI, issue #445; the design is [Harnesses](harnesses.md)):
  an adapter PR follows this checklist, fixtures first, because a CLI's stream is the contract.
  1. Verify every flag against the CLI's `--help`.
  2. Capture real runs as fixtures: an edit, a denial, a failure.
  3. Write the fake CLI under `packages/mcp/test/` that replays them (tests never launch a real CLI;
     `fake-harness.js` is the in-process shape of an adapter).
  4. Declare the capabilities honestly (`HarnessCapabilities`, `packages/core/src/execution/harness.ts`):
     `false` is a valid answer, and a field behind it is refused, never approximated.
  5. Implement `Executor` (`harness`, `capabilities`, `binary`, `version()`, `prepare()`, `execute()`):
     argv, pre-flight, the stream parser and how a run ends. Nothing that names the CLI's flags,
     folders or event types goes into `RunManager`; it never contains `if (harness === ...)`.
  6. Register it in `packages/mcp/src/bootstrap.ts` (the `HarnessRegistry`); `doctor` then reports it.
  7. Docs: [Agents](agents.md#harness), this page, [Security](security.md).
  8. One real run on the cheapest model, its cost stated in the PR.
- **New dashboard view**: add a route under `apps/web/app/` and a query in `apps/web/lib/data.ts`.
- **Evals**: implement the `Evaluator` interface in `packages/core/src/evals/types.ts`; the run pipeline does not need to change.
  An evaluator returns `evals.details` in the schema of `packages/core/src/evals/score.ts` (version 1:
  `checks`, `dimensions`, `cost`, `latency`) and `scoreEval` derives status and score, in this order:
  hard checks first (any failed check = the run is invalid: `fail`, null score, rubric not scored), then
  rubric dimensions scored 0-1 or 0-2 (score = mean of `score / scale`, in [0, 1]); pairwise
  comparisons come later as a new schema version. Cost and latency of the evaluation are stored beside
  the score, never blended into it. Evaluators write only to `evals` (`EvalRepository.record`, through
  `runEvaluator`), never to `runs`; an LLM evaluator is a second run with its own `maxBudgetUsd`
  (refused when missing or not positive).
  The LLM judge (`createLlmJudge`, `packages/core/src/evals/llm-judge.ts`) is that second run:
  read-only (`dontAsk` + `disallowedTools: [Edit, Write, NotebookEdit]`, strict MCP), launched on an
  `Executor` directly, so it writes no `runs` row. Its rubric is binary: each criterion is PASS or FAIL,
  stored as a 0-1 dimension (score = share passed) with the judge's `rationale` and `evidence`. The
  answer must be strict JSON with `rationale` and `evidence` before `passed` for every criterion
  (`parseJudgeOutput`; anything else is an `error` eval), and the judged transcript, supplied by the
  caller's `loadTranscript`, is fenced off in the prompt as untrusted evidence. Nothing calls the
  judge after a run yet.
- **Copilot CLI flags** (`harness: copilot`, `core/src/execution/copilot.ts`): verified against
  `copilot --help` and real runs of GitHub Copilot CLI 1.0.112 (fixtures in
  `packages/mcp/test/fixtures/copilot/`, their README lists the command of each). Tests point
  `COPILOT_BIN` at `fake-copilot.js` (`test/helpers.js`), so a `copilot` installed on the machine is
  never launched; `childEnv()` never passes `COPILOT_BIN` to a run.

  | Flag | Purpose in Duskfleet |
  |---|---|
  | (no `-p`) | the prompt is piped on stdin: same stream, the prompt stays out of argv |
  | `--output-format json` | JSONL events; the last line is `{"type":"result","exitCode",...}` |
  | `--no-ask-user`, `--no-auto-update`, `--disable-builtin-mcps` | always: no questions, no CLI update under a run, no built-in MCP servers |
  | `--disable-mcp-server <name>` (repeatable) | once per server `copilot mcp list --json` names in the run's folder, built-in ones excepted (issue #476). Resolved before the run row exists; a listing that fails or prints no JSON refuses the run |
  | `--session-id <uuid>` / `--resume=<id>` | a fresh session with our id / a continued one |
  | `--model <model>`, `--reasoning-effort <level>` | only when the agent sets them |
  | `--allow-tool <rule>` / `--deny-tool <rule>` | the agent's `allowed_tools` / `disallowed_tools`, verbatim; `acceptEdits` adds `--allow-tool write` |
  | `--add-dir <tmp> --agent duskfleet-agent` | an own agent's body as a per-run `.github/agents/duskfleet-agent.agent.md` (there is no system prompt flag; `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` is not applied in an untrusted folder) |
  | `--agent <name>` (no `--add-dir`) | a link (`project_agent`, issue #466): the project's own `.github/agents/<name>.agent.md`, found from the working directory |
  | `--usage-output-file <tmp>/usage.json` | tokens per model for the result (cumulative for a resumed session) |

  Never passed: `--trust-folder` (it also cannot be combined with `--session-id`),
  `--allow-all-tools`, `--allow-all`, `--yolo`, `--autopilot`, `--sandbox`,
  `--enable-mcp-server`, `--additional-mcp-config`; `COPILOT_ALLOW_ALL` is removed from the
  child's environment even when an `env_passthrough` names it.

  MCP servers (checked by hand on 1.0.112, 2026-11-19, `copilot --help`, `copilot mcp --help`,
  `copilot mcp list --json`): no flag makes Copilot ignore the user configuration as a whole, so
  the adapter disables servers by name. Sources are the user's `~/.copilot/mcp-config.json`, a
  workspace `.mcp.json` or `.github/mcp.json` (skipped, with a warning on stderr, when the folder
  is not trusted) and installed plugins. `copilot mcp list --json` makes no model call and prints
  `{ "mcpServers": { "<name>": { "type", "source", "enabled", ... } } }` on stdout (built-in entries
  have `"source": "builtin"`); only stdout is read. It runs in the run's folder, so a trusted
  folder's workspace servers are listed and disabled too.

  Copilot link agents (issue #466), real runs of GitHub Copilot CLI 1.0.114 on 2026-11-23
  (fixtures `link-*`, README section "Project agents"):

  1. *Extra instructions next to `--agent <project agent>`*: no channel. `--add-dir <dir>` puts none
     of that directory's `AGENTS.md`, `.github/copilot-instructions.md` or
     `.github/instructions/*.instructions.md` in the prompt (`link-add-dir`), a same-named agent in
     an added directory does not replace the project's (`link-shadowed`), `--agent` is given once
     and there is no system prompt flag. So a Copilot link with a non-empty body is refused
     (`projectAgentInstructions: false`), never run without it.
  2. *The agent file's `tools:` against `--allow-tool` / `--deny-tool`*: the file cannot widen the
     rules. Declared tools grant no permission (`link-tools-declared`: `touch` denied with shell
     and edit declared and no rule); `tools:` narrows what exists (`link-tools-narrow-shell`: with
     `tools: ["read"]` there is no shell tool although `shell(ls)` is allowed).
  3. *The model*: without `--model`, the file's `model:` runs; `session.start` then has no
     `selectedModel` and two `session.model_change` events follow (`source: "startup"`, then
     `source: "agent"`), which the parser reads (`link-model`). With `--model`, the flag wins and no
     change event is emitted (`link-model-flag`).

  An unknown name exits 1 before any model call, nothing on stdout, `No such agent: <name>,
  available: ...` on stderr (`link-unknown.stderr`): the adapter's `prepare` checks the file first.
  Not specific to links, seen in `link-tools-declared`: Copilot ran a read-only shell command
  (`ls -la marker.txt ...`) with no allow rule, which `dontAsk` = "the rules only" does not
  describe; left to its own issue.
- **Named accounts** (issue #481, `core/src/execution/account-env.ts`): environment variables, no
  flag. Claude Code 2.1.347: `CLAUDE_CONFIG_DIR` selects the login directory (`claude auth status
  --json` under an empty directory: `loggedIn: false`, `configDirectory` = that directory; it also
  moves sessions, settings and plugins). A second real login in a second directory was not
  verified. `claude auth status --json` prints the account's email and organisation: never print or
  store them. Copilot CLI 1.0.126: `COPILOT_HOME` and `COPILOT_GITHUB_TOKEN` from `copilot help
  environment` / `copilot help config`; an empty `COPILOT_HOME` was used (its `logs/` written there),
  a prompt under a second login was not tried. Codex: `CODEX_HOME` (fixture `codex-home-patch`).
  Cursor: default login only, nothing verified.
- **Cursor Agent CLI flags** (`harness: cursor`, `core/src/execution/cursor.ts`): verified by hand
  against `cursor-agent --help` and real runs of 2026.11.19-f005e9d and 2026.11.22-e9042b2
  (fixtures in `packages/mcp/test/fixtures/cursor/`, their README lists the command of each).
  Tests point `CURSOR_BIN` at `fake-cursor.js` (`test/helpers.js`); `childEnv()` never passes
  `CURSOR_BIN` to a run. Used: `-p`, `--output-format stream-json`, `--trust` (an untrusted folder
  exits 1), `--model <id>`, `--resume <session id>`, `--add-dir <dir>`, the prompt on stdin, and
  `CURSOR_CONFIG_DIR=<dir>` (where `cli-config.json` and the sessions live). Never used: `--force`
  / `--yolo`, `--approve-mcps`, `--sandbox`, `--mode`.
- **Freehand flags** (`harness: freehand`, `core/src/execution/freehand.ts`): verified version
  **0.1.6**, by hand on real runs (fixtures in `packages/mcp/test/fixtures/freehand/`; their README
  says what was read in the source instead). It is a young CLI: check the flags and the stream again
  before relying on a newer one. Tests point `FREEHAND_BIN` at `fake-freehand.js`; `childEnv()` never
  passes it to a run. Used: `-p -` (the prompt on stdin), `--json`, `--model <id>`,
  `--effort <level>`, `--resume <session id>`, and `FREEHAND_HOME=<dir>`.
- **Codex CLI flags** (`harness: codex`, `core/src/execution/codex.ts`): verified by hand against
  `codex exec --help` and real runs of codex-cli 0.167.1 (fixtures in
  `packages/mcp/test/fixtures/codex/`, their README lists the command of each). Tests point
  `CODEX_BIN` at `fake-codex.js` (`test/helpers.js`); `childEnv()` never passes `CODEX_BIN` to a run.

  | Flag | Purpose in Duskfleet |
  |---|---|
  | `exec --json ... -` | one non-interactive turn, JSONL events; `-` reads the prompt from stdin (a prompt argument would get stdin appended to it) |
  | `--ignore-user-config`, `--ignore-rules` | always: no `~/.codex/config.toml` (model, `notify`, trusted projects, MCP servers), no execpolicy `.rules` files; auth still comes from `CODEX_HOME` |
  | `-s read-only` / `-s workspace-write` | `dontAsk` / `acceptEdits` |
  | `-c sandbox_workspace_write.network_access=false` | always: the network stays off |
  | `-m <model>`, `-c model_reasoning_effort="<level>"` | only when the agent sets them |
  | `-c developer_instructions="<TOML string>"` | the agent body (quotes, backslashes and control characters escaped, `tomlString`) |
  | `exec resume --json ... -c sandbox_mode="<mode>" ... <thread_id> -` | a resumed or continued run (issue #485): same flags as above except `-s` (resume has none) and `-m` (not part of the verified command); the sandbox always as `-c sandbox_mode`, from `permission_mode` |

  Verified by hand on codex-cli 0.167.1 (2026-11-20) for the resume form: `-c sandbox_mode` decides
  the sandbox of the resumed turn whatever the base session used (a `workspace-write` session
  resumed with `read-only` cannot write; a `read-only` one cannot write either way), and the resumed
  run reports the same `thread_id`. An unknown thread prints nothing on stdout, exit 1, and
  `Error: thread/resume: thread/resume failed: no rollout found for thread id <id>` on stderr
  (fixture `resume-unknown.stderr`). Not verified: whether `developer_instructions` on resume
  replaces or adds to the base session's (the adapter passes the same value as a fresh run).

  Never passed: `--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`,
  `-s danger-full-access`, `--skip-git-repo-check`, `--ephemeral`, and never `exec resume`
  without `-c sandbox_mode`.
- **Copilot CLI and Codex CLI as MCP hosts** (`duskfleet mcp register --target copilot|codex`,
  issue #477, `mcp-register.ts`): checked by hand on GitHub Copilot CLI 1.0.114 and codex-cli
  0.167.1 (2026-11-22). Tests go through `fake-copilot.js` / `fake-codex.js`, whose user
  configuration is a temp file (`FAKE_COPILOT_MCP_STATE`, `FAKE_CODEX_MCP_STATE`).

  | Command | Use in Duskfleet |
  |---|---|
  | `copilot mcp add <name> --env KEY=VALUE ... -- <command> [args...]` | register (user configuration, `~/.copilot/mcp-config.json`); other options not used: `--header`, `--json`, `--show-secrets`, `--timeout`, `--tools`, `--transport http` |
  | `copilot mcp remove <name>` | named in the refusal when an entry differs (user configuration only) |
  | `copilot mcp list --json` | status and conflict check: `{ "mcpServers": { "<name>": { "type": "stdio", "command", "args", "source": "user" \| "builtin", "enabled", ... } } }` |
  | `codex mcp add <name> --env KEY=VALUE ... -- <command>...` | register (`~/.codex/config.toml`, or `$CODEX_HOME`); `--env` only with stdio servers |
  | `codex mcp remove <name>` | named in the refusal |
  | `codex mcp list --json` | status: `[{ "name", "enabled", "disabled_reason", "transport": { "type": "stdio", "command", "args", "env", ... }, "startup_timeout_sec", "tool_timeout_sec", "auth_status" }]` |

  Not verified: whether Copilot's listing carries the entry's `env` (Duskfleet then compares
  command and arguments only, and says so), the shape of `mcp get <name> --json` (not used), the
  exact TOML `codex mcp add` writes, and a live session of either CLI listing the Duskfleet tools.
- **Claude CLI flags**: verify every flag against `claude --help` before using it. The ones the
  executor uses, checked against `claude --help` of Claude Code 2.1.285:

  | Flag | Purpose in Duskfleet |
  |---|---|
  | `-p, --print` | Non-interactive execution; with no positional prompt it reads the prompt from stdin (`--input-format` defaults to `text`), which is how the executor sends it |
  | `--output-format stream-json` + `--verbose` | Line-delimited JSON events (`stream-json` refuses to run without `--verbose`) |
  | `--session-id <uuid>` | The run knows its session id before the process starts |
  | `--model <model>` | Only passed when explicitly selected |
  | `--permission-mode <mode>` | `acceptEdits`, `auto`, `manual`, `dontAsk`, `plan` (`bypassPermissions` is refused unattended) |
  | `--permission-prompts none` | Unattended: anything that would prompt is denied instead of blocking |
  | `--allowedTools` / `--disallowedTools` | Per-agent tool policy |
  | `--append-system-prompt <text>` | Agent definition body becomes the appended system prompt |
  | `--agent <name>` | Link agents: run as the project's `.claude/agents/<name>.md` |
  | `--max-budget-usd <amount>` | Hard cost cap per run |
  | `--effort <level>` | Optional per-agent effort |
  | `--strict-mcp-config` | Isolate the child from user-level MCP servers (default on, configurable) |
  | `--add-dir <dir>` | `add_dirs`: extra directories the run may touch. Also delivers `skills:`: Claude Code 2.1.318 lists the skills in `<dir>/.claude/skills/` of an added directory (verified 2026-11-04 with `--setting-sources project,local`; passing the `.claude/skills` folder itself lists nothing), so the run gets the bundle directory that contains `.claude/skills/` |
  | `--setting-sources <list>` | Restrict which settings files the child loads (`claude.setting_sources`) |
  | `--settings <json>` | Only for a `sandbox: true` agent: `{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"network":{"allowedDomains":[...]}}}`. Verified with real haiku runs on 2.1.325 (2026-11-16, issue #447): it turns the sandbox on next to `--setting-sources project,local` and wins over the project's `.claude/settings.json` in both directions; `sandbox.network.allowedDomains` is the network allow-list. See [security](security.md#opt-in-sandbox-sandbox-true) |
  | `-r, --resume <id>` | Passed instead of `--session-id` when a pass continues a session: the wrap-up pass after a budget exhaustion and a `resume_once` retry; also surfaced as the "resume this run" command |

  `duskfleet mcp register --target claude-code` runs one more command, `claude mcp add`, with
  the flags checked against `claude mcp add --help` on 2026-10-21:

  | Flag | Purpose in Duskfleet |
  |---|---|
  | `-s, --scope <local\|user\|project>` | `--scope user`: the server is available in every project |
  | `-e, --env <KEY=value...>` | `CLAUDE_BIN`, and `DUSKFLEET_CONFIG` when the server would not find its config. Variadic: it would take a following name as one more value, so the name goes right after `add` |
  | `<name> ... -- <command> [args...]` | Name `duskfleet` first, then the options, then `--` and the server command; stdio is the default transport |

  `duskfleet init` runs `claude auth status --json` (checked against `claude auth status --help`
  on 2026-10-21): JSON with a boolean `loggedIn` (and `authMethod`); a logged-out user gets
  `loggedIn: false` and exit 1. Output without a `loggedIn` boolean stops `init` as "could not
  read the login status". The fix it prints is `claude auth login`.

Keep these pages in sync when behaviour changes.
