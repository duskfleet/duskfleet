# Changelog

All notable changes to Duskfleet are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The two npm packages, `duskfleet` and
`@duskfleet/web`, always share one version; a section covers both. How a release is cut:
[docs/development.md "Releasing"](docs/development.md#releasing).

## [Unreleased]

### Added

- **Freehand as a harness** (`harness: freehand`, verified on 0.1.6), for own agents. **It is unfenced**: Freehand has no allow-list, no read-only mode and no sandbox, so a run can do anything the user who runs Duskfleet can. Fields that would promise a limit are refused by name, create and update warn, `doctor` lists such agents and every run records a note. There is no dollar budget; cancel, timeout and a Duskfleet shutdown also end the commands Freehand started. Read [docs/security.md](docs/security.md#freehand-agents-harness-freehand) first ([#668](https://github.com/duskfleet/duskfleet/issues/668)).

## [0.7.0] - 2026-12-15

No schema migration in this release. Four changes can stop or alter an existing setup after upgrading, so check them first: an unknown key in `duskfleet.yaml` now fails the load ([#526](https://github.com/duskfleet/duskfleet/issues/526)), `duskfleet run --no-wait` is gone ([#541](https://github.com/duskfleet/duskfleet/issues/541)), cron day fields follow Vixie cron, so some schedules fire on other days ([#538](https://github.com/duskfleet/duskfleet/issues/538)), and an agent file whose file name is not a valid agent id is skipped ([#535](https://github.com/duskfleet/duskfleet/issues/535)). Each entry below says what to look at.

### Added

- **Effort tag on the dashboard.** The reasoning effort is shown as a tag next to the model wherever the dashboard prints it: Agents list, agent page, Schedules, Runs and the run page, marked when a schedule or a run overrides the agent's own `effort:` ([#594](https://github.com/duskfleet/duskfleet/pull/594)).
- `runs` and `run-info` print the recorded tokens of an unpriced run (Codex, Cursor, Copilot) instead of a bare `?`, and the `runs` footer explains the mark ([#567](https://github.com/duskfleet/duskfleet/pull/567)).
- Codex and Cursor runs record the CLI version, and Codex runs the model they ran on ([#566](https://github.com/duskfleet/duskfleet/pull/566)).

### Changed

- **Usage limits are per harness.** A run that hit a provider usage limit only makes the schedules of agents on the same harness `skipped_quota` until the reset: a Codex limit no longer skips Claude Code schedules ([#596](https://github.com/duskfleet/duskfleet/pull/596)). The Overview's next reset names the harness it belongs to ([#616](https://github.com/duskfleet/duskfleet/pull/616)).
- **Cron day fields follow Vixie cron.** A day-of-month or day-of-week field that starts with `*`, a step such as `*/2` included, now counts as unrestricted, so both day fields must match: `0 9 */2 * 1-5` fires on odd days that are weekdays (it fired on every weekday and on odd weekend days), and `0 9 1 * */1` only on the 1st (it fired every day). Check the next fire of any schedule written that way after upgrading. Two restricted fields without a star still fire when either matches ([#538](https://github.com/duskfleet/duskfleet/issues/538)).
- **An agent file with no `id:` whose file name is not a valid agent id** (`My Agent.md`, `rev.agent.md`) is now skipped and listed by `list_agents`, `agents` and `doctor`, like a declared invalid `id:`. It used to load under its file name, which `update_agent` and `delete_agent` refuse. An agent that loaded that way stops loading: add an `id:` or rename the file ([#535](https://github.com/duskfleet/duskfleet/issues/535)).
- **An unknown key in `duskfleet.yaml` now fails the load** instead of being silently dropped, top level or nested (`claude`, `copilot`, `codex`, `cursor`, `scheduler`): a misspelled `claude.default_max_budget` used to leave every agent on the 5 USD default cap. A checkout or a user config that carries a stray key stops at its next start (CLI, MCP server, `serve`) with an error that names the file and the key, and suggests the key it most likely meant, for example `invalid config file <config>/duskfleet.yaml: unknown key "claude.default_max_budget" (did you mean claude.default_max_budget_usd?)`. Fix or remove the key. A process already running keeps its last good configuration and records the failed reload ([#526](https://github.com/duskfleet/duskfleet/issues/526)).
- **`max_daily_cost_usd` counts runs of unknown cost at their cap.** A run of today that crashed, timed out or is still running, with no recorded cost, now counts as the cap it started with, like the monthly budgets' stand-in, instead of $0. An agent whose runs keep failing is now stopped earlier in the day, often after one such run ([#537](https://github.com/duskfleet/duskfleet/issues/537)).
- The README presents Duskfleet as a runner of four agent CLIs (Claude Code, GitHub Copilot CLI, Codex CLI, Cursor Agent CLI): any one of them is enough ([#595](https://github.com/duskfleet/duskfleet/pull/595)). `duskfleet --help`, the first-run refusal and the `--harness` / `--mcp` usage lines list the harnesses from the registry, Cursor included ([#563](https://github.com/duskfleet/duskfleet/pull/563)).
- Agents whose harness cannot stop a run at a dollar budget (Codex, Cursor, Copilot) show no budget instead of the global default nothing enforces ([#568](https://github.com/duskfleet/duskfleet/pull/568)), and a schedule's `gate.agent.budget_usd` and `resume_budget_usd` are refused on them at create and update ([#598](https://github.com/duskfleet/duskfleet/pull/598)).

### Removed

- `duskfleet run --no-wait`. The CLI's exit stopped the run it had just started, and the row later failed as orphaned. The flag is now a usage error that points at `duskfleet schedules run-now <id or name>`, the way to fire an agent from a script or a git hook; `run` exits 0 only for a `completed` run ([#541](https://github.com/duskfleet/duskfleet/issues/541)).

### Fixed

- **A schema error in `config/projects.yaml`, `data/projects.yaml` or `user_projects_file` names the file.** Every command, `doctor` included, used to stop with a raw JSON array of issues that did not say which of the files to open. The error is now one line with the file and the key, for example `invalid config file <data>/projects.yaml: projects.demo.path: Invalid input: expected string, received number`, and the MCP server's failed-reload log line carries it too ([#527](https://github.com/duskfleet/duskfleet/issues/527)).
- `run_agent` with an empty or blank `model` uses the agent's model, as if it were omitted: an agent pinned to `haiku` ran on the CLI default, and a blank value was passed as `--model "  "` ([#605](https://github.com/duskfleet/duskfleet/pull/605)).

#### Per harness

- Failure codes and fix hints follow the run's harness: a Codex, Copilot or Cursor run no longer gets a Claude Code login or model hint ([#561](https://github.com/duskfleet/duskfleet/pull/561)).
- `get_run`, `run_agent`, `cancel_run` and the run page give the resume command of the run's own harness, not always `claude --resume` ([#560](https://github.com/duskfleet/duskfleet/pull/560)).
- Cursor denials are named in Cursor rule syntax (`Shell(...)`, `Write(...)`, `Mcp(...)`), with a fix the harness accepts ([#562](https://github.com/duskfleet/duskfleet/pull/562)).
- `duskfleet run` no longer prints a placeholder session id at the start of a Codex or Cursor run ([#565](https://github.com/duskfleet/duskfleet/pull/565)).
- Only the first line of `copilot --version` is kept: Copilot CLI 1.0.116's update hint wrapped the `doctor` harnesses line and the `init` output ([#564](https://github.com/duskfleet/duskfleet/pull/564)).

#### Runs and concurrency

- A run started with a project path that goes through a symlink (`/tmp` on macOS) finds its registered project and its settings, and project budgets cover it ([#575](https://github.com/duskfleet/duskfleet/pull/575)).
- `max_concurrent_runs` counts the live runs of other Duskfleet processes on the same database, not only this process's ([#582](https://github.com/duskfleet/duskfleet/pull/582)), and the busy guards count their `pending` runs too, so two processes can no longer start the same agent in the snapshot window ([#600](https://github.com/duskfleet/duskfleet/pull/600)).
- A run whose detached descendant keeps stdout open now ends at its timeout or cancel instead of staying `running` ([#574](https://github.com/duskfleet/duskfleet/pull/574)).
- A stderr chunk without a trailing newline no longer runs into the next stream-json line of the run log ([#602](https://github.com/duskfleet/duskfleet/pull/602)).

#### Schedules

- A fixed-time schedule fires once in the repeated hour when clocks go back, at the first occurrence ([#580](https://github.com/duskfleet/duskfleet/pull/580)).
- A 29 February schedule gets its next leap day as next fire instead of none, and a cron that can never fire is refused ([#581](https://github.com/duskfleet/duskfleet/pull/581)).
- A schedule paused by a spent hard-stop budget names that budget in `schedules` instead of "paused by hand" ([#607](https://github.com/duskfleet/duskfleet/pull/607)).
- `update_schedule` refuses `model` with `clear_model`, `on_failure` with `clear_on_failure` and `resume_budget_usd` with `clear_on_failure`, instead of reporting `updated: true` and dropping the value ([#589](https://github.com/duskfleet/duskfleet/pull/589)).

#### CLI and agents

- `uninstall-service` refuses an option or argument it does not take, before removing anything: `--print` or a typo used to remove the service and exit 0 ([#606](https://github.com/duskfleet/duskfleet/pull/606)).
- `runs --limit` accepts only a whole number from 1 and names the flag otherwise, instead of a raw datatype mismatch ([#584](https://github.com/duskfleet/duskfleet/pull/584)).
- `agents create` keeps a tool rule with a comma inside parentheses or braces whole (`Edit(src/**/*.{ts,tsx})`) and refuses an unbalanced one ([#599](https://github.com/duskfleet/duskfleet/pull/599)), and its schema refusals name the flag instead of printing a raw JSON array ([#588](https://github.com/duskfleet/duskfleet/pull/588)).
- `create_agent` and `update_agent` with a new `project_path` roll the project registry back when the agent is refused, so a retry is not blocked by an id the user never chose ([#586](https://github.com/duskfleet/duskfleet/pull/586)).
- `run --first` and the first-run step of `init` refuse a hand-written `first-run` agent file that does not load, instead of overwriting it ([#576](https://github.com/duskfleet/duskfleet/pull/576)).

## [0.6.0] - 2026-11-26

Four schema migrations (32 to 35) run on the first open of an existing database; nothing to do by hand.

### Added

- **Four harnesses.** An agent's `harness:` can now be `claude` (the default), `copilot`, `codex` or `cursor`. Each adapter is registered only when its CLI is found (`<NAME>_BIN`, `<name>.binary` in `duskfleet.yaml`, else PATH), takes that CLI's own permission model, and refuses by name any agent field it cannot honour. See [docs/harnesses.md](docs/harnesses.md).
- `harness: copilot`: own agents run with GitHub Copilot CLI, prompt on stdin, Copilot's own tool rules verbatim (Claude rules refused), never `--allow-all`, `--yolo` or `--trust-folder` ([#457](https://github.com/duskfleet/duskfleet/pull/457)). Every MCP server Copilot has configured is disabled in the child, and a run whose server list cannot be read is refused before it starts ([#483](https://github.com/duskfleet/duskfleet/pull/483)).
- `harness: codex`: own agents run with `codex exec --json`, always with `--ignore-user-config --ignore-rules`; `dontAsk` runs read-only and `acceptEdits` in the workspace-write sandbox, network off, the agent body as Codex's developer instructions ([#484](https://github.com/duskfleet/duskfleet/pull/484)). Sessions can be resumed and continued (`on_failure: resume_once`, a schedule's `continue`, `run_agent { resume_run_id }`), always with the sandbox of the agent's `permission_mode`; an unknown thread starts a fresh session ([#487](https://github.com/duskfleet/duskfleet/pull/487)).
- `codex_network: true` for Codex agents with `permission_mode: acceptEdits`: the run's sandbox gets the network, every host, so a Codex agent can push, open pull requests and install. It acts with the credentials of the user who runs Duskfleet; create / update warn, `doctor` lists such agents, each run records a note, and the field is refused on other harnesses and on `dontAsk`. A token-like `env_passthrough` name on a Codex agent now warns: Codex drops it from its commands' environment ([#492](https://github.com/duskfleet/duskfleet/pull/492)).
- `harness: cursor`: own agents run with Cursor Agent CLI (`cursor-agent -p --output-format stream-json`). Cursor's own rules are written into a per-agent configuration directory under the data directory, never into the project; `dontAsk` denies writes and MCP tools are always denied; never `--force`. The agent body is prepended to the task. Resume and continue work, and an unknown session id is caught before spawning ([#520](https://github.com/duskfleet/duskfleet/pull/520)).
- **Link agents for Copilot, and a harness-neutral `project_agent` field.** A link can now run a project's `.github/agents/<name>.agent.md` as `copilot --agent <name>`. `project_agent` replaces `claude_agent` in frontmatter, `create_agent` and `update_agent`; `claude_agent` is still accepted as its older name (same definition, same hash), setting both is refused. A Copilot link with a body is refused: Copilot has no channel for it ([#506](https://github.com/duskfleet/duskfleet/pull/506)).
- `init`, the guided first run and `agents create` for every harness: `init` lists each agent CLI found, with its version and login state where a verified check exists; one usable CLI is enough. `agents create --harness` writes an agent for any of them ([#490](https://github.com/duskfleet/duskfleet/pull/490)).
- `duskfleet mcp register --target copilot | codex`: registers the Duskfleet MCP server with Copilot CLI or Codex CLI through their own `mcp add`, with the same `--dry-run` / `--yes` contract as the Claude targets; Duskfleet never edits their configuration files ([#491](https://github.com/duskfleet/duskfleet/pull/491)).
- **Effort.** Runs record the effort they were started with (`runs.effort`, migration 34), shown by `get_run`, `list_runs` and `run-info` ([#504](https://github.com/duskfleet/duskfleet/pull/504)). Effort can be overridden per run (`run_agent { effort }`, `duskfleet run --effort`), per schedule (`effort`, migration 35, cleared with `clear_effort`) and for a gate's agent (`gate.agent.effort`); `agents create --effort <level>` writes it ([#512](https://github.com/duskfleet/duskfleet/pull/512)).
- `run_artifacts` (migration 32): the pull requests a run opened, recorded from its `gh pr create` output and listed by `get_run` and `run-info` ([#456](https://github.com/duskfleet/duskfleet/pull/456)).
- A scheduled link run whose project agent file changed since the schedule's previous run gets a run note naming the file and both hashes (`runs.project_agent_hash`, migration 33); nothing is blocked ([#473](https://github.com/duskfleet/duskfleet/pull/473)).
- Link agents: `create_agent`, `update_agent` and `agents create` warn when an `allowed_tools` entry is not in the project agent's `tools:`; warnings only ([#471](https://github.com/duskfleet/duskfleet/pull/471)). A link's description and model fall back to the project agent's when the Duskfleet file leaves them empty, shown with their source by `list_agents` and `agents` ([#472](https://github.com/duskfleet/duskfleet/pull/472)).
- Dashboard: the harness of each agent, schedule and run on the Agents, Schedules and Runs lists, amber when its CLI is not installed or not registered on this host ([#480](https://github.com/duskfleet/duskfleet/pull/480)).
- Dashboard, Alerts: agent files that do not load, and link personas changed since a schedule's previous run ([#486](https://github.com/duskfleet/duskfleet/pull/486)).
- Docs: which prompt of a link holds which rule ([#475](https://github.com/duskfleet/duskfleet/pull/475)), and why the unattended envelope lives outside the project ([#474](https://github.com/duskfleet/duskfleet/pull/474)).

### Changed

- An agent file that does not load (bad YAML, a frontmatter error, a duplicate id, an unknown `project`) is skipped and listed by `list_agents`, `agents` and `doctor` instead of failing the whole configuration. Its id is unavailable: a broken user file never falls back to the builtin of the same id ([#470](https://github.com/duskfleet/duskfleet/pull/470)).
- **An unknown frontmatter key now makes an agent file skipped** instead of being silently dropped; the error suggests the key it most likely meant (`max_budget` → `max_budget_usd`). Check `doctor` after upgrading ([#521](https://github.com/duskfleet/duskfleet/pull/521)).
- Agent guidance follows the harness: tool descriptions, errors and hints name the harness's own project-agent folder (`.claude/agents/`, `.github/agents/`, `.codex/agents/`), and a link on a harness without project agents is refused with the way forward ([#505](https://github.com/duskfleet/duskfleet/pull/505)).
- Entries Duskfleet writes into the private `projects.yaml` store a path under home as `~/...` ([#469](https://github.com/duskfleet/duskfleet/pull/469)).

### Fixed

- `agents create`, `create_agent` and `update_agent` no longer overwrite a file that holds another agent; `--force` / `overwrite` do not lift the guard ([#518](https://github.com/duskfleet/duskfleet/pull/518)).
- `timeout_minutes` (and `claude.default_timeout_minutes`) above 35791 is refused: Node clamped such a timer to 1 ms and every run timed out at once ([#519](https://github.com/duskfleet/duskfleet/pull/519)).
- Agent frontmatter is read after a UTF-8 BOM, leading blank lines or trailing spaces on a delimiter, instead of loading the whole file as the system prompt with every setting dropped ([#522](https://github.com/duskfleet/duskfleet/pull/522)).
- `update_agent` and `delete_agent` (and the dashboard's delete) act on the file the agent was loaded from, whatever its name, instead of a guessed `<id>.md`; a failed update puts the previous content back ([#523](https://github.com/duskfleet/duskfleet/pull/523)).
- A schedule whose agent was deleted, no longer loads or was bound to another project can be paused again; resuming and every other edit are still validated ([#524](https://github.com/duskfleet/duskfleet/pull/524)).

## [0.5.0] - 2026-11-16

Two schema migrations (30 and 31) run on the first open of an existing database; nothing to do by hand.

### Added

- **Opt-in sandbox per agent.** `sandbox: true` in an agent's frontmatter runs its Bash commands inside Claude Code's native sandbox (Seatbelt on macOS, bubblewrap on Linux): no writes outside the project and its `add_dirs`, and no network except the exact host names in `sandbox_allowed_domains`. Off by default; an agent without the key runs exactly as before. A host without the sandbox (Windows, Linux without `bwrap` and `socat`) refuses the run before spawning it, never runs it unsandboxed. A blocked network connection makes the run needs review (`sandbox_blocked`, with the denied host in a run note); a blocked file write is not detected. `doctor` reports whether the sandbox is available and which agents use it. `create_agent`, `update_agent` and `list_agents` carry the new fields. See [docs/security.md](docs/security.md#opt-in-sandbox-sandbox-true) ([#448](https://github.com/duskfleet/duskfleet/pull/448)).
- `sandbox_weaker_network_isolation: true` for sandboxed agents that need `gh` on macOS: without it every `gh` call fails TLS verification inside the sandbox. It weakens the sandbox's network isolation for every command of the run, so it is a separate opt-in, refused without `sandbox: true` ([#450](https://github.com/duskfleet/duskfleet/pull/450)).
- `harness:` in agent frontmatter, and one adapter per agent CLI behind it. Claude Code is the only harness shipped and the default, so existing agents run unchanged. A field the agent's harness cannot honour is refused on create, update and at run start, never dropped. Each run records its harness (`get_run`, `list_runs`, `run-info --json`, the run page) and `doctor` lists the registered harnesses with their versions. See [docs/harnesses.md](docs/harnesses.md) ([#451](https://github.com/duskfleet/duskfleet/pull/451)).
- [docs/quickstart.md](docs/quickstart.md), "Your first scheduled run": from `npx duskfleet init` to an agent that runs on a schedule, in seven steps with the expected output of each command, linked from the README ([#389](https://github.com/duskfleet/duskfleet/pull/389)).
- [docs/guides/agent-development-loop.md](docs/guides/agent-development-loop.md): how to run a develop / review loop with scheduled agents and flow labels, written with placeholders ([#410](https://github.com/duskfleet/duskfleet/pull/410)).
- `npm run up` in a checkout: install, build, `install-service` (which restarts the service on the new build) and the dashboard, in one command after a pull ([#442](https://github.com/duskfleet/duskfleet/pull/442)).

### Changed

- `docs/self-hosting-development.md` and `docs/examples/` are gone: they described one installation's own agents and schedules. The guide above replaces them, and `npm run check:public` now fails on a versioned reference to the private notes directory ([#410](https://github.com/duskfleet/duskfleet/pull/410)).

### Fixed

- CLI: a cost above zero and under one cent reads `<$0.01` instead of `$0.00`, for one run (`runs`, `run`, the LAST RUN cell of `schedules`, the `doctor` probe) and for sums (the `runs` total, the spent figure of `budgets`). `--json` output and stored values are unchanged ([#441](https://github.com/duskfleet/duskfleet/pull/441)), ([#444](https://github.com/duskfleet/duskfleet/pull/444)).
- Dashboard: the "Cost 7d" header of the agents table no longer wraps onto two lines ([#454](https://github.com/duskfleet/duskfleet/pull/454)).

## [0.4.0] - 2026-11-12

One schema migration (29) runs on the first open of an existing database; nothing to do by hand.

### Changed

#### CLI output: human-readable by default, `--json` for scripts

Every data command of the CLI now prints a designed, human-readable view in a terminal; the global
`--json` flag prints exactly what the CLI printed before. **Scripts, hooks and tests that parse the
CLI's stdout must add `--json`**; stderr is unchanged. Colour follows the terminal: a pipe or
`NO_COLOR` gives plain text, `FORCE_COLOR` forces colour, `COLUMNS` (else the terminal width, else
100) sets the table width and narrow terminals drop the least important columns instead of wrapping.

- `run`, `runs`, `run-info`: the rendering infrastructure (`packages/mcp/src/render/`, one pure
  renderer per command, a theme file and shared table / key-value primitives), the runs table with a
  cost footer, `run-info` in sections (Run, Usage, Outcome with the cause and the fix hint,
  Subagents, Diff, Events with `--events`), the `run` result as a header line plus the cause / fix /
  more block. `run --json` prints the trimmed record as before; the new `run --full` prints the
  untrimmed one. The `more:` line reads `duskfleet run-info <id>` ([#429](https://github.com/duskfleet/duskfleet/pull/429)).
- `agents`, `agents create`, `projects`, `schedules`, `schedules run-now`, `budgets`,
  `budgets set` / `delete`: tables and key-value blocks; the scheduler header says which process
  ticks and when its lease ends; a paused schedule shows its reason; the run-now confirmation is on
  stdout in human mode ([#432](https://github.com/duskfleet/duskfleet/pull/432)).
- `doctor`, `install-service`, `uninstall-service`, `mcp status`: `doctor` as a checklist with a
  `n warnings · n errors` summary, advice under its check; the service result as a key-value block;
  one block per host for `mcp status`, env variable names only, never values ([#433](https://github.com/duskfleet/duskfleet/pull/433)).
- The terminal design (DS-33): the colour carries only the glyph (`✓` ok, `●` running, `!` needs
  review, `✗` failed) and the word carries the meaning, so the output reads the same without colour;
  ids and the commands to type are magenta, headings bold, hints dim; every status word is legible
  on dark and light terminal grounds; column orders and truncation rules per screen, with the
  columns that drop first on 80-column terminals ([#434](https://github.com/duskfleet/duskfleet/pull/434)).

### Added

- Dashboard, Alerts: items can be marked seen, one by one, per section or all at once, with Undo.
  Seen items move to a collapsible Seen group at the bottom and come back, marked "New since seen",
  when a new event of the same agent, schedule or budget happens. The nav badge counts unseen items
  only; login / quota errors and a spent hard-stop budget can never be marked seen. Stored in the
  database (migration 29, `attention_acks`), so every viewer sees the same state ([#431](https://github.com/duskfleet/duskfleet/pull/431)).

### Dependencies

- Biome 2.x bump ([#423](https://github.com/duskfleet/duskfleet/pull/423)).

### Fixed

- Subagents: the task lines Claude Code now prints around plain Bash calls (`task_type: "local_bash"`) were recorded as subagents of type `unknown`; they open no subagent row any more ([#438](https://github.com/duskfleet/duskfleet/pull/438)).
- Run diff: the changes recorded for a run no longer include what was already uncommitted in the
  checkout before it started (counted as pre-existing instead), and they now include the git
  worktrees the run created or moved, each with its commits and its patch, also when the worktree
  was removed before the run ended. `run-info` and the run page's Changes section show both. The
  event only gains optional fields: no migration, older runs still render ([#439](https://github.com/duskfleet/duskfleet/pull/439)).

## [0.3.1] - 2026-11-07

No schema change.

### Changed

- README: a busy scheduled tick is deferred as one pending fire, retried until the agent is free or the next occurrence comes; three sentences (Before / after, the How it works diagram, the What you get table) still said it was skipped and never queued. The npm package ships this README ([#421](https://github.com/duskfleet/duskfleet/pull/421)).

## [0.3.0] - 2026-11-07

One schema migration (28) runs on the first open of an existing database; nothing to do by hand.

### Added

#### Runs and agents

- Agents declare `skills: [name, ...]` in their frontmatter; a run gets them through a content-addressed bundle passed with `--add-dir`, so the target project is never written. `data/skills/<name>/` (private) wins over `config/skills/<name>/` (committable); `create_agent` and `update_agent` refuse an unknown skill or one whose files carry home paths or secret-looking values; `runs.skills_bundle` (migration 28) records the bundle, shown as `skillsBundle` by `get_run` ([#396](https://github.com/duskfleet/duskfleet/pull/396)).

#### Schedules

- A usage-limit outage no longer auto-pauses a schedule: `provider_quota` and other `limit` / `transient` failures are left out of the auto-pause streak, and a scheduled fire while the last usage-limit run on this host still has a reset time ahead is recorded as `skipped_quota` ("usage limit until …"), never deferred; manual fires are not held back ([#413](https://github.com/duskfleet/duskfleet/pull/413)).

#### Dashboard

- Alerts page (`/attention`) and its nav badge: everything that needs a human in six fixed sections (login and quota errors with a fix line, failed runs, needs review, schedules auto-paused or in error, budget warnings, repeated skipped busy), one item per cause, gone when the cause is fixed; nothing to dismiss ([#401](https://github.com/duskfleet/duskfleet/pull/401), [#416](https://github.com/duskfleet/duskfleet/pull/416), [#418](https://github.com/duskfleet/duskfleet/pull/418)).
- The Runs tab carries the number of runs running now, from every page; no badge at 0 ([#405](https://github.com/duskfleet/duskfleet/pull/405)).

### Changed

- `install-service` on Linux checks for the systemd user bus before writing anything and refuses with a hint when there is none (containers, WSL without systemd, SSH without linger); `doctor` reports such a unit as not installed instead of telling you to install it ([#415](https://github.com/duskfleet/duskfleet/pull/415)).
- The Schedules page says what each surface can do: MCP creates (`create_schedule`), the dashboard pauses, resumes, edits and runs now, the CLI lists and fires (`schedules run-now`) ([#414](https://github.com/duskfleet/duskfleet/pull/414)).
- The README "How it works" section is two Mermaid diagrams GitHub renders in both themes, instead of PNG exports ([#409](https://github.com/duskfleet/duskfleet/pull/409)).
- Publishing docs: releases go through npm trusted publishing (OIDC); the token is the fallback ([#412](https://github.com/duskfleet/duskfleet/pull/412)).

### Removed

- The Projects page of the dashboard: it duplicated the Agents tables grouped by project and the Runs project filter ([#404](https://github.com/duskfleet/duskfleet/pull/404), [#419](https://github.com/duskfleet/duskfleet/pull/419)).

### Fixed

- "You've hit your 5-hour limit" (and any hyphenated window) is classified as `provider_quota`, with its reset time, instead of a generic failure ([#407](https://github.com/duskfleet/duskfleet/pull/407)).

## [0.2.0] - 2026-11-05

Six schema migrations (22 to 27) run on the first open of an existing database; nothing to do by hand. See the upgrade note under Changed for monthly budgets.

### Added

#### Runs and agents

- Continue a previous run's session: `run_agent { resume_run_id }` and a schedule's `continue: true` send a new prompt into the Claude session of an ended run (`continued_from_run_id`, migration 23); a session that cannot be continued starts fresh with a note, never a skipped tick ([#384](https://github.com/duskfleet/duskfleet/pull/384)).
- Optional `title` on runs and schedules (migration 24): `run_agent`, `create_schedule`, `run --title`; every list shows a run under its title, else its first prompt line ([#391](https://github.com/duskfleet/duskfleet/pull/391), [#395](https://github.com/duskfleet/duskfleet/pull/395)).
- Log caps: `claude.max_event_bytes` (64 KiB per stored event, the envelope kept) and `claude.max_log_bytes` (50 MiB per raw `.jsonl`), with `log_bytes`, `log_sha256` and `log_truncated` on the run (migration 27) ([#393](https://github.com/duskfleet/duskfleet/pull/393)).
- Evals foundation: the `evals.details` schema and one scoring rule (hard checks first, then rubric dimensions), evaluators that never touch `runs` ([#375](https://github.com/duskfleet/duskfleet/pull/375)); an LLM judge as a second read-only Claude Code run on a PASS/FAIL rubric ([#378](https://github.com/duskfleet/duskfleet/pull/378)).
- Smoke test for builtin agents: every `config/agents/*.md` must load with an explicit unattended envelope ([#376](https://github.com/duskfleet/duskfleet/pull/376)).

#### Schedules

- A busy fire is deferred instead of lost: `scheduler.defer_busy` (default on) keeps one pending fire per schedule (migration 22), retried every tick until it starts or the next cron occurrence comes ([#224](https://github.com/duskfleet/duskfleet/pull/224)).
- `scheduler.auto_pause` on/off switch, in the file and in Settings ([#323](https://github.com/duskfleet/duskfleet/pull/323)).
- One schedule per agent: a second schedule is refused on create or agent change; `doctor` lists the duplicates an older database holds ([#322](https://github.com/duskfleet/duskfleet/pull/322)).
- `install-service` on macOS runs `serve` under `caffeinate` (`--keep-awake`, default; holds on AC power only), and `doctor` reports it: a sleeping Mac skipped every scheduled run ([#380](https://github.com/duskfleet/duskfleet/pull/380)).

#### CLI

- Guided first run at the end of `init`, and `run --first` ([#324](https://github.com/duskfleet/duskfleet/pull/324)).
- `init` without a Claude login writes the config, prints the fix and exits 0 ([#363](https://github.com/duskfleet/duskfleet/pull/363)).
- Per-command `--help`; an unknown command or a missing argument is named, exit 2 ([#365](https://github.com/duskfleet/duskfleet/pull/365)).
- `run --project` accepts a relative path, resolved from the shell directory ([#367](https://github.com/duskfleet/duskfleet/pull/367)).
- A failed `run` prints its cause and the fix first; the full JSON only with `--json` ([#361](https://github.com/duskfleet/duskfleet/pull/361)).

#### Dashboard

- Agents as table rows per project with KPI tiles, filters and sort, and a new agent detail page ([#316](https://github.com/duskfleet/duskfleet/pull/316)); card layout from tablet width ([#330](https://github.com/duskfleet/duskfleet/pull/330)); sorted by id, status column fits the needs-review pill ([#333](https://github.com/duskfleet/duskfleet/pull/333), [#335](https://github.com/duskfleet/duskfleet/pull/335)); Run now says when a fire is already requested ([#337](https://github.com/duskfleet/duskfleet/pull/337)).
- Costs page in the Trends style: ranked table with ticks and the split in the table head ([#373](https://github.com/duskfleet/duskfleet/pull/373)); a By model row opens Runs filtered by that model, `?model=` ([#390](https://github.com/duskfleet/duskfleet/pull/390)).
- Clean-rate chart with many agents: ranked table plus the selected lines, at most six drawn ([#315](https://github.com/duskfleet/duskfleet/pull/315)).
- Schedule cards with the actions in the header and the message as a strip ([#334](https://github.com/duskfleet/duskfleet/pull/334)); Running and Recent runs on one shared column grid ([#336](https://github.com/duskfleet/duskfleet/pull/336)).
- Copy-paste commands and the MCP setup rendered for the install in use (checkout, global or npx); the wrap-up reserve explained on the run page ([#358](https://github.com/duskfleet/duskfleet/pull/358)).
- Measured WCAG AA contrast of the tokens and badges in both modes, kept by a test ([#388](https://github.com/duskfleet/duskfleet/pull/388)); render tests for the components ([#356](https://github.com/duskfleet/duskfleet/pull/356)).

#### Docs

- Guide: run Claude Code on a schedule on your own machine, and what Duskfleet adds ([#263](https://github.com/duskfleet/duskfleet/pull/263)).
- README written around `npx duskfleet`: quick start, Before / after, Commands table, FAQ, hero images and the "How a run works" diagram, wide and phone, dark and light ([#357](https://github.com/duskfleet/duskfleet/pull/357), [#369](https://github.com/duskfleet/duskfleet/pull/369), [#370](https://github.com/duskfleet/duskfleet/pull/370), [#346](https://github.com/duskfleet/duskfleet/pull/346), [#360](https://github.com/duskfleet/duskfleet/pull/360), [#398](https://github.com/duskfleet/duskfleet/pull/398), [#402](https://github.com/duskfleet/duskfleet/pull/402)).

### Changed

- CLI quiet by default (`warn`), migrations reported in one line, `--verbose` brings `info` back and `DUSKFLEET_LOG_LEVEL` wins; `serve` and the MCP server keep `info` ([#366](https://github.com/duskfleet/duskfleet/pull/366)).
- `/runs` redirects to the run list; the dashboard no longer claims to be read-only where it edits schedules ([#364](https://github.com/duskfleet/duskfleet/pull/364)).
- Costs page without the Budget warning tile ([#342](https://github.com/duskfleet/duskfleet/pull/342)); Runs page without the "Spend by model moved" line ([#341](https://github.com/duskfleet/duskfleet/pull/341)).
- Publishing: unattended `npm publish` with a bypass-2FA token until the registry accepts this repository's OIDC token, the exchange logged verbose ([#314](https://github.com/duskfleet/duskfleet/pull/314), [#318](https://github.com/duskfleet/duskfleet/pull/318)).
- Budgets fail closed on unknown run cost: every finished run records `cost_status` (`reported`, `estimated` on a subscription, `unpriced` without a cost; migration 25), and under the new per-budget `unpriced_policy: count` (default) an unpriced or still running run counts as the whole cap it started with (wrap-up reserve included, stored on the run by migration 26 so a `run_agent` `max_budget_usd` override or a resume budget counts as such; else its agent's `max_budget_usd`, else `claude.default_max_budget_usd`), including runs closed without `cost_status` by an older build and runs without `started_at`; only a spawn refused before launching anything is recorded at cost 0; `set_budget` without `unpriced_policy` keeps a budget's stored policy. **Upgrade note:** existing finished runs are backfilled and the unpriced ones of the current month count at once, so a hard-stop budget may refuse runs right after the upgrade; `duskfleet doctor` lists them per budget, and `unpriced_policy: allow` (`budgets set ... --unpriced allow`, `set_budget`) ignores them ([#58](https://github.com/duskfleet/duskfleet/issues/58)).

### Fixed

- A run that spawned but could not be marked `running` (a "database is locked" write at a
  wake-up with several Duskfleet processes) was left `pending` forever while its child ran to
  the result: the end listener was attached after the failing write, and the orphan sweep leaves
  a live owner's rows alone. The listener now comes first, the child is stopped and the row ends
  `failed` with the reason. The database is opened with a 5 s busy timeout, so writes from
  `serve`, MCP servers, the CLI and the dashboard wait for each other instead of failing ([#381](https://github.com/duskfleet/duskfleet/pull/381)).
- A `pending` run whose owner is gone is swept like a `running` orphan, and "running now" has one definition everywhere ([#329](https://github.com/duskfleet/duskfleet/pull/329)).
- Costs page charts: end labels a line box apart, long names truncate instead of pushing the value out, total row aligned ([#394](https://github.com/duskfleet/duskfleet/pull/394)).

## [0.1.0] - 2026-10-31

First public release. Duskfleet runs Claude Code agents unattended in your projects, from an MCP
server, a CLI or a schedule, records every run in a local SQLite database, and shows them in a
localhost dashboard.

### Added

#### Runs and agents

- Subagent records: one row per Agent call with its type, brief, report, tool calls and duration ([#4](https://github.com/duskfleet/duskfleet/pull/4), [#13](https://github.com/duskfleet/duskfleet/pull/13)).
- One "needs review" rule for failed, timed-out, orphaned, budget-exhausted and non-zero-exit runs ([#11](https://github.com/duskfleet/duskfleet/pull/11)); a run that completes without a single tool call needs review too ([#192](https://github.com/duskfleet/duskfleet/pull/192)).
- Budget reserve and wrap-up pass: a run that exhausts its budget records where it stopped ([#10](https://github.com/duskfleet/duskfleet/pull/10)).
- Per-agent concurrency limits, `max_concurrent` and `isolated` ([#34](https://github.com/duskfleet/duskfleet/pull/34)).
- Daily caps per agent, `max_daily_runs` and `max_daily_cost_usd` ([#120](https://github.com/duskfleet/duskfleet/pull/120)).
- Monthly budgets per scope (global, agent or project) with an optional hard stop that pauses the scope's schedules ([#163](https://github.com/duskfleet/duskfleet/pull/163)).
- Structured failure classification on every failed run, `error_code` and `error_family` ([#139](https://github.com/duskfleet/duskfleet/pull/139)).
- Usage and cost per model ([#115](https://github.com/duskfleet/duskfleet/pull/115)), billing type (API or subscription) ([#121](https://github.com/duskfleet/duskfleet/pull/121)), and the agent hash, model used and Claude Code version on every run ([#207](https://github.com/duskfleet/duskfleet/pull/207)).
- The git diff of a run recorded as a run event ([#122](https://github.com/duskfleet/duskfleet/pull/122)).
- A run whose MCP connectors did not load is restarted once before its first model turn ([#127](https://github.com/duskfleet/duskfleet/pull/127)).
- The child process is killed after a grace period once its result line is in ([#116](https://github.com/duskfleet/duskfleet/pull/116)).
- Agent files are checked on create and update: home paths and secret-looking values are refused ([#123](https://github.com/duskfleet/duskfleet/pull/123)).
- `duskfleet agents create` writes your own agent from the CLI; the Quick start uses it for your first agent ([#246](https://github.com/duskfleet/duskfleet/pull/246)).
- Agent patterns: `pr-check-loop` ([#193](https://github.com/duskfleet/duskfleet/pull/193)) and `why-work-stopped`, a read-only diagnosis agent over the Duskfleet database ([#195](https://github.com/duskfleet/duskfleet/pull/195)).

#### Schedules

- Unattended schedules: `install-service` registers `duskfleet serve` with launchd, systemd `--user` or Task Scheduler; one lease holder fires the schedules; cron and time zone are editable on the dashboard ([#3](https://github.com/duskfleet/duskfleet/pull/3)). The `serve` process takes the lease over from the MCP server and the CLI ([#7](https://github.com/duskfleet/duskfleet/pull/7)).
- Run now: a dashboard button per schedule ([#5](https://github.com/duskfleet/duskfleet/pull/5)) and `duskfleet schedules run-now` for git hooks and scripts ([#19](https://github.com/duskfleet/duskfleet/pull/19)).
- A schedule's next tick resumes a run that ran out of budget or time, once ([#12](https://github.com/duskfleet/duskfleet/pull/12)).
- Schedule gates skip a tick cheaply when there is no work ([#15](https://github.com/duskfleet/duskfleet/pull/15)); command gates are opt-in through `scheduler.allow_command_gates` ([#222](https://github.com/duskfleet/duskfleet/pull/222)).
- Idle cost per schedule: fires, no-op runs and their dollars over 7 days ([#14](https://github.com/duskfleet/duskfleet/pull/14)).
- Compare-and-set claim when firing a schedule, so two processes never fire the same tick ([#119](https://github.com/duskfleet/duskfleet/pull/119)).
- Auto-pause of schedules that keep producing empty or needs-review runs ([#161](https://github.com/duskfleet/duskfleet/pull/161)).
- Concurrency and catch-up policies on schedules ([#162](https://github.com/duskfleet/duskfleet/pull/162)), the `pause_scheduler` tool and `trigger_kind` ([#206](https://github.com/duskfleet/duskfleet/pull/206)).

#### CLI

- `run --project` accepts a registered project id ([#8](https://github.com/duskfleet/duskfleet/pull/8)).
- `doctor --probe`: an optional live hello run ([#142](https://github.com/duskfleet/duskfleet/pull/142)).
- `--version` on both bins, and help that ends with the `init` hint ([#247](https://github.com/duskfleet/duskfleet/pull/247)).
- A plain message, instead of a stack trace, on Node older than 24 ([#227](https://github.com/duskfleet/duskfleet/pull/227)).
- A default `PATH` when the server is launched from a GUI host ([#225](https://github.com/duskfleet/duskfleet/pull/225)).

#### Dashboard

- The dashboard design: brand tokens and typography, the D-sail mark, app shell, shared primitives, and the Runs, Run detail, Agents, Schedules and MCP pages ([#17](https://github.com/duskfleet/duskfleet/pull/17), [#21](https://github.com/duskfleet/duskfleet/pull/21), [#22](https://github.com/duskfleet/duskfleet/pull/22), [#23](https://github.com/duskfleet/duskfleet/pull/23), [#24](https://github.com/duskfleet/duskfleet/pull/24), [#25](https://github.com/duskfleet/duskfleet/pull/25), [#26](https://github.com/duskfleet/duskfleet/pull/26), [#27](https://github.com/duskfleet/duskfleet/pull/27), [#28](https://github.com/duskfleet/duskfleet/pull/28), [#191](https://github.com/duskfleet/duskfleet/pull/191)).
- Connect snippets with absolute paths on the MCP page ([#2](https://github.com/duskfleet/duskfleet/pull/2)), and a filter by tool or parameter name ([#235](https://github.com/duskfleet/duskfleet/pull/235)).
- The agent's description on the run page and on linked agent cards ([#9](https://github.com/duskfleet/duskfleet/pull/9)).
- Schedules grouped by project, or by the agent's project when the schedule has none ([#110](https://github.com/duskfleet/duskfleet/pull/110), [#118](https://github.com/duskfleet/duskfleet/pull/118)).
- A silent-run badge for a running run with no recent event ([#164](https://github.com/duskfleet/duskfleet/pull/164)).
- The needs-review tile works as a filter, with the outcome and reason in the URL ([#229](https://github.com/duskfleet/duskfleet/pull/229)).
- The dashboard binds to localhost and rejects foreign `Host` headers ([#223](https://github.com/duskfleet/duskfleet/pull/223)).

#### Packages and docs

- npm packages `duskfleet` (CLI and MCP server) and `@duskfleet/web` (dashboard) at the same version ([#230](https://github.com/duskfleet/duskfleet/pull/230), [#243](https://github.com/duskfleet/duskfleet/pull/243)), published with provenance from a tag ([#239](https://github.com/duskfleet/duskfleet/pull/239)).
- README landing page ([#114](https://github.com/duskfleet/duskfleet/pull/114)), "How it works" with run-flow and lifecycle diagrams ([#96](https://github.com/duskfleet/duskfleet/pull/96)), troubleshooting for unattended runs ([#241](https://github.com/duskfleet/duskfleet/pull/241)), security policy and threat model ([#234](https://github.com/duskfleet/duskfleet/pull/234)).
- Windows support marked experimental, with a test plan ([#245](https://github.com/duskfleet/duskfleet/pull/245)).
- A Release workflow in the Actions tab: run it on `main` with the version, it tags, creates the GitHub release from the CHANGELOG section and publishes both packages ([#273](https://github.com/duskfleet/duskfleet/pull/273)).

### Changed

- The prompt reaches Claude Code on stdin instead of the command line ([#140](https://github.com/duskfleet/duskfleet/pull/140)).
- Default limits: one run per agent, four per project, eight overall ([#218](https://github.com/duskfleet/duskfleet/pull/218), [#233](https://github.com/duskfleet/duskfleet/pull/233)).
- The name is written "Duskfleet" everywhere, with a new tagline ([#221](https://github.com/duskfleet/duskfleet/pull/221)); brand assets rebuilt from the new design ([#212](https://github.com/duskfleet/duskfleet/pull/212)).
- Dashboard: a more readable night palette and type ramp ([#240](https://github.com/duskfleet/duskfleet/pull/240)); the agent state badge stays on the title row ([#232](https://github.com/duskfleet/duskfleet/pull/232)).
- Next.js telemetry is disabled in the dashboard scripts ([#231](https://github.com/duskfleet/duskfleet/pull/231)).
- The Publish workflow publishes both packages unattended with an `NPM_TOKEN` granular token (publish, 2FA bypass); npm trusted publishing (OIDC) is configured too, tried first, and takes over once the registry accepts this repository's immutable OIDC subject ([npm/cli#9969](https://github.com/npm/cli/issues/9969)) ([#311](https://github.com/duskfleet/duskfleet/pull/311), [#312](https://github.com/duskfleet/duskfleet/pull/312), [#317](https://github.com/duskfleet/duskfleet/pull/317), [#318](https://github.com/duskfleet/duskfleet/pull/318)).
- Runs and schedule command gates get an allow-list of Duskfleet's environment instead of all of it: `GITHUB_TOKEN`, `NPM_TOKEN`, `AWS_*` and the like no longer reach an agent unless named in `claude.env_passthrough` or an agent's `env_passthrough` ([#185](https://github.com/duskfleet/duskfleet/issues/185)). An agent that used `gh` with a token from the server's environment now needs `env_passthrough: [GH_TOKEN]`.

### Fixed

- `serve` no longer exits after its first tick ([#6](https://github.com/duskfleet/duskfleet/pull/6)).
- Orphan recovery no longer fails a run owned by a live process ([#16](https://github.com/duskfleet/duskfleet/pull/16)) or a fresh run without an owner ([#97](https://github.com/duskfleet/duskfleet/pull/97)).
- An inherited `CLAUDE_BIN` no longer leaks into child runs ([#18](https://github.com/duskfleet/duskfleet/pull/18)).
- An allow-listed MCP server that a run did not use no longer counts as missing ([#165](https://github.com/duskfleet/duskfleet/pull/165)).
- The published packages had `bin` paths with a `./` prefix, which npm 11 drops at publish time, so `npx duskfleet` would have had no executable; the pack gate now refuses such entries and `publish --dry-run` fails when npm auto-corrects the manifest ([#278](https://github.com/duskfleet/duskfleet/pull/278)); the publish job itself now runs that check before each `npm publish`, so a tag cut before the fix cannot ship without its executables ([#312](https://github.com/duskfleet/duskfleet/pull/312)).

[Unreleased]: https://github.com/duskfleet/duskfleet/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/duskfleet/duskfleet/releases/tag/v0.7.0
[0.6.0]: https://github.com/duskfleet/duskfleet/releases/tag/v0.6.0
[0.5.0]: https://github.com/duskfleet/duskfleet/releases/tag/v0.5.0
[0.4.0]: https://github.com/duskfleet/duskfleet/releases/tag/v0.4.0
[0.3.1]: https://github.com/duskfleet/duskfleet/releases/tag/v0.3.1
[0.3.0]: https://github.com/duskfleet/duskfleet/releases/tag/v0.3.0
[0.2.0]: https://github.com/duskfleet/duskfleet/releases/tag/v0.2.0
[0.1.0]: https://github.com/duskfleet/duskfleet/releases/tag/v0.1.0
