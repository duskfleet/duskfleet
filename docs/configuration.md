# Configuration

Everything declarative lives in `config/` and is meant to be committed to Git. Machine-specific
values (your own projects, your own agents, the MCP registration) live in git-ignored files:
`data/projects.yaml`, `data/agents/`, `.mcp.json`.

## Where config and data live

The config directory (the one holding `duskfleet.yaml`, `agents/`, `projects.yaml`) is the first
of these that applies:

1. `DUSKFLEET_CONFIG`, a path to the directory.
2. A repo-local `config/`: the closest directory above the CLI (or the MCP server, or the
   dashboard's working directory) that contains `config/duskfleet.yaml`. A clone of this
   repository uses this one with no variable set.
3. The user-level directory, for an installed package (`npx duskfleet`) with no checkout above it:

| Platform | Config | Data |
|---|---|---|
| Linux, macOS | `$XDG_CONFIG_HOME/duskfleet` (default `~/.config/duskfleet`) | `$XDG_DATA_HOME/duskfleet` (default `~/.local/share/duskfleet`) |
| Windows (experimental) | `%APPDATA%\duskfleet` | `%LOCALAPPDATA%\duskfleet` |

A relative `XDG_*` value is ignored, as the XDG specification says. macOS uses the XDG paths
rather than `~/Library/Application Support`: Duskfleet is a terminal tool (like `~/.claude` or
`~/.config/gh`), the paths carry no space to quote in service units, shell commands and
`add_dirs`, and Linux and macOS share one set of paths in these docs.

The data directory (SQLite database, `logs/`, user agents, the private `projects.yaml`) is the
first of: `DUSKFLEET_DATA`; `data_dir` in `duskfleet.yaml` (relative to the config directory);
the user-level data directory when the config is the user-level one; otherwise `../data` next to
the config directory (a clone's `data/`). `duskfleet doctor` prints both directories under Paths, where each
came from and every config candidate (`configSource`, `dataSource` and `configLookup` in
`doctor --json`).

A user-level config directory starts with a starter `duskfleet.yaml` (no agent: Duskfleet ships
none), written by the onboarding command; it is never overwritten. Until it exists, every
command but `--help` / `--version` fails with `Config file not found` and the
`npx duskfleet init` hint.

### Moving a repo-local `data/` to the user-level directory

There is no automatic migration. With nothing running (stop `serve`, the service and any MCP
host), copy the directory, including the SQLite `-wal` / `-shm` files, then check:

```bash
mkdir -p ~/.local/share/duskfleet
cp -R /path/to/duskfleet/data/. ~/.local/share/duskfleet/
DUSKFLEET_DATA=~/.local/share/duskfleet npx duskfleet doctor    # dataDir points at the copy
```

An installed package with a user-level config finds the copy on its own. While you still run from
the clone, set `data_dir: ~/.local/share/duskfleet` in its `duskfleet.yaml` rather than relying on
`DUSKFLEET_DATA`, which every shell, MCP host and dashboard would need too. The service unit written
by `install-service` (and the entry written by `mcp register`) carries `DUSKFLEET_CONFIG` when it
needs it, and `DUSKFLEET_DATA` when the data directory came from a variable of the shell that ran
the command (`DUSKFLEET_DATA`, or `XDG_DATA_HOME` / `XDG_CONFIG_HOME` moving the user-level
directories; with only `XDG_CONFIG_HOME` set, the exported config would no longer count as the
user-level one and the service would fall back to `../data` next to it): a service or a GUI host
does not see those variables and would otherwise open another database. Re-run `install-service` afterwards so the service picks up
the new paths, and remove the old `data/` once runs and schedules show up as expected.

## `config/duskfleet.yaml`

```yaml
data_dir: ../data               # SQLite + logs (git-ignored); omitted = see "Where config and data live"
allowed_project_roots: []       # e.g. [~/Documents/Projects]; empty = any directory except / and ~
default_agent: null              # or an agent id; null = run_agent requires agent_id
max_concurrent_runs: 8
claude:
  binary: null                  # set to /Users/you/.local/bin/claude if PATH is minimal (GUI launch)
  strict_mcp_config: true       # child sessions ignore user-level MCP servers (faster, no hangs)
  setting_sources: null         # or [project, local] to skip ~/.claude/settings.json (user hooks) in runs
  allow_bypass_permissions: false
  default_timeout_minutes: 30   # at most 35791 (about 24.8 days), like an agent's timeout_minutes
  default_max_budget_usd: 5
  env_passthrough: []           # variables every run (and command gate) gets beyond the default allow-list, e.g. [GH_TOKEN]
  max_event_bytes: 65536        # cap of one stored run event; longer strings are cut with a marker (min 1024)
  max_log_bytes: 52428800       # cap of data/logs/<run_id>.jsonl; past it the log ends with a duskfleet_log_truncated line (min 1024)
copilot:
  binary: null                  # GitHub Copilot CLI for harness: copilot agents; null = copilot on PATH, none = harness not registered
codex:
  binary: null                  # Codex CLI for harness: codex agents; null = codex on PATH, none = harness not registered
cursor:
  binary: null                  # Cursor Agent CLI for harness: cursor agents; null = cursor-agent on PATH, none = harness not registered
scheduler:
  enabled: true                 # kill switch, re-read every tick
  tick_seconds: 30
  default_time_zone: Europe/London
  noop_pattern: '/^\s*(nothing to do|no .* in ready)/i'   # final message of a run that found no work (idle-cost stats)
  auto_pause: true              # on/off switch of auto-pause; false keeps auto_pause_after and resumes nothing
  auto_pause_after: 5           # pause a schedule after this many empty / needs-review runs in a row; 0 = never
  defer_busy: true              # a busy scheduled tick waits as one pending fire until the next cron occurrence; false = skipped_busy
  allow_command_gates: false    # schedule command gates (`sh -c`, outside Claude Code's allow-lists) are refused unless true
```

Config is re-read on every run and every `list_*` tool call: edits apply without restarting
anything.

A key the loader does not know, at the top level or inside a section, is an error, never ignored:
a misspelled `claude.default_max_budget` would otherwise leave every run on the default cap. The
error names the file and the key, with the key it most likely meant:

```text
invalid config file <config>/duskfleet.yaml: unknown key "claude.default_max_budget" (did you mean claude.default_max_budget_usd?)
```

Like any other error in this file, it stops the CLI, the MCP server and `serve` at start; a
process already running keeps its last good configuration until the file loads again. A schema
error in a `projects.yaml` file (`config/`, `data/` or `user_projects_file`) does the same, and its
message names that file and the key the same way.

The dashboard's [Settings page](dashboard.md) edits most of these keys in this same file
(comments kept; a value the loader refuses is rolled back), so a hand edit and a dashboard edit
are the same thing. There are no overrides stored elsewhere.

### Named accounts (`accounts:`)

Which login or key of a harness pays for an agent's runs. Each account is bound to one harness and
says only *where* its credentials are, never a value:

```yaml
accounts:
  claude-personal: { harness: claude }                          # the CLI's default login
  claude-second:   { harness: claude, home: ~/.claude-second }  # a directory logged in once with CLAUDE_CONFIG_DIR=<dir> claude auth login
  claude-api:      { harness: claude, env: [ANTHROPIC_API_KEY] } # API billing: the key stays in the service's environment
  openai-personal: { harness: codex, home: ~/.codex }
```

- `harness`: `claude`, `copilot`, `codex` or `cursor`. Another name refuses the file.
- `home`: a login directory of that CLI (`~` expanded, relative paths from `config/`). Passed to the
  run as the harness's variable (`CLAUDE_CONFIG_DIR`, `COPILOT_HOME`, `CODEX_HOME`). Not on `cursor`.
- `env`: names of variables passed to this account's runs only, from the environment of the process
  that runs Duskfleet. Exact names, no `PREFIX_*`. Not on `cursor`. Every name must be set (not
  empty) when a run starts, or the run is refused with the name given, never started on the default
  login.
- `base_url` (`claude` only): an endpoint account, a model server on your machine instead of the
  vendor's API, such as [Ollama](https://ollama.com) since 0.14. `http` or `https`, no
  `user:pass@`, no query; not combined with `home` or `env`. See below.
- An account with neither is the CLI's default login. A value that looks like a secret refuses the file.

An agent picks one with `account:` ([Who pays for a run](agents.md#who-pays-for-a-run-harness-account-model)).
`duskfleet doctor` lists every account with its harness, where its credentials come from, whether
that directory exists or the variable is set (never its value), and the agents on it.

#### Local models (`base_url`)

```yaml
accounts:
  ollama-local: { harness: claude, base_url: http://localhost:11434 }
```

A run on this account gets `ANTHROPIC_BASE_URL` set to the URL and `ANTHROPIC_AUTH_TOKEN` set to a
fixed placeholder (`duskfleet-local`); `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR` and the other
credential variables of the table in [Who pays for a run](agents.md#who-pays-for-a-run-harness-account-model)
never reach it. An inherited `ANTHROPIC_CUSTOM_HEADERS` (it may carry a proxy's `Authorization`) and
`CLAUDE_CODE_USE_FOUNDRY` are removed too, unless `claude.env_passthrough` or the agent's
`env_passthrough` names them. Its agents:

- must set `model:` to a model the server has (`qwen3.5`, `qwen3-coder:30b`): a local server has no
  default model;
- cannot set `inherit_mcp: true` or run on a project that sets it (Claude Code turns the claude.ai
  connectors off when an auth token is set), nor set `max_budget_usd`, `wrap_up_reserve_usd`,
  `resume_budget_usd` or `max_daily_cost_usd`: nobody pays, so a dollar cap means nothing.
  `max_daily_runs` and `timeout_minutes` apply as usual; size the timeout for a local model, which
  is far slower.

All of these are refused at create / update and at run start, with the field named; so are a
schedule's `resume_budget_usd` and a gate's `budget_usd` for an agent on this account. The run is
recorded with billing type `local`, its tokens and no cost (`cost_status: unpriced`): Claude Code
reports a dollar figure for a local model, which is never stored. A `local` run never counts in a
monthly budget or a daily cost cap, not even under `unpriced_policy: count`, and adds nothing to the
cost totals. In return a spent hard-stop budget neither refuses it nor pauses its agent's schedule,
and the usage limit of a hosted account (`skipped_quota`) neither holds it back nor is lifted by it
(a gate agent on that hosted account still waits for it, and the schedule with it).
`duskfleet doctor` asks each endpoint `GET /api/version` and `GET /api/tags` (no model
call) and warns when the server does not answer or lacks a model an agent names.

Without an account, an `ANTHROPIC_BASE_URL` in the environment of the process that runs Duskfleet no
longer reaches Claude Code runs (it would silently send every run to another server). Name it in
`claude.env_passthrough` or the agent's `env_passthrough` to keep it.

## Projects: `config/projects.yaml` (optional)

```yaml
projects:
  my-app:
    path: ~/Documents/Projects/my-app
    description: Main web app
```

Callers can then pass `project_id: my-app` instead of a path. Every path is validated at run time:
absolute, exists, is a directory, not `/` or your home directory, and inside
`allowed_project_roots` when that list is set.

Relative project paths resolve from the directory of the file they are in, never from the
shell's cwd. Keep your own projects (machine-specific absolute paths) in the **private**
registry `data/projects.yaml` (`user_projects_file`, git-ignored), same syntax; the versioned
`config/projects.yaml` only carries repo-relative examples. A private entry with the same id wins.
Entries Duskfleet writes there itself (a `create_agent` link to a folder that is not a project
yet, the guided first run) store a folder under your home directory as `~/...`; entries already
in the file keep their form and are matched either way.

Per project you can also set:

- `inherit_mcp: true`: every run on the project sees the MCP servers of the user running
  Duskfleet (see [MCP servers inside runs](agents.md#mcp-servers-inside-runs)).
- `add_dirs: [...]`: extra directories the run may read and write (`--add-dir`). Runs are
  otherwise confined to the project directory.

Both apply to every run on that project, whatever the agent says.

## Concurrency

`max_concurrent_runs` caps processes overall; `max_concurrent_per_project` (default 1) keeps
two agents out of the same working copy; `max_concurrent_per_agent` (default 1) is the
agent's WIP limit, so a scheduler tick whose previous run is still going is refused with
`agent busy` rather than doubled. Refusals are errors, not a queue. All three count the live
runs of every Duskfleet process on the same database (`serve`, each MCP host, each CLI `run`),
not only the process starting the new run.

The two per-scope limits are defaults an agent may override in its frontmatter:
`max_concurrent: <n>` replaces `max_concurrent_per_agent` for that agent, and `isolated: true`
takes its runs out of `max_concurrent_per_project` (they neither count against it nor wait
for it). `max_concurrent_runs` always stays the hard cap. See
[Running an agent in parallel](agents.md#running-an-agent-in-parallel).

## Environment variables

| Variable | Purpose |
|---|---|
| `DUSKFLEET_CONFIG` | Directory containing `duskfleet.yaml` (default: the closest ancestor `config/` of the running package / cwd) |
| `CLAUDE_BIN` | Path to the Claude Code binary (overrides `claude.binary`). Read by Duskfleet only: it is not passed on to agent runs. |
| `COPILOT_BIN` | Path to the GitHub Copilot CLI binary (overrides `copilot.binary`; the tests point it at `fake-copilot.js`). Read by Duskfleet only: it is not passed on to agent runs. |
| `CODEX_BIN` | Path to the Codex CLI binary (overrides `codex.binary`; the tests point it at `fake-codex.js`). Read by Duskfleet only: it is not passed on to agent runs. |
| `CURSOR_BIN` | Path to the Cursor Agent CLI binary (overrides `cursor.binary`; the tests point it at `fake-cursor.js`). Read by Duskfleet only: it is not passed on to agent runs. |
| `DUSKFLEET_LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error`, on stderr. Default: `warn` for one-shot CLI commands (`--verbose` = `info`), `info` for `serve` and the MCP server. When set, it wins over both. |

### What reaches a run

A run's Claude Code child, and a schedule's command gate, get an allow-list of Duskfleet's own
environment, not a copy of it. By default: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`,
`LC_*`, `TMPDIR`, `TERM`, `TZ`, `ANTHROPIC_*`, `CLAUDE_*`, `NODE_*`, `npm_config_*`, `XDG_*`, and
on Windows `SystemRoot`, `windir`, `ComSpec`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA`,
`USERPROFILE`, `USERNAME`, `TEMP`, `TMP`. `CLAUDE_BIN` and the markers of a nested Claude Code
session (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SSE_*`) never reach it. Anything
else (`GITHUB_TOKEN`, `NPM_TOKEN`, `AWS_*`, ...) is dropped.

To pass more, name it, as an exact name or `PREFIX_*`:

```yaml
claude:
  env_passthrough: [GH_TOKEN]   # every run and command gate
```

or per agent, in its frontmatter (`env_passthrough: [NPM_TOKEN]`, see
[agents](agents.md#frontmatter)). The two lists are merged. The usual one is `GH_TOKEN` for an
agent that runs `gh`. A command gate gets the global list plus its schedule agent's. See
[security](security.md#process-and-environment).
