# CLI

The CLI uses the same orchestration code as the MCP server and is the quickest way to test.
The commands below are written for the npm package: `npx duskfleet <command>`, or
`duskfleet <command>` after a global install (`npm i -g duskfleet`). In a clone of this
repository (after `npm run build`) the same command is `npm run cli -- <command>`, shorthand for
`node packages/mcp/dist/cli.js <command>`.

```bash
npx duskfleet init                                       # guided setup; see "init" below
npx duskfleet init --yes [--mcp claude-code|claude-desktop|copilot|codex]   # the same without prompts (scripts, CI)
npx duskfleet doctor                                     # Claude binary, version, config and data paths
npx duskfleet doctor --probe                             # plus one real hello run on haiku (costs cents)
npx duskfleet run --project ~/Documents/Projects/my-app -- "Add a README section describing the build"
npx duskfleet run --project my-app --agent my-reviewer --model sonnet -- "Review src/ for obvious bugs"   # registered id or path (--project-id is the explicit form)
npx duskfleet run --project my-app --agent my-reviewer --effort low -- "..."   # override the agent's effort for this run (low, medium, high, xhigh, max)
npx duskfleet run --project my-app --title "fix #381" -- "..."   # list the run under a title instead of the first prompt line (max 120 chars)
npx duskfleet run --project . --agent fixer -- "..."     # relative path: resolved from the shell's directory
npx duskfleet run --first [--project /path]              # the guided first run of init again (haiku, costs cents)
npx duskfleet runs --status completed --limit 10   # --limit: a whole number from 1 (default 20, at most 200)
npx duskfleet run-info <run_id> --events   # includes subagents; --events adds the timeline
npx duskfleet repair-subagents             # backfill subagent rows of finished runs from their logs
npx duskfleet agents                                     # empty list + a hint to agents create on a fresh install
npx duskfleet agents create fixer --model haiku -- "You fix the failing test in this project. ..."   # see below
npx duskfleet projects
npx duskfleet schedules
npx duskfleet schedules run-now "pr review"              # schedule id or name; the lease holder fires it on its next tick
npx duskfleet budgets                                    # monthly budgets with this month's spend and state
npx duskfleet budgets set project my-app --amount 50 [--warn 80] [--no-hard-stop] [--unpriced count|allow]   # or: global | agent <id>
npx duskfleet budgets delete <budget id>
npx duskfleet dashboard [--port 4777] [--no-open] [--no-install]   # install @duskfleet/web on demand, start it (see dashboard.md)
npx duskfleet serve                                      # long-running scheduler process
duskfleet install-service [--print] [--no-keep-awake]    # global install only: register `serve` with launchd / systemd --user / Task Scheduler
duskfleet uninstall-service
npx duskfleet mcp register --target claude-desktop --dry-run   # or claude-code, copilot, codex; preview, then --yes to apply (see mcp-server.md)
npx duskfleet mcp status                                 # which MCP hosts have a duskfleet entry, which database each opens; no config needed
npx duskfleet tools                                      # the MCP tool catalogue
npx duskfleet --help                                     # the usage (also -h); no config needed
npx duskfleet run --help                                 # one command's usage, options, example and doc link (any command)
npx duskfleet --version                                  # the package version (also -v); duskfleet-mcp --version too
```

`run --project` takes a registered project id or a path. A relative path (`.`, `../app`,
`./scratch`, or a bare name that is a directory where you are and not a registered id) is resolved
from the shell's directory, and the run records the absolute path; `~` is expanded. Only the CLI
does this: the MCP tools (`run_agent`'s `project_path`) and schedules have no meaningful working
directory and keep requiring an absolute path or a registered id.

`install-service` refuses to run from npx's temporary cache (npm can evict it, and the service
would point at a file that is gone): install the package globally first, `npm i -g duskfleet`,
then `duskfleet install-service`. In a clone, `npm run cli -- install-service` registers the
clone's build ([Schedules](schedules.md#who-ticks)).

On macOS `install-service` keeps the Mac awake by default (`--keep-awake`): the launchd unit runs
`serve` under `caffeinate -i -s`, which blocks idle sleep, and system sleep while on AC power
only (on battery the Mac may still sleep). `--no-keep-awake` renders the unit without
`caffeinate`. On Linux and Windows the flag changes nothing; `install-service` prints how to
disable sleep there. `doctor` reports it on macOS (`keep awake`; `scheduler.keepAwake` in `--json`).

`duskfleet` with no arguments prints the usage on stderr and exits 2; `--help` prints it on
stdout and exits 0. Both end with `First time here? Run: npx duskfleet init`.

Every command answers `--help` (or `-h`) with its own usage: one block with the options, an
example and the link to its doc page, on stdout with exit 0, with or without a config
(`duskfleet run --help`, `duskfleet agents create --help`). A `--help` after `--` is part of the
prompt, not a flag. A wrong invocation is named before any config is loaded, on stderr with exit 2:
an unknown command prints `unknown command: <name>` and the list of commands; a missing argument
prints what is missing (`error: run needs a prompt after --: ...`, `error: run-info needs a run id`)
followed by that command's usage.

Only commands that need the config report a missing one (`init`, `tools`, `mcp status`,
`uninstall-service` and every `--help` work without). That error ends with the same init hint
(no config means no `duskfleet.yaml` in the directory the lookup picked:
`DUSKFLEET_CONFIG`, a `config/` above the CLI, else the user-level directory; see
[where config and data live](configuration.md#where-config-and-data-live)). `--version` prints the version of the installed
`duskfleet` package and needs neither a config nor Node 24.

### Output

Human-readable by default, `--json` for scripts, logs on stderr. `run`, `runs`, `run-info`,
`agents`, `agents create`, `projects`, `schedules`, `schedules run-now`, `budgets`, `budgets set`,
`budgets delete`, `doctor`, `install-service`, `uninstall-service` and `mcp status` print a human
view on stdout: tables that fit the terminal (`COLUMNS`, else
its width, else 100 columns; two spaces between columns, numbers right-aligned, the least useful
columns dropped first, one flexible column cut with `…`), `└` lines under a row that needs a
look, aligned key blocks, and a dim `json: add --json` last line. A status is a glyph and a word:
`● running`, `✓ completed`, `! needs review`, `✗ failed`, `– cancelled`, `‖ paused`. Colour is
chosen to read on a dark and a light terminal: the glyph is coloured, the word stays in the
terminal's default colour (`needs review` bold), only `failed` / errors colour the word (bright
red, bold); ids and commands to copy are magenta, paths never coloured, dim is decoration only.
Colour follows Node's rules for the stream: only on a terminal, never in a pipe
(`duskfleet runs | cat`) or under `NO_COLOR`, always under `FORCE_COLOR`; without colour the
glyphs, words and columns are the same. `--json`, anywhere before a `--` and on any command,
prints exactly the JSON these commands printed before (`tools` and `repair-subagents` print JSON
either way for now; `install-service --print` prints the raw unit). `mcp status` shows the names
of an entry's env keys, never their values; `--json` prints the entry as the host's config holds it
(Copilot CLI and Codex CLI: as their `mcp list --json` reports it), plus `configDir`, `dataDir` and
`sameData` (false = that host opens another database than this install; `doctor` warns too).
Scripts, git hooks and CI should always pass it:

```bash
duskfleet runs --json | jq '.[0].status'
duskfleet run --project my-app --agent fixer --json -- "Fix the failing test" | jq .id
duskfleet schedules --json | jq '.schedules[] | select(.enabled == false) | .name'
```

What the list commands show:

- `runs`: ID (the first 8 characters; `run-info` takes any unique prefix), STATUS, AGENT, PROJECT,
  MODEL, AGE, DURATION, COST, TOOLS. Narrower than 100 columns drops TOOLS, then PROJECT, then
  MODEL. A run that needs review gets a `└` line with its reasons and denied tools, a failed one
  its error family and the fix. Then the total, the count and the filter.
- `agents`: id, kind (`own` / `link`), source (`builtin` / `user`), model (`default` = the Claude
  Code default, `agent` = a link that uses its project agent's model), bound project (`none`),
  budget and timeout per run, description. With no agent: `no agents yet` and the `agents create`
  command (with `--json`: `[]`, the hint on stderr). That command, here and in `doctor`, is Claude
  Code's (`--model haiku`) when Claude Code is found, else `--harness <name>` of the first agent
  CLI found, with no Claude model.
- `projects`: the `allowed_project_roots` in the header (`any directory` when there are none),
  then id, path (home as `~`) and the agents bound to each project (`+n` when they do not fit).
- `schedules`: the scheduler first (enabled or disabled, whether a process ticks, its holder and
  when its lease ends, a `pause_scheduler` pause in force) and the time zone, then name, agent,
  cron, state (`✓ on` / `‖ paused`, with a `└` line giving the reason: the auto-pause streak,
  the spent monthly budget, or `paused by hand`), next fire, last outcome,
  how the last run ended and its cost (`!` = needs review), fires / skips. Narrower than 100
  columns drops FIRE/SKIP, then CRON, then LAST RUN.
- `budgets`: the month and the unpriced policy, then scope, spent (counted = recorded spend plus
  the stand-ins of unpriced and running runs), limit, used, a 10-cell meter, state (`✓ ok` /
  `! warning` / `✗ stopped`), warn percent and hard stop; the stand-ins go on a `└` line (over
  only by running runs: new runs are refused, schedules are not paused). The budget id that
  `budgets delete` takes is in `budgets --json`.
- `doctor`: `doctor · n warnings · n errors`, then one line per check (node, claude, PATH, config,
  data, agents, scheduler, schedules, unpriced runs, orphans, link tools when there are link
  agents, probe) with its advice indented
  under it. A missing `claude` binary is the only error.

Logs go to stderr, so stdout stays the command's output. A one-shot command logs warnings and
errors only; `--verbose`, anywhere before a `--`, brings the info lines back (config loaded,
executor ready, `storage: applied N migrations (M → N)` after an upgrade). `serve` and the MCP
server keep info: their log is the record. `DUSKFLEET_LOG_LEVEL=debug|info|warn|error` overrides
both defaults and `--verbose`
([environment variables](configuration.md#environment-variables)).

## init

`init` prepares a first configuration. Each step prints its result; a config that cannot be
written or loaded stops with the fix and exit 1:

1. **Node**: the version (Node 24+ is checked before any command runs).
2. **Agent CLIs**: one line per CLI Duskfleet has a [harness](harnesses.md) for (Claude Code,
   GitHub Copilot CLI, Codex CLI), found or not, with its version and binary (same lookup as
   runs: `CLAUDE_BIN`, `claude.binary`, `PATH`, `~/.local/bin/claude`; `COPILOT_BIN` /
   `copilot.binary` / `PATH`; `CODEX_BIN` / `codex.binary` / `PATH`), and the login where a
   verified command exists:

   | CLI | Login check | Usable when |
   |---|---|---|
   | Claude Code | `claude auth status --json` | found, starts, logged in |
   | Codex CLI | `codex login status` (`Logged in using ChatGPT` on codex-cli 0.167.1); any other answer is reported as `login not checked`, never as logged out | found, starts |
   | GitHub Copilot CLI | none verified yet: `login not checked` | found, starts |

   **Any one usable CLI is enough**: the step names the missing ones as optional
   (`Optional, not installed: ...`), not as a failure. None usable does **not** stop `init`
   either: the problem is printed here, the config is written anyway, the fix is repeated after
   the summary (`Claude Code is not logged in: run claude auth login, then check it with:
   duskfleet doctor --probe`, or how to install one) and the exit code is 0. While a CLI is
   installed but not usable (logged out), `doctor`, `agents`, `projects`, `runs`, `schedules`,
   `budgets`, `agents create` and the dashboard work; `run`, `serve` and scheduled runs fail (a
   logged-out Claude with `auth_required` and the same fix, `errorCode`,
   [what a run records](#what-a-run-records)). With no agent CLI installed at all, only `init`,
   `mcp register --target claude-desktop` and the dashboard work; every other command stops
   with the Claude Code lookup error until one is installed.
   With Claude Code missing but another CLI present, every command starts and agents on that
   CLI run; a Claude Code agent is refused as an unregistered harness. When you named a Claude
   Code binary (`claude.binary` or `CLAUDE_BIN`) and the lookup still finds none, that is a
   misconfiguration, not a missing CLI: every command stops with the lookup error, whatever other
   CLI is installed.
3. **Config and data**: creates the user-level config directory with a starter `duskfleet.yaml`
   and the data directory ([where config and data live](configuration.md#where-config-and-data-live)).
   A config that already exists (user-level, a checkout's `config/`, or `DUSKFLEET_CONFIG`) is
   reported and left untouched, so running `init` twice is safe. `DUSKFLEET_CONFIG` pointing at
   a directory without `duskfleet.yaml` is an error: `init` writes only the user-level directory.
4. **MCP registration** (optional): on a terminal it asks `Register the MCP server?
   [claude-code/claude-desktop/skip]` (the hosts `mcp register` supports) and then does what
   `mcp register --target ... --yes` does (preview, backup of an existing file, write; see
   [MCP server](mcp-server.md)). A failed registration (for example `claude-code` without the
   Claude Code CLI) is reported, repeated after the summary with the command to retry, and
   does not stop `init`.
   Then, on a terminal only, it offers the [guided first run](#guided-first-run) on one of the
   usable CLIs (a real run, its cost stated first; the answer defaults to no).
5. What was created, where, and the next commands: `doctor`, `agents create`, `run` (with
   `--harness <name>`: the CLI given to `init --harness` when it is usable, else none for Claude
   Code, else the first usable CLI). Duskfleet ships no agent; the only one
   `init` can create is `first-run`, and only when you accept the guided first run.

`init --yes` asks nothing: steps 1-3 and the summary, step 4 only with `--mcp <host>`
(`claude-code`, `claude-desktop`, `copilot` or `codex`, the targets of `mcp register`); without
`--mcp` it never writes a host's config. `--harness
claude|copilot|codex|cursor` picks the guided first run's CLI without asking. It too succeeds
without a login, so a script can prepare a machine before anyone logs in; a config that
cannot be written or loaded exits non-zero at once. A failed `--mcp` registration (or a
target picked at the prompt) does not stop `init`: it is printed on stderr, the first run and the
summary still follow, the failure is repeated after the summary, and `init` exits 1 so a script
sees that nothing was registered. A skipped or declined registration exits 0. On something that is not a terminal (a script) without `--yes`, step 4 is
skipped.

## Guided first run

The last, optional step of an interactive `init` (never under `--yes`, and skipped with one line
when step 2 found no usable agent CLI), and `run --first` to repeat it at any time
(same code). **It is a real run**, and it says what it costs in the CLI's own terms before you
answer:

```text
Try a first run on a project of yours? It creates a read-only "first-run" agent, runs it with haiku and costs cents. [y/N]
```

| CLI | Cost stated |
|---|---|
| Claude Code (`claude`) | one run on haiku, usually a few cents |
| GitHub Copilot CLI (`copilot`) | a premium request of your Copilot plan (its default model); no dollar cost is reported |
| Codex CLI (`codex`) | your Codex subscription's usage (its default model); no dollar cost is reported |
| Cursor Agent CLI (`cursor`) | your Cursor plan's usage (its default model); no dollar cost is reported |

The CLI is Claude Code when it is usable, else the first usable one in that order. With several
usable, a terminal asks `Run it on which agent CLI? [claude/codex] (default claude)` after `y`
(and restates the cost when the answer changes the CLI); `--harness <name>` (`init` or `run
--first`) picks it without asking, and a CLI that is not usable here is refused with its step-2
line, before anything is written.

On `y` it asks for the absolute path of a project directory (`run --first --project <path>`
skips that question), then:

1. Checks the path like every run does: absolute, an existing directory, not `/` or your home,
   and inside `allowed_project_roots` when that list is set
   ([configuration](configuration.md)). A path outside it is refused with the file to edit;
   nothing is created.
2. Registers the directory in the private project registry (`data/projects.yaml`), unless it
   is already a project (also when registered through a symlink).
3. Creates the agent `first-run` through the same path as `agents create` (own, `model: haiku`,
   `permission_mode: dontAsk`, `allowed_tools: [Read, Grep, Glob]`, `disallowed_tools: [Edit,
   Write, NotebookEdit]`, budget $0.25, 5 minutes; system prompt "You describe projects. You
   never change files."). When `first-run` already exists it is used only if it keeps the
   step's promise: `permission_mode: dontAsk`, Edit, Write and NotebookEdit disallowed, no
   write, Bash or MCP tool allowed, `inherit_mcp` off, a budget of at most $0.25, and no binding
   to another project. Otherwise the step stops before registering anything and names what
   to change. A `first-run` file that does not load (a skipped agent, `duskfleet agents` lists
   it) is never written over: the step stops the same way and names the file. On the other CLIs the agent has only fields that CLI honours: Copilot gets
   `harness: copilot`, no model, no budget, `allowed_tools: [read]`, `disallowed_tools: [write,
   shell]`; Codex gets `harness: codex`, no model, no budget, no tool rules, and `dontAsk` (its
   read-only sandbox). Without `--harness`, an existing `first-run` whose CLI is usable here
   keeps its harness (the step asks no CLI question); an existing `first-run` on another harness
   than the one `--harness` names is refused.
4. Runs it (with `--model haiku` on Claude Code, the CLI's default model elsewhere) and the
   prompt `Describe this project in three sentences. Do not
   change any file.`, waits, and prints the status, the duration, the tokens, the cost (or API
   value on a subscription; "no cost in dollars reported" on Copilot and Codex), what the agent said, and `duskfleet run-info <run id>` /
   `duskfleet dashboard` to see more. A run that needs review gets one line saying why, with a
   link to [the dashboard page](dashboard.md). When the run is refused before it starts (agent
   or project busy, a daily cap, a spent monthly budget), the step prints the reason, runs
   nothing and goes on to step 5.
5. When step 3 created the agent, asks `Keep the first-run agent? [Y/n]`. `n` deletes
   `data/agents/first-run.md` (the same rule as `delete_agent`: user files only); the run keeps
   its agent id either way. An agent that existed before is never offered for deletion.

`run --first` exits 0 when the run completed, 1 when the path or the run was refused or the run did not
complete. It takes no `--agent`, `--model` or prompt: those are fixed; only `--project` and
`--harness`. A relative `--project` is refused: give the absolute path, as `pwd` prints it in the
project folder. With `--json`, stdout holds only the ended run's record (the same JSON as `run
--json`); the step's lines, the summary and the questions go to stderr. A refusal before the run
prints no JSON.

## First run

Duskfleet ships no starter agent and `default_agent` is `null`, so a run needs `--agent`. The
README Quick start creates one, then runs it:

```bash
npx duskfleet init
npx duskfleet doctor
npx duskfleet agents create fixer --model haiku -- "You fix the failing test in this project. Run the tests, read the failure, change the minimum code, run them again. No git, no installs."
npx duskfleet run --project /abs/path/to/scratch-project --agent fixer -- "Fix the failing test"
```

From there to a schedule, the dashboard and the service, step by step:
[Your first scheduled run](quickstart.md).

A run with no agent, when none exists, fails with
`Known agents: (none: no agent file in <config>/agents or <user agents dir>; create one with "agents create <id>")`.

## What run prints

On stderr, the run id and its log as it starts. On stdout, once it ends, one header line
(`run <id> <glyph status> · <duration> · <cost>`, an estimated cost marked `~`, an unpriced one
its tokens in + out, `4.0k tk`, or `?` when none were recorded); when the run did not end clean (failed, timed out, cancelled, or completed but
[needs review](dashboard.md#needs-review)), three lines follow: the cause in one line, the fix when
there is one, and where to look next; then the log path. A run against a Claude that is not
logged in:

```text
run 7f3c9a2e-... failed (non-zero exit code) · 1.2s
cause: Claude is not logged in: Not logged in · Please run /login
fix: Claude Code is not authenticated: run "claude" in a terminal and log in (or check ANTHROPIC_API_KEY)
more: duskfleet run-info 7f3c9a2e-...
log: <data>/logs/7f3c9a2e-....jsonl
```

The fix lines come from one table in core (`FAILURE_FIXES` per error code, `REVIEW_REASON_FIXES`
per review reason, plus a `claude` binary that was not found), the same one `doctor --probe`
uses for its advice. A line that names the CLI (not logged in, unknown model, non-zero exit,
binary not found) names the run's own harness: a Cursor run without a login gets
`Cursor Agent CLI is not authenticated: run "cursor-agent login" ...`, never a Claude Code hint.
Each harness's error patterns and fix texts live in one file of core
(`execution/harness-failures.ts`); a harness's own patterns are tried first, then Claude Code's
generic ones (not logged in, invalid API key, expired token, unknown model) as a fallback. A
binary not found is only the executor's own spawn error, never a `spawn ... ENOENT` of a tool the
CLI ran. A permission denial names the denied tools. The exit code is 0 for
`completed`, 1 otherwise.

Ctrl-C (or SIGTERM, or SIGHUP when the terminal closes) while `run` waits cancels the run: the
agent CLI gets SIGTERM, then SIGKILL after the grace period, `run` waits for it to be gone, prints
the record as usual (status `cancelled`, with whatever cost it reported) and exits with the
signal's code (130 for Ctrl-C, 143 for SIGTERM, 129 for SIGHUP). A second Ctrl-C does not cut
that short. A signal while the run is still starting cancels it as soon as it has started.
`run --first` (and the first run of `init`) cancels the same way, then asks nothing: the
`first-run` agent is kept, and the exit code is the signal's.

`run --json` prints the run record as JSON on stdout for scripts, and the status / cause / fix /
more block on stderr as before. The record leaves out `command.argv` (the full spawned command
line, system prompt included) and `rawResultJson`; `run --full` (it implies `--json`) prints the
full record, the same as `run-info <run_id> --json`. `title` is what `--title` gave (null without it); `runs` and `run-info` also
print `label`, the title or else the first prompt line, the same label the MCP tools return.

## agents create

`agents create <id> [flags] -- "<system prompt>"` writes an **own** agent (the prompt is its
persona) to `user_agents_dir` (`agents/<id>.md` in the data directory; `data/agents/<id>.md` in a
clone), the same file and the same checks as the
MCP tool `create_agent`: the spec is validated before anything is written, home directory paths
and secret-looking values are refused in every field, and the file is removed again if the
config no longer loads. An existing id is refused unless `--force` is given. For a **link**
agent use `create_agent` over MCP ([Agents](agents.md)).

The defaults follow `--harness` (Claude Code when omitted), and each harness gets only fields
it can honour, so `agents create fixer --harness codex -- "<prompt>"` works without more flags.
A flag the harness cannot honour is refused by name (`max_budget_usd is not supported by
harness codex`), as for `create_agent`; see [Harnesses](harnesses.md).

| Flag | Frontmatter field | Default when omitted |
|---|---|---|
| `--harness <name>` | `harness` | `claude`; or `copilot`, `codex`, `cursor` (written only when not `claude`) |
| `--model <m>` | `model` | none: the CLI's default, which can be the most expensive model |
| `--effort <level>` | `effort` | none: the CLI's default (`low`, `medium`, `high`, `xhigh` or `max`) |
| `--budget <usd>` | `max_budget_usd` | `0.5` on Claude Code; none on Copilot, Codex and Cursor (refused there: no dollar cap) |
| `--permission-mode <mode>` | `permission_mode` | `dontAsk` (`bypassPermissions` is refused, as in `create_agent`); Codex: `acceptEdits`, its workspace-write sandbox (network off); Cursor: `dontAsk`, so `Write(**)` is denied and the agent reads only |
| `--allowed-tools <a,b>` | `allowed_tools` | Claude Code: `Read`, `Grep`, `Glob`, `Edit`, `Write` and `Bash(...)` for `npm test`, `npm run test`, `npx vitest`, `npx jest`, `pytest`, `python -m pytest`, `cargo test`, `go test`, `make test`. Copilot, in its own rules: `read`, `write`, `shell(npm test)`, `shell(npx vitest)`, `shell(npx jest)`, `shell(pytest)`, `shell(cargo test)`, `shell(go test)`, `shell(make test)` (no `npm run`: Copilot matches the first subcommand only, so it would allow every script). Codex: none (it takes no tool rules). Cursor: none (a shell command without a rule is rejected; only a bare command name such as `Shell(git)` was verified as a rule, so add your own) |
| `--disallowed-tools <a,b>` | `disallowed_tools` | none |
| `--timeout <minutes>` | `timeout_minutes` | `10` |
| `--description <text>` | `description` | empty |
| `--prompt-file <file>` | body (system prompt) | instead of the text after `--` |
| `--colour <name>` | none: stored in the database | a colour no other agent of its project uses ([colours](agents.md#colours)); a name outside the palette is refused |
| `--force` | | overwrite an agent with the same id (a builtin id becomes a user override) |

Both tool flags split on commas outside parentheses and braces, so `Bash(git log --format=%h,%s:*)`
or `Edit(src/**/*.{ts,tsx})` stays one rule; an entry whose parentheses or braces are unbalanced is
refused by name before any file is written.

It prints the agent it wrote (and a line when it replaced one with the same id) and, on stderr, the
file and the next command; with `--json`, stdout is `{ created, overrode, agent }`.

## doctor, logs and diffs

`doctor` prints a report in sections: **Claude** (binary, version, node; a binary that cannot be
run shows its error), **Paths** (config and data directories with where each came from, the config
lookup candidates, a note when `PATH` was defaulted), **Agents** (count, ids, agents with more than
one schedule), **Scheduler** (enabled, who ticks, the service, keep-awake on macOS), **Budgets**
(only when runs without a cost count against one), **Orphans** and, with `--probe`, **Probe**.
Advice lines start with `!` and are painted as warnings. `doctor --json` prints the report as an
object, the keys named below; scripts read that form. The exit code is the same in both.

`doctor` prints where the config and data come from: `configDir` with `configSource` (`env` for
`DUSKFLEET_CONFIG`, `repo` for a `config/` found walking up from the CLI, `user` for the
user-level directory), `configLookup` (every candidate in precedence order, `null` when it does
not apply), and `dataDir` with `dataSource` (`env` for `DUSKFLEET_DATA`, `config` for `data_dir`
or the `../data` next to a repo config, `user` for the user-level data directory). The rules are
in [Configuration](configuration.md#where-config-and-data-live).

`doctor` also prints the effective `path` used to find `claude` and passed to runs; `pathDefaulted`
is true on macOS when the inherited `PATH` was missing or minimal (a GUI-launched host) and the usual
install directories were put in front ([Troubleshooting](troubleshooting.md)).

`doctor` also reports the scheduler: whether something is ticking, which kind of process holds
the lease (`serve`, `mcp`, `cli`) and whether the service is installed and running. See
[Schedules](schedules.md#who-ticks) for the service.

`doctor` also checks every link agent's `allowed_tools` against the `tools:` of its project
agent (`link tools`, shown only when there are link agents): one advice line per link with entries
the project agent does not declare, which its runs will not have. `linkTools` in `--json` holds
`checked` (the link ids) and `gaps` (`agentId`, `projectAgentFile`, `missing`, `skipped` when the
project agent's frontmatter does not parse, `advice`). Advice only; see
[Agents](agents.md#reusing-agents-a-project-already-defines).

Like every CLI command, `doctor` starts with the orphan sweep: `running` rows, and `pending`
rows never spawned, whose owning process on this host is gone are marked failed as orphaned.
`orphans.recovered` lists the rows this sweep failed (`id`, `agentId`, `was`: `running` or
`pending`, `owner`, `createdAt`), so rows a previous build left stuck show up once; an empty list
means nothing was stuck ([Troubleshooting](troubleshooting.md#runs)).

> [!NOTE]
> On Windows the CLI and `install-service` (Task Scheduler) are **experimental**: implemented,
> not run by the maintainers ([platform support](../README.md#platform-support)). The service
> logs to `data/logs/serve.log` and keeps its task XML under `%LOCALAPPDATA%\Duskfleet`; the
> [Windows test plan](windows-test-plan.md) lists what to check.

`doctor --probe` adds a live check that `claude --version` cannot do: one minimal real run
(`--model haiku`, a few cents at most, capped by `--max-budget-usd 0.05`; the command says so on
stderr before spending). It runs in an empty temporary directory with the same unattended
envelope as every run (`setting_sources`, strict MCP, no permission prompts, no tools allowed)
and a timeout of `claude.default_timeout_minutes`, at most 2 minutes. It records no run. The
`probe` field reports the outcome, cost and an `advice` line: not logged in (expired auth), no
result before the timeout (a hook or prompt blocking the headless child), or a process that kept
running after its result (a user-level Stop hook). When `claude --version` already failed the
probe is not attempted (outcome `skipped`, nothing spent); a local error before the run (for
example no writable temp directory) gives outcome `error`. `doctor` exits 1 when the probe fails. Ctrl-C (or SIGTERM) during the
probe cancels the run, removes its temporary directory and exits 130 without a report.

Each run writes a raw event log to `data/logs/<run_id>.jsonl` and a structured row to SQLite.
In a git checkout it also writes the patch of what it changed to `data/logs/<run_id>.diff`;
`run-info` shows the summary as `diff` (base commit, files with lines added / deleted), the
same field as `get_run` ([how it works](how-it-works.md#what-gets-recorded)). The diff is what
the run did, not the state of the checkout: changes already there before the run and left as
they were are not shown (Diff says how many), and the worktrees the run created or moved are
listed under their path, with their files and commit count (a worktree it removed shows as its
branch). It is not a record of other processes: a worktree another agent used at the same time
in the same repository would be listed too. The PRs a run opened (its `gh pr create` output)
are listed under Artifacts, `artifacts` in `--json`, the same field as `get_run`.

## Firing an agent from a script or a git hook

`run` waits for the run to end: the run's stream-json is read by the process that spawned it, and
the run lives only as long as that process (stopping it cancels the run, see
[What run prints](#what-run-prints)). (`run --no-wait` was removed for that reason: the
CLI's exit stopped the run it had just started; it is now a usage error pointing here.)

For a hook or any script that must return at once, trigger a schedule instead:

```bash
duskfleet schedules run-now "pr review"
```

This only stamps `run_requested_at` on the schedule row (the same thing the dashboard's **Run
now** does); the process holding the scheduler lease, normally the
[service](schedules.md#who-ticks), fires it on its next tick (≤ `tick_seconds`), even when the
schedule is paused, with the usual busy rules. Nothing is spawned by the hook itself. It prints
one line saying who fires it and within how long (or that nothing is ticking); while the whole
scheduler is paused (`pause_scheduler`) it names the pause and its end instead, since the request
waits for the first tick after it; with `--json`
stdout is the schedule row and that line goes to stderr. A
`pre-push` hook that asks for a PR review after every push looks like this (`.git/hooks/pre-push`,
executable; `.git/` is never versioned):

```sh
#!/bin/sh
# Ask Duskfleet to review the PR of the branch being pushed. The run starts on the
# service's next tick, i.e. after this push has landed. Pushes of main are skipped.
want=
while read -r _local_ref _local_sha remote_ref _remote_sha; do
  case "$remote_ref" in
    refs/heads/main) ;;
    *) want=1 ;;
  esac
done
[ -n "$want" ] || exit 0
root="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)"
node "$root/packages/mcp/dist/cli.js" schedules run-now "pr review" >/dev/null 2>&1 || true
exit 0
```

`--git-common-dir` resolves the main checkout from a worktree too; `|| true` keeps a stopped
service or a missing build from blocking the push. The schedule itself is an ordinary paused or
enabled schedule whose agent reviews "the oldest open PR without a verdict", so a push of a
branch without a PR costs one short "nothing to review" run.

Real runs cost money. When trying things out, pass `--model haiku`: an agent without an
explicit model uses the Claude Code default.

## What a run records

`id`, `agentId`, `projectPath`, `prompt`, `modelRequested`/`modelUsed`, `effort` (the agent's
`effort:` as passed to the CLI; null when none was passed and for runs before migration 34), `status`
(`pending → running → completed | failed | cancelled | timed_out`), timestamps and duration,
`claudeSessionId`, `permissionMode`, the exact `command` (binary, argv, cwd; the prompt is sent on stdin, so it is not in argv), `exitCode`,
`terminationReason`, `error`, `resultText`, `numTurns`, `toolCalls`, input/output/cache tokens,
`usageByModel` (the same tokens per model id), `costUsd`, `billingType`, `permissionDenials`, `deniedTools`, `mcp` (mounted, used, allow-listed but missing),
`humanIntervention`, `contextExhausted`, `errorCode`/`errorFamily`/`errorDetail`, `scheduleId`, `logPath`, `lastEventAt` (when the run last produced output, refreshed at most every 15 s; the dashboard's silent-run flag), `phases` (the main pass and,
after a budget exhaustion, the [wrap-up pass](agents.md#budget-reserve-and-wrap-up-pass)), `resumedFromRunId` (the run whose session it resumed, see [resume once](schedules.md#resume-once-on-failure)),
`agentHash` and `claudeCodeVersion` (the eval bundle, below).

The eval bundle says exactly what ran, so runs can be compared like with like: `modelUsed`, `agentHash`
and `claudeCodeVersion`. `agentHash` is a 12-character hash taken when the run starts: the agent's
loaded spec (every frontmatter field and the system prompt, not the file's location) and, for a
[link](agents.md) agent, the content of the project's `.claude/agents/<claude_agent>.md`. Two runs
with the same hash ran the same agent; editing either file changes it. `claudeCodeVersion` comes
from the child's `init` line. Both are null for runs recorded before they existed.

Token totals come from the result line's `modelUsage`, summed over every model, so they include
the tokens of subagents; the result's own `usage` counts the main session only and is used just
when `modelUsage` is missing (then `usageByModel` is null). `modelUsed` is `mixed` when tokens were
spent on more than one model (a subagent on another model), otherwise the model that ran.
With a wrap-up pass the totals and `usageByModel` cover both passes; a pass without `modelUsage`
counts under its own model, and when that is unknown `usageByModel` is null rather than partial.
The dashboard's per-model breakdown counts a `mixed` run under the model it requested.

`billingType` is set when the run spawns: `api` when the child's environment has an
`ANTHROPIC_API_KEY` (Claude Code bills that key per token), `subscription` otherwise (`costUsd`
is then what Claude Code reports, not what you are billed). It is null for runs recorded before it
existed. The dashboard marks subscription costs "reported, not billed".

A cost is named after what it is, never after a setting. `runs`, `run-info`, `list_runs` and
`get_run` add `costLabel` to each run: `Cost` when it is billed (`billingType: api`), `API value`
otherwise (a subscription run, or one recorded before `billingType` existed). `list_runs` also
returns `cost`, the listed runs summed by billing type (`apiUsd` billed, `subscriptionUsd` the API
value of subscription usage) with the wording to show: `heading` is `Spent` when every run is
billed, `Usage (API value)` when none is (`note`: included in your Claude subscription), `Spent and
usage` when both kinds are listed. `runs --json` prints the same total as one line on stderr
(stdout stays the JSON array), for example `Usage (API value): $3.2 over 20 runs, included in
your Claude subscription`. The human table ends with `total $x · ~ estimated · ? unpriced, not
in the total (n)`: in its COST column `$0.08` is reported, `~$0.21` estimated (an API value, not
billed), `<$0.01` (or `~<$0.01`) a run that cost something but less than a cent, and `?` unpriced
(ended without a cost). An unpriced run that recorded tokens (Codex, Cursor, Copilot) shows them
instead, in + out, as `4.0k tk`, and the footer then reads `tk unpriced, not in the total (n), tk =
tokens in + out`; `run-info` prints the full counts on a `tokens` line under Usage (`3,631 in · 325
out`, cache read and cache write when non-zero) for every run that recorded them. The total sums the real values and follows the same rule: `total <$0.01`
when the listed runs cost something but less than a cent together, `total $0.00` only when they
cost nothing (estimates are marked by `· ~ estimated`, not on the number). The same notation is
used for one run's cost in `run`, in the LAST RUN column of `schedules`, in the `doctor` probe,
and for a budget's counted spend and stand-ins in `budgets` and `doctor`; amounts you set (a
budget's limit, an agent's `max_budget_usd`) keep plain cents.

`contextExhausted` comes only from structured signals (termination reason, result subtype,
stop reason, or the error text of a failed run), never from scanning the result's prose.

`errorCode` says why a run failed, as a code a script can act on; `errorFamily` groups the codes
by what to do about them. Same rule as `contextExhausted`: structured fields and a failed run's
error text only (when Claude Code flagged its result as an error, or there was no result line;
a non-zero exit after a non-error result is not scanned). Never set on a cancelled or timed-out
run. Null when the failure matches no code, and for runs recorded before it existed.

| `errorCode` | `errorFamily` | From |
|---|---|---|
| `auth_required` | `setup` | the run's CLI says it has no login. Claude Code: "Not logged in", "Please run /login", invalid API key, expired OAuth token; Cursor: "Authentication required"; Copilot: "No authentication information found". `errorDetail.loginUrl` when the message gives a URL |
| `model_not_found` | `setup` | the run's CLI refuses the model. Claude Code: "issue with the selected model", a model that does not exist, `not_found_error` on a model; Codex: "model is not supported"; Cursor and Copilot: "Cannot use this model", Copilot also "Model ... is not available" |
| `max_turns_exhausted` | `limit` | result subtype or terminal reason `max_turns` (`error_max_turns`) |
| `provider_quota` | `limit` | usage limit reached / "hit your limit" / "hit your 5-hour limit"; `errorDetail.retryNotBefore` (ISO) from `limit reached\|<epoch>`, "resets at <ISO>" or "resets 3pm (Europe/London)" |
| `transient_upstream` | `transient` | API errors 429, 503, 529, `overloaded`, `rate_limit_error`: a later retry may work |
| `refusal` | `refusal` | `stop_reason: refusal`, the one code a completed (exit 0) run can carry |

`duskfleet runs` adds `needsReview` and `reviewReasons` per run (see
[dashboard](dashboard.md#needs-review)); `duskfleet schedules` adds `lastRun` per schedule.
