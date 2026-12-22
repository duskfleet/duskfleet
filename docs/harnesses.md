# Harness adapters: one run path, one adapter per agent CLI

A *harness* is an agent CLI that Duskfleet can spawn unattended. Claude Code (`claude`, the
default), GitHub Copilot CLI (`copilot`, [#446](https://github.com/duskfleet/duskfleet/issues/446))
Codex CLI (`codex`, [#50](https://github.com/duskfleet/duskfleet/issues/50)), Cursor Agent CLI
(`cursor`, [#467](https://github.com/duskfleet/duskfleet/issues/467), [below](#the-cursor-adapter)) and
Freehand (`freehand`, [#668](https://github.com/duskfleet/duskfleet/issues/668),
[below](#the-freehand-adapter)) ship. **Freehand is unfenced**: it has no permission system at all.

## The idea in one paragraph

Duskfleet has **one** run path. Everything that makes a run a Duskfleet run (schedule, guards,
budgets, status transitions, log, diff, timeline, needs-review) lives in that path and knows
nothing about any CLI. Each harness is an **adapter**: it turns a neutral request into that
CLI's command line, and that CLI's output stream into neutral events and one result. An agent
picks its harness with one frontmatter field, `harness:` (default `claude`; see
[Agents](agents.md#harness)).

One path per CLI was rejected: three copies of the guards, the budgets and the review rule would
drift, and every later fix would have to be made three times.

## The picture

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 420}}}%%
flowchart TB
    subgraph entry ["1 · Entry points"]
        chat["Chat host<br/>run_agent over MCP"]
        cli["CLI<br/>duskfleet run"]
        sched["Scheduler tick<br/>due cron"]
    end

    subgraph core ["2 · One run path: RunManager"]
        guards["Guards, daily caps, monthly budgets"]
        fit["Capability check<br/>does the agent fit its harness?"]
        life["Status transitions, log, diff, events, needs-review"]
    end

    registry["3 · Harness registry<br/>harness name to adapter"]

    subgraph adapters ["4 · Adapters, one per harness"]
        a1["Claude adapter<br/>shipped"]
        a2["Codex adapter<br/>shipped, issue 50"]
        a3["Copilot adapter<br/>shipped, issue 446"]
        a4["Cursor adapter<br/>shipped, issue 467"]
        a5["Freehand adapter<br/>shipped, issue 668, unfenced"]
    end

    subgraph clis ["5 · Agent CLIs, spawned in the project directory"]
        c1["claude -p<br/>stream-json"]
        c2["codex exec, prompt on stdin<br/>JSONL"]
        c3["copilot, prompt on stdin<br/>JSONL"]
        c4["cursor-agent -p, prompt on stdin<br/>stream-json"]
        c5["freehand -p -, prompt on stdin<br/>JSONL"]
    end

    store["SQLite and logs<br/>read by the dashboard, the CLI and the MCP tools"]

    chat --> guards
    cli --> guards
    sched --> guards
    guards --> fit
    fit --> registry
    registry --> a1
    registry --> a2
    registry --> a3
    registry --> a4
    registry --> a5
    a1 --> c1
    a2 --> c2
    a3 --> c3
    a4 --> c4
    a5 --> c5
    a1 --> life
    a2 --> life
    a3 --> life
    a4 --> life
    a5 --> life
    life --> store
```

Read it top to bottom. Boxes 1, 2, 3 and the store exist once. Only boxes 4 and 5 multiply.

## What an adapter is

An adapter implements the `Executor` interface of `packages/core/src/execution/types.ts`:
`harness` (the name agents select), `capabilities` (what it can honour), `binary`, `version()`,
`prepare()` (its own pre-flight checks, before the run row exists) and `execute()`. The adapters
are registered in a `HarnessRegistry` (`packages/core/src/execution/harness.ts`), built in
`packages/mcp/src/bootstrap.ts`; `RunManager` picks one per run from the agent's harness.

| An adapter owns | The run path keeps |
|---|---|
| Finding the binary and reading its version | Concurrency guards (agent, project, global cap) |
| Building the command line and the child's stdin | Daily caps and monthly budgets |
| Its pre-flight checks (Claude: `.claude/agents`, shadowed skills, required MCP servers) | The run row and every status transition |
| Parsing its output stream into neutral events | The JSONL log, its caps and its hash |
| Deciding how a run ends (result line, or inactivity timeout) | The diff of the run |
| Reporting usage, cost when the CLI gives one, denials, session id | The needs-review rule and its reasons |
| Its fixtures and its fake CLI for the tests | Scheduler outcomes, auto-pause, orphans |

The rule of thumb: if a line of code names a CLI flag, a folder such as `.claude/`, or an event
type of one stream, it belongs to an adapter. `RunManager` never contains
`if (harness === "codex")`.

## A run, step by step

```mermaid
sequenceDiagram
    participant C as Caller (tick, MCP, CLI)
    participant R as RunManager
    participant G as Registry
    participant A as Adapter
    participant X as Agent CLI
    participant D as SQLite and log

    C->>R: startRun(agent, project, prompt)
    R->>G: adapter for agent.harness
    G-->>R: adapter and its capabilities
    R->>R: capability check (refuse, naming the field)
    R->>R: guards, daily caps, budgets
    R->>A: prepare(request)
    A-->>R: ok and notes, or a refusal with the reason
    R->>D: run row with its harness, status pending
    R->>A: execute(request, onEvent)
    A->>X: spawn in the project directory
    R->>D: status running
    loop while the CLI runs
        X-->>A: one line of its stream
        A-->>R: neutral event (init, tool_use, text, subagent)
        R->>D: event row and log line
    end
    X-->>A: end of stream, exit code
    A-->>R: one result (outcome, usage, cost or none, denials)
    R->>D: diff, review reasons, final status
    R-->>C: the run
```

Nothing before `prepare` and nothing after the result depends on which CLI ran.

## Capabilities: refuse, never approximate

Agent frontmatter was designed around Claude Code: `permission_mode`, `allowed_tools`,
`inherit_mcp`, `claude_agent`, `skills`, `max_budget_usd`. Another CLI has some of these, a
different version of some, and none of others. Each adapter therefore **declares** what it can
honour, and one function in core (`assertAgentFitsHarness`) compares an agent with its harness,
at create / update time and again at start.

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 360}}}%%
flowchart TB
    start["Agent spec and the capabilities of its harness"]
    known{"Harness registered?"}
    each{"Every field the agent sets<br/>is a declared capability?"}
    prep{"Adapter prepare passes?<br/>project files, servers"}
    refuse1["Refused: unknown harness"]
    refuse2["Refused: the field is named<br/>example: allowed_tools is not supported by harness codex"]
    refuse3["Refused: the adapter's reason"]
    run["Run starts"]

    start --> known
    known -- no --> refuse1
    known -- yes --> each
    each -- no --> refuse2
    each -- yes --> prep
    prep -- no --> refuse3
    prep -- yes --> run
```

Why refusal and not translation: these agents run with nobody watching. An allow-list that an
adapter silently dropped, or mapped onto something wider, is a permission the owner never
granted. A refused agent costs one error message; a quietly widened one costs trust. Claude's
tool rules are never mapped onto Copilot's `--allow-tool`: Copilot matches a shell command by its
first subcommand only (`shell(gh pr)` covers `gh pr merge`), so `Bash(gh pr create:*)` has no
equivalent. A Copilot agent writes Copilot's own rules instead (`toolRule` below).

The capability set, as the adapters with a permission system declare it (Freehand, which has none,
is in [its own section](#the-freehand-adapter); it alone sets `unfenced`, which makes create / update
warn and `doctor` list its agents):

| Capability | Meaning | claude | codex | copilot | cursor |
|---|---|---|---|---|---|
| `toolAllowList` | `allowed_tools` / `disallowed_tools` are enforced | yes | no: Codex has a sandbox mode, no tool rules | yes, Copilot's own rules (`--allow-tool` / `--deny-tool`) | yes, Cursor's own rules, written into the run's `cli-config.json` |
| `toolRule` | which entries the CLI takes as written | any | | `shell`, `shell(<cmd>)`, `write`, `write(<path>)`, `read`, `read(<path>)`, `url(<domain>)`, `memory`; anything else refused by name | `Shell(<command>)`, `Read(<glob>)`, `Write(<glob>)`, `WebFetch(<domain>)`; Claude rules and `Mcp(...)` refused by name |
| `permissionModes` | `permission_mode` values it accepts | all (`bypassPermissions` still needs `claude.allow_bypass_permissions`) | `dontAsk` (`-s read-only`), `acceptEdits` (`-s workspace-write`); the network off in both unless `codex_network` | `dontAsk` (the rules only), `acceptEdits` (the rules plus `write`) | `dontAsk` (adds a `Write(**)` deny), `acceptEdits` (the edit tool writes in the project) |
| `networkModes` | modes under which `codex_network: true` is honoured | none: refused | `acceptEdits` only (`-c sandbox_workspace_write.network_access=true`, every host) | none: refused | none: refused |
| `resumeSession` | a session can be continued | yes | yes (`codex exec resume <thread_id>`, always with `-c sandbox_mode` from `permission_mode`) | yes (`--resume=<id>`) | yes (`--resume <id>`, after a check that the session exists) |
| `hardBudgetUsd` | the CLI stops at `max_budget_usd` | yes | no | no (its cap is in AI credits) | no |
| `reportsCostUsd` | the result carries a cost in dollars | yes | no (the stream has tokens only) | no (premium requests) | no (the stream has tokens only) |
| `subagents` | nested agents are reported as rows | yes | no | no (later issue) | yes (one row per `taskToolCall`) |
| `mcpInherit` | `inherit_mcp` gives the user's connectors | yes | no (`--ignore-user-config` drops the user's servers) | no (later issue) | no (every run denies `Mcp(*:*)`) |
| `projectAgents` | `link` agents (`project_agent`, older name `claude_agent`); a link elsewhere is refused with the remedy (`kind: "own"`, or `harness: claude`). The adapter's `prepare` checks the project agent exists, before the run is recorded | yes | no: no documented way to start a session as a project agent | yes (`copilot --agent <name>` in the project, 1.0.114) | no: its project agents only run as subagents called from the prompt |
| `projectAgentInstructions` | a link's body reaches the run next to the project agent; `false` = a link with a body is refused (`system_prompt` named) | yes (`--append-system-prompt`) | | no: nothing carries instructions next to `--agent` | |
| `projectAgentFolder` | where the harness's project agents live; the only folder any text names for it (`list_project_agents { harness }` reads it) | `.claude/agents/<name>.md` | `.codex/agents/<file>.toml` (`name` field) | `.github/agents/<name>.agent.md` | `.cursor/agents/<name>.md` |
| `addDirs` | `add_dirs` | yes | no (later issue: Codex's `--add-dir` makes a directory writable) | no: Copilot's `--add-dir` also trusts that directory's skills and agents | yes (`--add-dir`) |
| `skills`, `sandbox` | the fields of the same name | yes | no (Codex runs in its own sandbox, always) | no (later issues) | no |
| `effort` | `effort` | yes | yes (`-c model_reasoning_effort`) | yes (`--reasoning-effort`) | no |
| `accountHomeEnv` | an account's `home` (issue #481) | `CLAUDE_CONFIG_DIR` | `CODEX_HOME` | `COPILOT_HOME` | none: refused |
| `accountEnv` | an account's `env` names reach the run | yes | yes | yes | no: refused |
| `credentialOverrideEnv` | removed from a run with an account unless its `env` lists it | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` | `OPENAI_API_KEY`, `CODEX_API_KEY` | `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` | none |

What was verified for named accounts (2026-12-15, no model call): Claude Code 2.1.347 reads its
login from `CLAUDE_CONFIG_DIR` (`claude auth status --json` under an empty directory reports
`loggedIn: false` and that directory; the default one was unchanged). Logging a second real account
into a second directory was not verified. Copilot CLI 1.0.126 documents `COPILOT_HOME` (config and
signed-in accounts, default `~/.copilot`) and `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` as
tokens that take precedence over stored credentials (`copilot help environment`); a run under an
empty `COPILOT_HOME` used that directory, but a prompt under a second login was not tried (it spends
a premium request). Codex's `CODEX_HOME` is verified by the `codex-home-patch` fixture. Cursor's
accounts are the default login only: no mechanism was looked at.

A harness without `hardBudgetUsd` gets no `--max-budget-usd`-style cap and no wrap-up reserve,
and refuses a budget set for one run as well as the agent's own: a gate's `budget_usd`, a resume
budget (the agent's or the schedule's `resume_budget_usd`), with the field named, before
any row is written. A schedule's `gate.agent.budget_usd` and `resume_budget_usd` are refused
when the schedule is created or updated, as its `effort` is, never stored to fail on every tick. Its agents show no budget either: `maxBudgetUsd` and `wrapUpReserveUsd` are
null in `list_agents`, the run's `run started` log line prints `budgetUsd: null`, and the
dashboard's agent page reads "none". A harness without `resumeSession` refuses `on_failure: resume_once`, and a
continued run of it starts a fresh session with a note. A harness without `reportsCostUsd` never
stores a cost, whatever its adapter returns: every run of it is `unpriced`.

## Cost when the CLI gives no dollars

No new machinery: the existing "unknown costs fail closed" rule covers it
([Agents](agents.md#unknown-costs-fail-closed)).

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 360}}}%%
flowchart TB
    result["Result from the adapter"]
    has{"Cost in dollars reported?"}
    reported["cost_status reported or estimated<br/>counted at its value"]
    unpriced["cost_status unpriced<br/>cost stays empty"]
    budget["Monthly budget:<br/>an unpriced run counts as the cap it started with"]
    daily["max_daily_cost_usd:<br/>refused for the harness, it would read 0"]

    result --> has
    has -- yes --> reported
    has -- no --> unpriced
    unpriced --> budget
    unpriced --> daily
```

So a harness without dollar costs is safe by default, and expensive-looking: every run counts
as its full `max_budget_usd` (or `claude.default_max_budget_usd`). A unit other than dollars
(Copilot's premium requests) is a later issue, not part of the seam.

## What claude, codex and copilot look like through the seam

Cursor has its own table, in [The Cursor adapter](#the-cursor-adapter).

| | claude (shipped) | codex (shipped, #50) | copilot (shipped, #446) |
|---|---|---|---|
| Unattended command | `claude -p --output-format stream-json` | `codex exec --json --ignore-user-config --ignore-rules ... -`, prompt on stdin | `copilot --output-format json`, prompt on stdin |
| Stream | stream-json lines | JSONL events (`thread.started`, `item.started` / `item.completed`, `turn.completed` / `turn.failed`) | JSONL events (`session.start`, `assistant.message`, `tool.execution_start` / `_complete`) |
| End of run | a `result` line | `turn.completed` or `turn.failed`; none = failed; 30 min without output = timed out (backstop) | a `result` line (`exitCode`), also after SIGTERM; none = failed |
| Permissions | allow-list per tool, `--permission-prompts none` | sandbox mode (`read-only` / `workspace-write`), network off unless `codex_network: true` | deny by default in a non-interactive run, `--allow-tool` / `--deny-tool` rules verbatim; `--allow-all*` never |
| System prompt | `--append-system-prompt` | `-c developer_instructions="<TOML string>"` | a per-run agent file, `--add-dir <tmp> --agent duskfleet-agent` |
| Session id | chosen by Duskfleet (`--session-id`) | chosen by Codex (`thread.started`'s `thread_id`) | chosen by Duskfleet (`--session-id`) |
| Cost | dollars, reported or estimated | unpriced; tokens from `turn.completed.usage` | unpriced (premium requests); tokens from `--usage-output-file` |
| Auth | the user's Claude login or API key | the user's Codex login (`codex login`, `~/.codex/auth.json`) | the user's GitHub login (`gh` / `copilot login`) |
| `link` agents | yes | no | yes (`copilot --agent <name>`, 1.0.114) |

The Codex adapter (`core/src/execution/codex.ts`, parser `codex-jsonl.ts`) is registered the same
way: `CODEX_BIN`, then `codex.binary` in `duskfleet.yaml`, then `codex` on PATH (on Windows
`codex.exe`, then `codex.cmd`); `doctor` lists `codex not installed` otherwise. Its parser follows
real runs of codex-cli 0.167.1, kept as fixtures in `packages/mcp/test/fixtures/codex/` and
replayed by `fake-codex.js`. What it does and does not do:

- `--ignore-user-config` on every run: the user's `config.toml` (default model, `notify` program,
  trusted projects, MCP servers) never reaches a run. Authentication still comes from
  `CODEX_HOME` (default `~/.codex`), so no per-agent `CODEX_HOME` is created: the flag already
  gives the isolation that mattered, and session files stay in the user's store. An agent may
  still pass `CODEX_HOME` through `env_passthrough`.
- The project's `AGENTS.md` is Codex's own instruction file and is loaded, as `CLAUDE.md` is for
  Claude. The agent body goes in `developer_instructions`.
- `codex exec` checks that it runs inside a git repository (`--skip-git-repo-check` turns that
  off); Duskfleet never passes the flag, so keep a Codex agent's project a git repository (every
  fixture ran in one).
- A command the sandbox blocked is an ordinary failed command (`status: "failed"` and its own
  error text, exit 0): nothing in the stream names the sandbox, so it is not counted as a
  sandbox violation or a denial.
- The network is off (`-c sandbox_workspace_write.network_access=false`) unless the agent sets
  `codex_network: true` (#488): then `=true`, on fresh and resumed runs alike, with a note on the
  run. It is all or nothing: nothing in `codex exec --help` limits it to a list of hosts. Only
  with `acceptEdits`; a `dontAsk` agent with it is refused (what `read-only` plus network means in
  Codex was never checked). [Security](security.md#codex-agents-harness-codex) says what it grants.
- Sessions resume (`on_failure: resume_once`, a continued schedule, `run_agent { resume_run_id }`)
  with `codex exec resume ... <thread_id> -`. Resume has no `-s`; `-c sandbox_mode="<mode>"` decides
  the resumed turn's sandbox (verified by hand: a `workspace-write` session resumed as `read-only`
  cannot write), so it is passed on every resume, from the agent's `permission_mode` as it is now.
  `-m` is not passed on a resume (it was not part of the verified command), so the run records no
  model. A thread Codex no longer has (`no rollout found` on stderr) makes a continued run start
  fresh with a note, as for the other harnesses; a `resume_once` retry of it fails.
  `resume_budget_usd` stays refused (no dollar budget).
- `effort` is passed as written; a value the model does not know fails the run with Codex's own
  error.
- The stream names neither the model nor the CLI version. A run records the model it asked for
  (`-m`, from the run's or the agent's `model`; none when the agent leaves it to the CLI's default,
  and none on a resume), in its `init` event and on the row. The version is the CLI's own
  `codex --version` (`codex-cli 0.167.1` is recorded as `0.167.1`), asked when the run starts.

The Copilot adapter (`core/src/execution/copilot.ts`, parser `copilot-jsonl.ts`) is registered
only when its binary resolves: `COPILOT_BIN`, then `copilot.binary` in `duskfleet.yaml`, then
`copilot` on PATH (on Windows `copilot.exe`, then npm's `copilot.cmd` shim, which is spawned
through `cmd.exe` with every argument escaped, since Node refuses a batch file without a shell). Without one, `doctor` lists `copilot not installed` and an agent on it is
refused at run start. Its parser was written against real runs of Copilot CLI 1.0.112, kept as
fixtures in `packages/mcp/test/fixtures/copilot/` (their README lists what each run shows); the
tests replay them through `fake-copilot.js`.

Its `prepare` lists the configured MCP servers (`copilot mcp list --json`, in the project folder)
and disables each with `--disable-mcp-server`; a listing that fails refuses the run before its row
exists. Two things the Copilot adapter detects and refuses at run time rather than guessing: an
MCP server that loaded anyway (any `session.mcp_servers_loaded` entry not `disabled` ends the run
as failed, until `mcpInherit` exists), and an unknown session on `--resume` (stderr `No session,
task, or name matched`, `sessionNotFound`). A rate limit has no fixture yet, so it is not
classified as `provider_quota`.

## The Cursor adapter

The Cursor adapter (`core/src/execution/cursor.ts`, parser `cursor-stream.ts`, rules
`cursor-rules.ts`) is registered only when its binary resolves: `CURSOR_BIN`, then
`cursor.binary` in `duskfleet.yaml`, then `cursor-agent` on PATH; `doctor` lists
`cursor not installed` otherwise. `install-service` exports the binary it found as `CURSOR_BIN`
(its directory on the unit's `PATH`), so `serve` finds a `cursor-agent` outside the unit's `PATH`;
re-run it after installing the CLI. Its parser follows real runs of Cursor Agent CLI 2026.11.19 and
2026.11.22, kept as fixtures in `packages/mcp/test/fixtures/cursor/` (their README lists what each
run shows) and replayed by `fake-cursor.js`.

| | cursor |
|---|---|
| Unattended command | `cursor-agent -p --output-format stream-json --trust`, prompt on stdin; `--model`, `--resume <id>`, `--add-dir <dir>` |
| End of run | a `result` line (`is_error: true` = failed); none = failed (a kill, an unknown model, an untrusted folder); 30 min without output = timed out (backstop) |
| `toolAllowList`, `toolRule` | yes, Cursor's own rules written verbatim into the run's `cli-config.json`: `Shell(<command>)`, `Read(<glob>)`, `Write(<glob>)`, `WebFetch(<domain>)`; only the kind and the outer parentheses are checked, any non-empty argument (parentheses included, `Read(src/(app)/**)`) is left to the Cursor CLI. Claude rules and `Mcp(...)` are refused by name |
| `permissionModes` | `dontAsk` (adds a `Write(**)` deny: the edit tool cannot write) and `acceptEdits` (the edit tool writes in the project with no rule) |
| `resumeSession` | yes (`--resume <id>`, after a check that the session exists, see below) |
| `hardBudgetUsd`, `reportsCostUsd` | no: the stream reports tokens only, every run is `unpriced` |
| `subagents` | yes: one row per `taskToolCall` (type, prompt, final text, duration); the subagent's own steps are not in the stream |
| `mcpInherit` | no: every run denies `Mcp(*:*)` |
| `projectAgents` | no: `.cursor/agents/<name>.md` agents only run as subagents called from the prompt, no option starts the session as one |
| `addDirs` | yes (`--add-dir`) |
| `skills`, `effort`, `sandbox` | no (`--sandbox enabled` protected nothing observable in the fixtures) |
| System prompt | none in the CLI: the agent body is prepended to the task (below) |
| Session id | chosen by Cursor (`system/init`'s `session_id`) |
| Auth | the user's stored Cursor login (`HOME` is enough), or `CURSOR_API_KEY` through `env_passthrough` |

What it does and does not do:

- **Permissions live in a file, one directory per agent.** Cursor takes no permission flags: its
  rules are the `permissions` lists of `cli-config.json`. The adapter keeps one configuration
  directory per agent, `<data>/cursor/<agent id>/`, passed as `CURSOR_CONFIG_DIR`, and rewrites
  `permissions` there before every run (the CLI's own keys, such as its login block, are kept).
  Unchanged permissions leave the file alone; changed ones go to a temp file renamed over it, so
  a run never reads a half-written file. A run whose permissions differ from those of a live run of
  the same agent in the same Duskfleet process (the agent file was edited meanwhile) is refused
  rather than changing them under that run.
  The directory is never in the project, and it is stable because the CLI keeps its sessions in
  it: a session resumed from another directory starts empty, with no error.
- **Deny by default.** Without a rule, a shell command is rejected without a prompt
  (`result.rejected`), a write under `dontAsk` is `writePermissionDenied`, an MCP call is
  `permissionDenied`. Each one is a denial of the run (needs review), named in Cursor's own rule
  syntax (`Shell(git status --short .)`, `Write(<path>)`, `Mcp(<server>:<tool>)`), never the
  CLI's internal tool-call key. The fix line depends on the kind: a `Shell` denial needs a
  matching rule in `allowed_tools`; a `Write` denial comes from the `Write(**)` deny of `dontAsk`,
  which no allow rule lifts, so the fix is `permission_mode: acceptEdits` (or a task that does
  not write); MCP calls cannot be allowed (see below).
  Only these three kinds are named that way: a denial of any other kind (a read, a web fetch;
  no real run has shown one yet) keeps the CLI's key, such as `readToolCall`, and the fix line
  offers only the `Shell` rule for it.
  `--force` / `--yolo` are never passed.
- **No MCP.** `Mcp(*:*)` is denied in every run and `--approve-mcps` is never passed (it writes a
  lasting approval into the user's home). `inherit_mcp` is refused.
- **The body is user-turn text.** The CLI has no system prompt option, and neither an `AGENTS.md`
  under `--add-dir` nor a plugin rule was applied. So an own agent's body goes ahead of the task,
  each in its own marked block (`<duskfleet-agent-instructions>`, then `<duskfleet-task>`), so the
  run log shows which is which. This is weaker than a system prompt: the project's own
  `AGENTS.md`, `CLAUDE.md` and `.cursor/rules` still apply next to it. An empty body sends the task
  alone. The body is sent again on every resume, as the other harnesses pass their instructions
  again.
- **Resume is checked first.** An unknown `--resume` id is not an error for the CLI (it starts a
  fresh session under that id). The adapter looks for `<config dir>/chats/*/<session id>/` before
  spawning; without it nothing is spawned and the result says `sessionNotFound`, so a continued
  run starts fresh with a note, as for the other harnesses (a `resume_once` retry of it fails).
- **Final text and model.** `result.result` joins every assistant message with no separator, so
  the final text is the last `assistant` line. The run's model is the one asked for, else the
  display name `init` reports (`Auto`). The stream carries no CLI version: the run records the
  CLI's own `cursor-agent --version`, asked when the run starts.

## The Freehand adapter

The Freehand adapter (`core/src/execution/freehand.ts`, parser `freehand-jsonl.ts`, process cleanup
`process-tree.ts`) is registered only when its binary resolves: `FREEHAND_BIN`, then
`freehand.binary` in `duskfleet.yaml`, then `freehand` on PATH. It was verified on Freehand 0.1.6;
the captured runs are in `packages/mcp/test/fixtures/freehand/` and `fake-freehand.js` replays them.

**It is unfenced.** Freehand has one `bash` tool and no allow-list, read-only mode, sandbox or
approval prompt: a run can do anything the user who runs Duskfleet can. Duskfleet says so when the
agent is created or updated, in `doctor` and in a note on every run, and refuses the fields that
would promise less. Read [Security](security.md#freehand-agents-harness-freehand) before using it.

| | freehand |
|---|---|
| Unattended command | `freehand -p - --json`, prompt on stdin; `--model`, `--effort`, `--resume <id>` |
| `toolAllowList`, `sandbox` | no: refused by name |
| `permissionModes` | `acceptEdits` only; `dontAsk` and `plan` would promise a limit nothing enforces |
| `resumeSession` | yes, after a check that the session exists |
| `hardBudgetUsd` | no: `max_budget_usd` is refused, the run timeout is the only stop |
| `reportsCostUsd` | yes, Freehand's own price-table estimate; `0`, or a total that misses a call, is stored as unknown (`unpriced`), never as free |
| `effort` | yes |
| `subagents`, `mcpInherit`, `projectAgents`, `addDirs`, `skills` | no: refused by name (own agents only) |
| Accounts | the default login only |
| Session id | chosen by Freehand (`session` event) |

- **One home per agent**, `<data>/freehand/<agent id>/`, passed as `FREEHAND_HOME`. Duskfleet writes
  one file in it, `AGENTS.md`, with the agent's body (at most 40,000 characters: Freehand cuts a
  longer one, so it is refused). `config.json` (provider, endpoint) and `auth.json` (login) in that
  directory are yours and never touched. Its sessions stay there and grow with use.
- **Login is per agent home**: `FREEHAND_HOME=<data>/freehand/<agent id> freehand login`, or a
  provider key through `env_passthrough`.
- **A new home trusts no folder**, so the project's own `AGENTS.md` and skills are left out of the run.
- **The `result` status decides the outcome**, not the exit code: Freehand exits 0 on some stops
  (`stopped_max_turns`, `context_full`). Only `done` and `replied` complete a run.
- **Usage is cumulative over a session**, so a resumed run records the difference.
- **An unknown session** is `sessionNotFound` without spawning: a continued run starts fresh, with a note.
- **Cancel and timeout end the whole process tree.** Freehand starts each command in a session of its
  own, so ending its process group leaves the command running. The adapter stops Freehand, lists its
  descendants with `ps`, ends them all (SIGTERM, then SIGKILL) and settles the run once they are gone.
  When Duskfleet itself stops (the MCP host closes, `serve` restarts) they get SIGKILL at once,
  before it exits.
  Not reached: a process an earlier command left in the background, whose parent has already exited;
  and any descendant when `ps` cannot be read (a warning is logged). Windows has no such cleanup.

Not verified: a real run on a provider with prices, and Freehand's `writable_roots` setting.

## What is *not* a harness

Pointing Claude Code at another model (an Anthropic-compatible endpoint, a gateway) keeps the
harness `claude`: same CLI, same stream, same adapter, only `ANTHROPIC_BASE_URL` and the model
name change. GitHub's cloud coding agent (an issue assigned to Copilot) is not a harness either:
the run happens on GitHub, Duskfleet records nothing.

## Adding a harness: the checklist

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 300}}}%%
flowchart TB
    s1["1 · Verify every flag<br/>against the CLI's --help"]
    s2["2 · Capture real runs as fixtures<br/>an edit, a denial, a failure"]
    s3["3 · Write the fake CLI<br/>that replays them"]
    s4["4 · Declare capabilities honestly<br/>no is a valid answer"]
    s5["5 · Adapter: argv, prepare, parser, end of run"]
    s6["6 · Register it, doctor reports it"]
    s7["7 · Docs: agents, development, security"]
    s8["8 · One real run on the cheapest model<br/>cost stated in the PR"]

    s1 --> s2 --> s3 --> s4 --> s5 --> s6 --> s7 --> s8
```

Fixtures come before code because the stream of a CLI is the contract, and the docs of every
CLI describe it less precisely than a captured run does. Tests never launch a real CLI. The
same list, with file names: [Development](development.md#extending).

## Where things are

| | |
|---|---|
| Registry, capabilities, the refusal | `packages/core/src/execution/harness.ts` (`HarnessRegistry`, `HarnessCapabilities`, `assertAgentFitsHarness`) |
| The Claude adapter | `packages/core/src/execution/claude-code.ts` (`ClaudeCodeExecutor`, its `prepare`) |
| Which adapters a process has | `packages/mcp/src/bootstrap.ts`; `doctor` prints one line per harness |
| What a run records | `runs.harness` (migration 31, older rows `claude`); the harness's session id and version stay in `claude_session_id` / `claude_code_version` |
| Shared defaults | still `claude.default_timeout_minutes`, `claude.default_max_budget_usd`, `claude.max_log_bytes`, `claude.max_event_bytes`; a neutral home comes with the second harness |
