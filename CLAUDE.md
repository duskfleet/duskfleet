# Duskfleet

Local platform that orchestrates, observes and (later) schedules and evaluates autonomous
Claude Code agents. An MCP server (stdio) spawns `claude -p --output-format stream-json`
with a target project as cwd and records every run in SQLite. The design notes are not in
the repo. User docs: `README.md` (short entry page) and `docs/*.md` (one page per
topic). Keep them in sync when behaviour changes.

## Commands

```bash
npm install --cache "$TMPDIR/npm-cache"   # ~/.npm has root-owned files on this machine
npm run build        # core + mcp (tsc), then assembles the published `duskfleet` package
                     # (packages/duskfleet/dist). Run after every change under packages/: the CLI,
                     # the MCP server and the dashboard all import from dist/
npm run check:pack   # npm pack --dry-run of duskfleet + @duskfleet/web: allow-lists, same version
npm run typecheck    # core + mcp;  web: npm run typecheck -w @duskfleet/web
npm test             # packages/core/test then packages/mcp/test, node --test, ~25 s, no network, no cost
npm run cli -- doctor | agents | projects | run | runs | run-info | schedules
npm run cli -- agents create <id> --model haiku -- "<system prompt>"   # own agent in data/agents, same path as create_agent
npm run cli -- schedules run-now <id or name>   # stamps run_requested_at; the lease holder fires it next tick.
                     # The command for git hooks / scripts: `run` waits for its run (`--no-wait` was removed, #541)
npm run cli -- serve  # long-running scheduler process; the MCP server also ticks
npm run cli -- install-service [--print] [--no-keep-awake] | uninstall-service   # register `serve` with launchd / systemd --user / Task Scheduler (macOS: under caffeinate)
npm run cli -- run --project <project id or abs path> --agent <agent id> --model haiku -- "task"
npm run web          # Next.js dashboard, http://localhost:4777
npm run up           # install, build, install-service (restarts the service), then the dashboard: one command after a pull
npm run check        # what CI runs, same order: check:public, lint (biome ci), build, check:docs, check:quickstart, check:pack, typecheck, test
npm run check:quickstart  # replays the README Quick start's `npm run cli --` lines against fake-claude.js (after build)
npm run lint:fix     # Biome: format + safe fixes
```

Every PR must pass the `checks` job (`.github/workflows/ci.yml`); a ruleset on `main` blocks the
merge otherwise. Gates and rationale: docs/development.md "Quality gates".

Node 24+ is required (built-in `node:sqlite`). The MCP server entry is
`packages/mcp/dist/index.js`; it is registered for this repo in `.mcp.json` and in
Claude Desktop's config. Both hosts keep the process alive: after `npm run build`,
restart the host (or the Claude Code session) to load new code. Config under `config/`
needs no restart: it is re-read on every run and every `list_*` tool call.

## Layout

npm workspaces, one `config/` and one SQLite database shared by three deliverables:

- `packages/core` (`@duskfleet/core`): config loader, storage, execution (Claude Code
  executor + stream-json parser), orchestration (`RunManager`), evals and scheduler types.
  Must not import anything from MCP or React.
- `packages/mcp` (`@duskfleet/mcp`): MCP server, CLI, tests. One file per tool group in
  `src/mcp/tools/`; register it in `src/mcp/server.ts`.
- `packages/duskfleet` (`duskfleet`): the published npm package, no source. `scripts/assemble-package.mjs`
  copies mcp's and core's `dist/` into it and rewrites the core imports; core and mcp stay private,
  never published. It and `@duskfleet/web` always share one version (`scripts/check-pack.mjs`).
  The dashboard bundles core into its Next build (core is not a `serverExternalPackages` entry).
- `apps/web` (`@duskfleet/web`): Next.js 15 dashboard. Reads the DB the server writes (WAL
  mode). Never mutates runs or builtins; its only writes are server actions on user agent
  files (`app/agents/actions.ts`: delete, unlink; a delete also drops the agent's `mark_colours` row
  through core's `forgetAgentColour`; `app/agents/colour-actions.ts`: a project's or an agent's mark
  colour through core's `setProjectColour` / `setAgentColour`) and on schedule rows
  (`app/schedules/actions.ts`: pause/resume, cron + time zone, delete, run now, through core's
  `updateSchedule` / `requestRun`; run now only stamps `run_requested_at`, the lease holder
  fires it on its next tick) and on the editable keys of `config/duskfleet.yaml`
  (`app/settings/actions.ts`, through core's `writeGlobalFile`: comments kept, rolled back when
  `loadConfig` refuses the result; `scheduler.enabled` only through its own action) and on the
  Alerts "seen" marks (`app/attention/actions.ts`, `attention_acks`, migration 29, through core's
  `AttentionAckRepository`; login/quota and spent hard-stop items are refused). No auth,
  localhost only.
- `config/`: `duskfleet.yaml`, `agents/*.md` (where a checkout may commit agents, "builtin":
  YAML frontmatter + system prompt body; only specialised patterns here, never a starter or
  default agent: a user's first agent comes from `agents create`),
  `projects.yaml` (repo-relative examples only). Meant to be committed.
  **This repo is public: no usernames, home paths or machine-specific values in versioned
  files, docs or examples** (`npm run check:public` enforces it in CI; placeholders `<you>`, `me` are fine). Personal projects live in `data/projects.yaml`, personal agents
  in `data/agents/`, the MCP registration in `.mcp.json` (all git-ignored).
- `data/`: `duskfleet.db`, `logs/<run_id>.jsonl` and `agents/*.md` (user agents written by
  `create_agent` or the CLI's `agents create`; same id as a builtin overrides it). Git-ignored runtime state. Code must
  never write into `config/agents`; agent file I/O lives in `core/src/config/agent-files.ts`.
- Skills (`skills:` in agent frontmatter, `core/src/config/skills.ts`): `data/skills/<name>/`
  (private, git-ignored) wins over `config/skills/<name>/` (committable skills of a *user's own*
  checkout). The skills this repo uses to develop itself never go into `config/skills/`: they
  stay private, in the git-ignored `data/skills/` (today `.claude/skills/`), same rule as our
  agents. Neither folder is ever shipped in the npm packages.
- `playground/`: ignored scratch directory for a local run target when trying things out.
  Not part of the repo; register it in the private `data/projects.yaml` if needed.
- `notes/`: private, never committed (`.gitignore`, like `.obsidian/`). Nothing in `notes/` may
  be referenced from versioned files (`npm run check:public` enforces it).

## Rules

- Scheduler (`packages/core/src/scheduler/`): schedules are DB rows (migration 4), cron is the
  in-house 5-field parser in `cron.ts` (no dependency; DST-safe by re-deriving local time per
  candidate minute; a `fixedTime` spec, no `*` in minute or hour, fires once in the repeated
  hour when clocks go back, at the first occurrence). Only the SQLite lease holder ticks; the holder is `<role>@host:pid`
  (`serve` / `mcp` / `cli`, `parseHolder`). Busy is never a queue: one deferred fire per
  schedule (`scheduler.defer_busy`, migration 22, `deferred_until` = next cron occurrence),
  retried every tick, a busy retry writes no row, expiry = `skipped_busy`, pause drops it;
  manual fires, caps, budgets and gates are never deferred (docs/schedules.md); no catch-up of
  missed ticks; `scheduler.enabled` is the kill switch read every tick, and
  `pause_scheduler` (one `scheduler_pause` row, migration 21) stops all firing until an instant,
  also read every tick (the holder keeps the lease and the sweep). `trigger_kind` is only `cron`.
  Create/update validation is `scheduler/crud.ts`, shared by MCP, CLI and dashboard.
  One schedule per agent: `assertOneSchedulePerAgent` refuses a create
  or an agent change, a repo query, never a unique index (older DBs hold duplicates; `doctor` lists them).
  Command gates (`sh -c`, the runs' env allow-list) are opt-in: `scheduler.allow_command_gates` (default false)
  is checked on create/update (`assertCommandGateAllowed`) and again in `evaluateGate` per tick.
  Auto-pause (`autoPauseReason`, migration 16): before a scheduled fire, the last
  `scheduler.auto_pause_after` ended runs all empty (0 tool calls) or needs review = pause with
  `paused_reason`, outcome `auto_paused`; resume clears it, `auto_paused_at` bounds the next streak.
  `provider_quota` runs with a `retryNotBefore` are left out of the streak (`recentEndedRuns`): an
  account outage is not the agent's fault, and `skipped_quota` covers them; every other failure
  counts (nothing else stops it). A scheduled fire while the last `provider_quota` run on this host
  has a `retryNotBefore` still ahead, with no completed run on this host after it, is `skipped_quota`
  (`RunManager.quotaResetAt`, host, harness and account matched in SQL: only runs of the schedule's
  agent's harness, #590, and of its `account` (NULL = the default login, `account IS ?`), #645, count),
  not deferred. A gate agent's harness and account are checked too, before its gate starts.
  `scheduler.auto_pause: false` (read every tick) skips the check and keeps the threshold.
  Continuing a session (`run_agent { resume_run_id }`, a schedule's `continue`, migration 23) is
  `continued_from_run_id`, never `resumed_from_run_id` (that one is the single `resume_once` retry,
  unique): no retry count, chains allowed, `continueRefusal` + `continueMismatch` decide, any refusal
  or unknown session = fresh session plus a note, never a skipped tick; `resume_once` wins when it applies.
  `install-service` (`packages/mcp/src/service.ts`) renders a per-user unit (launchd,
  systemd --user, Task Scheduler XML) from machine paths: never version a unit, re-run it
  after every build (it restarts the service). Not the OS crontab.

- **Verify every `claude` CLI flag against `claude --help` before using it.** Flags change
  between versions; `docs/development.md` lists the ones verified so far.
- Keep it small: three runtime deps (`@modelcontextprotocol/sdk`, `zod`, `yaml`), no
  native addons, no new frameworks. The owner evolves this code by hand. Biome is the only
  lint/format tool (`biome.json`); core importing the MCP SDK, React or Next.js is a lint error.
- `RunManager` is the only place that changes a run's status; go through
  `assertTransition`. Schema changes are new entries in the migrations list in
  `packages/core/src/storage/db.ts`, never edits to existing ones; `test/migrations.test.js`
  pins each shipped migration's digest and tells you the one to append for a new version.
- Tests never launch a real Claude: `packages/mcp/test/fake-claude.js` replays the
  verified stream-json shapes. Add a case there when the parser learns a new event.
- Real runs cost money. When one is needed to verify something, use `--model haiku`
  (cents) and say so. An agent without an explicit model uses the CLI default,
  which can be 100x more expensive.
- Dashboard components are tested (harness in #344): every new or changed
  component in `apps/web/components` ships with a render test in `apps/web/test` (`react-dom/server`,
  one assertion per visible state, no snapshots; stateful logic lives in `apps/web/lib` and is
  tested there). A component PR without its test is incomplete. Browser tests are #79, separate.
- Dashboard: no component library, design tokens live in `apps/web/app/globals.css`
  (Dark and Light modes of the same tokens, each `light-dark(<light>, <dark>)`: Dark by default,
  `prefers-color-scheme: light` or `data-theme` on `<html>` switch; brand palette: night ground,
  sunset accent; fonts via `next/font` in
  `app/layout.tsx`). A completed run that hit a permission denial is "needs review"
  (amber), never plain green. One rule decides needs-review (`reviewReasons` in
  `core/src/observability/run.ts`: budget exhausted, timed out, orphaned, non-zero exit,
  failed, denial, context, MCP mismatch, empty run = completed with 0 tool calls; never for
  cancelled or running). `RunManager.transition`
  is its only caller: it stores the result in `review_reasons_json` (migration 9) and every
  reader (`summarizeRun`, badges, `NEEDS_REVIEW_SQL`, `attachLastRun` for schedule rows) uses
  the stored `run.reviewReasons`, never the rule. Orphans are detected with `isOrphaned`, not by
  matching the error text. Schedule rows show how the last run *ended*, not only that the tick started it.

## Things that bite

- **`plan` mode is useless unattended**: it blocks Bash, MCP and writes regardless of
  allow-lists (verified 2026-10-08). Read-only agents use `dontAsk` + `disallowed_tools:
  [Edit, Write, NotebookEdit]`. `bypassPermissions` is refused by Claude Code with
  `--permission-prompts none`; the executor throws before spawning.
- **`--permission-prompts none` ignores the target project's `.claude/settings` allow-lists**
  and confines file tools (and Bash paths) to the project directory. Everything an agent
  needs must be in its own `allowed_tools`; use `add_dirs` to reach other directories.
- **Runs have an owner** (`runs.owner`, `role@host:pid` from `processIdentity`, migration 7):
  several Duskfleet processes share the DB, so `recoverOrphans` (startup and the lease holder's
  once-a-minute sweep) fails a `running` row, or a `pending` one never spawned, only when its owner is gone (dead pid on this host,
  NULL owner older than the longest timeout + 1 min, or this pid without the run in memory),
  never a live process's or another host's. A fresh NULL owner is a process on an old build
  (a `serve` not reinstalled after a build): it is live, not an orphan.
- **`CLAUDE_BIN` beats `claude.binary`**, so an inherited one would make the tests launch the
  real claude instead of fake-claude.js. Test files import `test/helpers.js` (drops it) before
  `@duskfleet/core` and spawn processes with `testEnv()`; `childEnv()` never passes it to runs.
- **Runs get an env allow-list, not our env** (`execution/child-env.ts`, `DEFAULT_ENV_ALLOW`):
  the Claude child and command gates see only PATH, HOME, locale, `ANTHROPIC_*`, `CLAUDE_*`,
  `NODE_*`, ... plus `claude.env_passthrough` and the agent's `env_passthrough` (merged). A test
  knob read by fake-claude.js (`FAKE_CLAUDE_*`) only reaches it because the test config passes it.
- **Agents can be bound to a project** (`project: <id>`): grouped, default target, refused
  elsewhere. `create_agent`/`update_agent` and the CLI's `agents create` validate the spec
  *before* writing, and roll the file back if it does not load. A hand-edited agent file that does
  not load (frontmatter, an unknown key included (#503: never dropped), duplicate id, unknown `project`) is skipped, never fatal: it lands in
  `config.skippedAgents` (`loadAgentDir`, #462), its id is unavailable (a broken user file never
  falls back to the builtin of the same id; `skippedAgentError` names the file for runs, schedules
  and gates), and `list_agents`, `agents` and `doctor` list it. `duskfleet.yaml` and the
  `projects.yaml` files stay fatal (`writeGlobalFile` relies on the throw; an unknown key in
  `duskfleet.yaml`, top level or nested, is refused too, #526: `globalSchema` is `.strict()`). That path is one, in core
  (`core/src/config/agent-create.ts`); never re-implement it in a caller. They also refuse home paths and secret-looking values in any field
  (`assertAgentSpecClean`, `core/src/config/agent-lint.ts`); `add_dirs` under home become `~/...`.
- **Two agent kinds, always explicit**: `own` (persona written here, body = system prompt,
  no `project_agent`) or `link` (`project_agent` + a project folder given as `project_path` or a
  registered `project` id; runs as `<cli> --agent <name>` in that folder using its harness's
  project agent file; Duskfleet owns only the unattended envelope). `claude_agent` is the older
  name of `project_agent` (#466): both load into `AgentDefinition.claudeAgent` (same hash), both
  set is refused, written files keep `claude_agent:`. A folder that is
  not a project yet is registered in the private registry by `create_agent`. `create_agent` requires `kind` and `assertAgentKind` in core validates the
  combination before any file is written. Prefer link when the project already has the agent.
  **The project-agent folder is the harness's** (#494, `config/project-agent-folder.ts`, the
  adapter's `projectAgentFolder`): claude `.claude/agents/`, copilot `.github/agents/`, codex
  `.codex/agents/` (TOML, `name` field). Every text naming it (server instructions, tool
  descriptions, errors, hints) is built from it, never a literal `.claude/agents` in `packages/mcp`;
  a link on a harness without `projectAgents` is refused by `linkRefusal` with the remedy.
  Copilot links (#466, 1.0.114) are `copilot --agent <name>` with no `--add-dir`; Copilot has no
  channel for a body next to them, so `projectAgentInstructions: false` refuses a link with a body
  (`linkBodyRefusal`). Read-side helpers (`effectiveAgentFields`, `linkToolCheck`, the hashes) take
  the folder (`linkFolder(agent, lookup)`, Claude Code's by default).
  **A link is prompted as the agent, never as its caller**: "run your loop", not "run
  /some-command" when that command invokes the same agent (it would invoke itself as a
  subagent, verified 2026-10-13). And the project agent's `tools:` must use the
  `mcp__claude_ai_*` names, or it is denied the MCP tools it needs.
- **Mark colours are rows, not frontmatter** (#638, `mark_colours`, migration 37): a project's ground
  and an agent's figure, palette names only (`config/colours.ts`). Never a file key: builtins and
  the committed `projects.yaml` are never written. No row = a deterministic default on read
  (`resolveMarks`), never written back by a read. Writes go through `storage/colours.ts`
  (`colourNewAgent` after a create, with `previous` on an overwrite so the colour is kept,
  `colourUpdatedAgent` after an update, `setAgentColour` / `setProjectColour`, `forgetAgentColour`
  after a delete, MCP and dashboard alike); each first pins the unstored siblings it would shift.
- **Concurrency guards live in `RunManager.startRun`**: one run per project directory and
  one per agent by default (`max_concurrent_per_project`, `max_concurrent_per_agent`).
  Per agent, `max_concurrent: n` overrides the agent limit and `isolated: true` (a promise
  never to edit the checkout, not checked) skips the project guard; `max_concurrent_runs`
  stays the hard cap. Refuse, never queue: the guards throw `BusyError` (`orchestration/busy.ts`,
  message still says "agent busy" / "project busy" for humans) and the scheduler records
  `deferred` / `skipped_busy` on `instanceof BusyError`, never by matching text.
  Daily caps (`max_daily_runs`, `max_daily_cost_usd`, UTC day, counted from `runs`) are checked
  there too but throw `DailyCapError` (`orchestration/daily-cap.ts`, not a BusyError): `skipped_daily_cap`.
  The cost cap counts a run of unknown cost at its stand-in (`unknownCostRunsSince`, the budgets' one definition, #537).
  Monthly budgets (`budgets` table, migration 18; scope global / agent / project, UTC month) come
  last: a spent `hard_stop` one throws `BudgetError` (`orchestration/budget.ts`), pauses the
  scope's schedules and the tick is `skipped_budget`; nothing resumes them automatically.
  Unknown costs fail closed (migration 25): `runs.cost_status` (reported / estimated / unpriced,
  set at the terminal transition, `costStatusOf`), and under `budgets.unpriced_policy: count` an
  unpriced or running run counts as the cap it started with (`runs.max_budget_usd`, migration 26,
  set by `startRun` from the budget plan, overrides and resume budgets included; older rows: their
  phases' budgets plus the main phase's `reserveUsd` when no wrap-up was recorded, else the agent's
  `max_budget_usd`, else `claude.default_max_budget_usd`). Unknown = `cost_usd IS NULL` (not `cost_status`, not
  `started_at`); only a spawn the executor refused is closed with cost 0. Over only by running runs (`overByRunning`) refuses without pausing schedules.
- **Subagents are rows, not prose** (`run_agents`, migration 5): the parser folds Claude Code's
  `task_started` / `task_notification` lines and the `agent_id` of nested messages into one
  `SubagentRecord` per Agent call; `RunManager` writes them on `subagent_start` / `subagent_end`
  and marks the open ones `interrupted` when the run ends. Per-message `output_tokens` of nested
  lines undercount; use `totalTokens`. Only main-session lines set the run's model and last text.
- **Harnesses: one run path, one adapter per agent CLI** (`execution/harness.ts`, issue #445,
  docs/harnesses.md): `harness:` in agent frontmatter (default `claude`; `copilot` since #446, `codex` since #50, `cursor` since #467),
  `runs.harness` (migration 31). `RunManager` picks the executor from the `HarnessRegistry` built in
  `bootstrap.ts`; `assertAgentFitsHarness` refuses (create / update and `startRun`, field named) any
  field the adapter's `capabilities` cannot honour, never drops or approximates it. CLI-specific
  pre-flight (link's project agent, required MCP servers, shadowed skills) is the adapter's
  `prepare`; `RunManager` never names a harness. Failure wording is per harness too (#550,
  `execution/harness-failures.ts`): the `auth_required` / `model_not_found` patterns each executor
  passes to `classifyFailure`, and every fix line or label naming the CLI (`runFixHint`,
  `failureLabel` pick by `run.harness`); never a Claude Code hint on another harness's run. Copilot (`execution/copilot.ts`, parser
  `copilot-jsonl.ts`, rules `copilot-rules.ts`) takes Copilot's own tool rules verbatim (`toolRule`
  capability; Claude rules refused by name), is registered only when its binary resolves
  (`COPILOT_BIN` > `copilot.binary` > PATH), and its parser follows the real-run fixtures in
  `packages/mcp/test/fixtures/copilot/`. `test/helpers.js` sets `COPILOT_BIN` to `fake-copilot.js`
  so tests never launch a real `copilot`; `childEnv` drops `COPILOT_BIN`, the adapter `COPILOT_ALLOW_ALL`.
  Codex (`harness: codex`, #50, `execution/codex.ts`, parser `codex-jsonl.ts`) has no tool rules,
  only its sandbox (`dontAsk` = `-s read-only`, `acceptEdits` = `-s workspace-write`, network off
  unless `codex_network: true`, #488: `acceptEdits` only, every host, the `networkModes` capability), always `--ignore-user-config --ignore-rules`, the body as `-c developer_instructions` (a
  TOML string, `tomlString`); Codex picks the session id (`thread.started`). Resume (#485) is
  `codex exec resume ... <thread_id> -`, always with `-c sandbox_mode` from `permission_mode` (resume
  has no `-s`; never the resume form without it); an unknown thread is `sessionNotFound`
  (`isCodexSessionNotFound`). Fixtures in `packages/mcp/test/fixtures/codex/`,
  `CODEX_BIN` → `fake-codex.js` in `test/helpers.js`, `childEnv` drops `CODEX_BIN`.
  Cursor (`harness: cursor`, #467, `execution/cursor.ts`, parser `cursor-stream.ts`, rules
  `cursor-rules.ts`): Cursor's own rules verbatim (`toolRule`; `Mcp(...)` refused) written into
  `cli-config.json` of a per-agent `CURSOR_CONFIG_DIR` (`<data>/cursor/<agent id>/`, never in the
  project; stable because the CLI keeps its sessions there), `Write(**)` denied under `dontAsk`,
  `Mcp(*:*)` always denied; never `--force`, `--approve-mcps`, `--sandbox`. The body is prepended to
  the task in marked blocks (`cursorPrompt`: no system prompt channel). An unknown `--resume` id is
  not a CLI error, so the adapter checks `chats/*/<id>/` first and returns `sessionNotFound` without
  spawning. `request.agentId` carries the agent. `CURSOR_BIN` → `fake-cursor.js`, `childEnv` drops it.
- **Named accounts** (`accounts:` in duskfleet.yaml, `account:` in frontmatter, #481,
  `execution/account-env.ts`, `runs.account` migration 36): names and paths only, never a value. The
  adapter's `accountHomeEnv` / `accountEnv` / `credentialOverrideEnv` decide; `accountRefusal` refuses
  at create / update and `startRun`; `startRun` also refuses an account whose `env` name is unset or
  empty in the process (`accountEnvRefusal`, #646), never a run on the default login instead.
  With an account the account decides the env (login dir set or
  removed, `ANTHROPIC_API_KEY` dropped unless listed); without one the env is today's except an
  inherited `ANTHROPIC_BASE_URL`, dropped unless a passthrough list names it (`baseUrlGuard`, #667).
  An endpoint account (`base_url`, claude only, #667, `execution/endpoint.ts`) points the run at a local
  model server (Ollama): `billing_type = 'local'` set at insert, no cost stored, no `--max-budget-usd`,
  never in `unknownCostSince` (budgets, daily cost cap); `model:` required, `inherit_mcp` and dollar
  fields refused, a schedule's and a gate's included (`runBudgetRefusal`); a failed run probes the server,
  `endpoint_unreachable` when it is down (never a text match), never `provider_quota`. No budget refuses or
  pauses an endpoint agent (`isEndpointAgent`), and local runs take no part in `skipped_quota`.
- **Opt-in sandbox** (`sandbox: true`, `execution/sandbox.ts`, issue #447): the only `--settings`
  Duskfleet passes; agents without it keep today's argv. A host without the sandbox refuses the run
  in `startRun` (never unsandboxed). Only network blocks are detectable (`remedy.kind:
  "sandbox_violation"` → `runs.sandbox_violations`, migration 30, reason `sandbox_blocked`); a
  blocked file write has no marker and is never guessed from `EPERM` text.
- **`contextExhausted` is structured-only** (terminal reason / subtype / stop reason, or
  the error text of a failed run). Never scan a successful result's prose: it produced a
  false positive.
- **MCP**: runs are `--strict-mcp-config` (no servers) unless the agent or project sets
  `inherit_mcp: true`; then they get the user's claude.ai connectors with tool prefixes
  `mcp__claude_ai_Atlassian_Rovo__*`, `mcp__claude_ai_Figma__*` (not the `mcp__plugin_*`
  names interactive sessions may show). Allow-list by server: `mcp__claude_ai_Figma`.
  Connectors load at start or not at all (seen missing in 3 runs out of 12 on 2026-10-20): the
  executor compares the `init` line with the allow-listed prefixes (`requiredMcpServers`,
  `execution/mcp.ts`) and restarts the child once, with a new session id, before the first
  model turn (`mcp_restart` event, `#restart` log marker). Never more than once.

- **Unattended runs get no permission prompts.** `permission_mode: acceptEdits` does
  not allow Bash; an agent that must run tests needs `allowed_tools` such as
  `Bash(npm test:*)` in its frontmatter, otherwise it ends with a permission denial.
- **A sleeping Mac times out every scheduled run** (0 tool calls, then auto-pause; 2026-10-23,
  2026-11-03): the launchd unit runs `serve` under `caffeinate -i -s` (`--keep-awake`, default;
  holds on AC power only), `doctor` reports `scheduler.keepAwake`; check `pmset -g log` first.
- **User-level Stop hooks hang headless children.** `claude.setting_sources:
  [project, local]` in `config/duskfleet.yaml` makes child sessions skip
  `~/.claude/settings.json`. Keep it unless the hook is removed.
- Children run with `--strict-mcp-config`: they never see the caller's MCP servers,
  so Duskfleet cannot recurse into itself.
- Project paths must be absolute (`~` is expanded); only the CLI's `run --project` resolves a
  relative one, from its cwd (`resolveCliProject`), before core sees it. Prefer `project_id` from
  `config/projects.yaml` in prompts and docs.
- Scripts that import `@modelcontextprotocol/sdk` must live under `packages/mcp/` to
  resolve the module.
- Renamed from Gab Factory on 2026-10-11. `openDatabase` adopts a legacy `data/gabfactory.db`
  (with WAL files) on first open; keep that shim until the old name is forgotten.
- Git: public repo `github.com/duskfleet/duskfleet`, branch `main`, first commit 2026-10-11.
  Git commands that write `.git` fail inside the sandbox; run them outside it.

## Roadmap

Shipped: the scheduler (cron, gates, daily caps, monthly budgets, auto-pause, `serve` /
`install-service`). Next: deterministic evals (`tests_passed`, `build_passed`, `files_exist`) as post-run hooks,
then LLM evals as a second read-only run, then metrics tools and Git integration.
