# Schedules (cron)

Schedules live in the database and are managed over MCP (`create_schedule`, `update_schedule`,
`delete_schedule`, `run_schedule_now`, `list_schedules`). Creating one is MCP only. The
dashboard's **Schedules** page pauses and resumes, edits the cron and time zone, deletes and
runs now; the CLI lists them (`duskfleet schedules`) and fires one
(`duskfleet schedules run-now <id or name>`). A schedule is: agent, prompt, 5-field cron,
IANA time zone (default `Europe/London`), optional project (not needed when the agent is bound
to one) and model and effort overrides.

```
0 8-20 * * 1-5      weekdays 08–20 at :00
30 8-20 * * 1-5     weekdays 08–20 at :30
45 7 * * 1-5        weekdays at 07:45
5 * * * *           every day hourly at :05
0,30 * * * *        every day, every 30 min (:00, :30)
25,55 8-20 * * 1-5  weekdays 08–20 at :25 and :55
*/20 8-20 * * 1-5   weekdays 08–20, every 20 min
*/15 7 * * 1-5      weekdays 07:00–07:59, every 15 min
```

The right column is the description the dashboard shows next to the cron and `list_schedules`
returns as `cronHuman`. An hour range names the hours a schedule fires in: `8-20` fires last
in the 20:00 hour. A shape with no short description (a day of month, some months only,
scattered hours) has none: `cronHuman` is null and the dashboard shows the cron alone.

A yearly date fires on that date every year; `0 9 29 2 *` fires on each 29 February, the
next leap day (up to eight years away, as from 2096 to 2104). A yearly date combined with a
weekday can be up to 40 years away: 29 February on a given weekday falls in 2088, then not
again until 2128. Such a cron is found, not refused. A cron with no real calendar
day, such as `0 9 31 2 *`, `0 9 31 4 *` or `0 9 31 2 */1` (see the day-field rule below), is refused at create and update ("never fires")
instead of being stored as an enabled schedule with no next run.

The cron parser is in-house (no dependency) and DST-safe: it re-derives local time per
candidate minute, so a schedule at 08:00 fires at 08:00 on both sides of a clock change.
On the night clocks go back, a fixed-time schedule (no `*` in the minute or hour field, such
as `30 1 * * *`) whose time falls in the repeated hour fires once, at the first occurrence of
that local time; schedules with `*` there (`*/30 1 * * *`, `30 * * * *`) fire in both copies
of the hour, since they count elapsed time. A time skipped when clocks go forward does not
fire that day.

Day-of-month and day-of-week follow Vixie cron (cronie, the Linux default). When neither field
starts with `*`, either one matching fires: `0 9 1 * 1` runs on the 1st and on every Monday.
When one of them starts with `*`, a step such as `*/2` included, both must match:
`0 9 */2 * 1-5` runs on odd days that are weekdays, and `0 9 1 * */1` only on the 1st.

Coming from `claude -p` in cron, launchd or a systemd timer? The guide
[Run Claude Code on a schedule on your own machine](guides/run-claude-code-on-a-schedule.md)
compares the plain approach with what a schedule here adds.

## Model and effort overrides

`model` and `effort` on a schedule (`create_schedule` / `update_schedule`; `clear_model`,
`clear_effort` remove them) apply to every run it fires, over the agent's `model:` and
`effort:`; without them the agent's apply. `effort` is one of `low`, `medium`, `high`,
`xhigh`, `max` and is refused, by name, when the agent's harness cannot take one. A gate
agent takes its own `model` and `effort` (`gate.agent.effort`). Each run records the effort it
was started with (`effort` in `get_run`).

## One schedule per agent

An agent has one cadence. `create_schedule` refuses a schedule for an agent that already has
one, and `update_schedule` refuses to move a schedule to such an agent:

```
agent "<id>" already has the schedule "<name>" (<schedule id>); one schedule per agent, edit it or delete it first
```

A second prompt for the same agent is a second agent (or a `run_agent` call), not a second
schedule. The rule is checked on create and update, not by a database index, so a database
from before it that already holds duplicates still opens and keeps firing them; editing or
pausing one of them still works. `duskfleet doctor` lists them under
`scheduler.duplicateSchedules` (agent, schedule ids and names) and the Schedules page shows a
warning line on each of their cards; delete all but one.

## Who ticks

Any Duskfleet process can: the MCP server that Claude Desktop or Claude Code keeps alive, or
`duskfleet serve`, a plain long-running process:

```bash
npm run cli -- serve
```

A SQLite lease makes sure only one of them fires at a time; the others stand by and take over
when the holder stops. Each due tick is also claimed with a compare-and-set on its
`next_run_at` before it fires, so even a lease that changes hands in the middle of a tick cannot
fire the same tick twice: the process that loses the claim records nothing. The lease records the kind of process (`serve@host:pid`, `mcp@host:pid`);
the dashboard's Schedules page and `duskfleet doctor` show it. That page groups schedules by
the project they run on: the schedule's own `project_id`, else the project its agent is bound
to (projects alphabetically, "no project" last, normally empty: only a schedule whose agent was
deleted lands there). Each group is headed by the project link, its schedule count and how
many are paused. `list_schedules` and `duskfleet schedules --json` return the same value as
`effectiveProjectId`; `projectId` stays the stored one (null for a bound agent).

**Relying on the MCP server alone means schedules stop when Claude Desktop or Claude Code
closes.** To run them unattended, register `serve` as a per-user service once:

```bash
npm run cli -- install-service            # writes the unit from your real paths and starts it
npm run cli -- install-service --print    # only show the unit
npm run cli -- install-service --no-keep-awake   # macOS: no caffeinate, the Mac may sleep
npm run cli -- uninstall-service
npm run cli -- doctor                     # "scheduler.service" says whether it is running,
                                          # "scheduler.keepAwake" (macOS) whether the Mac stays awake
```

| Platform | Mechanism | Unit |
|---|---|---|
| macOS | launchd LaunchAgent (`RunAtLoad`, `KeepAlive`), `serve` under `caffeinate -i -s` | `~/Library/LaunchAgents/com.duskfleet.scheduler.plist` |
| Linux | systemd user unit (`Restart=always`) | `~/.config/systemd/user/duskfleet.service` |
| Windows (experimental) | Task Scheduler logon task, no time limit, restart on failure | task "Duskfleet Scheduler", XML kept under `%LOCALAPPDATA%\Duskfleet` |

> [!NOTE]
> Windows is **experimental** ([platform support](../README.md#platform-support)): the Task
> Scheduler unit is implemented but has not been run by the maintainers. Output goes to
> `data/logs/serve.log`, the task XML to `%LOCALAPPDATA%\Duskfleet`. To verify it on your machine,
> follow the [Windows test plan](windows-test-plan.md).

All three run as the logged-in user, so the service sees the same `claude` login as your
terminal, start at login and restart the process if it dies. They append the process output to
`data/logs/serve.log`. The unit carries absolute paths (node, `packages/mcp/dist/cli.js`, the
repo, the `claude` binary as `CLAUDE_BIN`, and the `copilot` / `codex` / `cursor-agent` binaries
found at install time as `COPILOT_BIN` / `CODEX_BIN` / `CURSOR_BIN`, each binary's directory on
the unit's `PATH`; on macOS and
Linux) and is never versioned. When the config is not the
repo's own `config/` (an installed `duskfleet` package, or `DUSKFLEET_CONFIG` set by hand), the
unit also exports the resolved directory as `DUSKFLEET_CONFIG`; from an installed package the
service runs in that directory's parent. `npx duskfleet install-service` is refused: npx runs
the package from npm's temporary cache (a `_npx` directory), which npm may evict at any time,
and the unit would then point at nothing. Install the package first (`npm install -g
duskfleet`) and run `duskfleet install-service`.

Things to know:

- `install-service` is idempotent and restarts the service. **Run it again after every
  `npm run build`**, otherwise the service keeps running the old code (same as the MCP server).
- While the machine sleeps nothing runs; missed ticks are not caught up (see Policies). A run
  that was going when it fell asleep times out with 0 tool calls, and a few of those in a row
  auto-pause the schedule.
- macOS: the unit runs `/usr/bin/caffeinate -i -s <node> <cli.js> serve` (keep-awake, the
  default): `-i` blocks idle sleep, `-s` system sleep, so the Mac stays awake while the service
  is loaded. **`-s` only holds on AC power** (macOS ignores it on battery, by design): a laptop
  on battery still sleeps, keep it plugged in overnight. `pmset -g assertions` lists the
  `PreventUserIdleSystemSleep` / `PreventSystemSleep` assertions held by `caffeinate`.
  `--no-keep-awake` renders the unit without it, and `serve` then logs one warning at start
  ("not running under caffeinate, the machine may sleep"). `doctor` reports
  `scheduler.keepAwake`: whether the installed unit wraps `caffeinate` and the `pmset -g`
  `sleep` / `disksleep` minutes.
- Linux: the unit does not inhibit sleep (a `systemd-inhibit` lock from a `--user` unit needs a
  logind session and polkit rights it may not have). Disable sleep in the desktop's power
  settings or with `sudo systemctl mask sleep.target suspend.target hibernate.target
  hybrid-sleep.target`; `install-service` prints this hint.
- Windows: the task does not keep the PC awake either; set Sleep to "Never" on AC power
  (`powercfg /change standby-timeout-ac 0`); `install-service` prints this hint.
- Linux: `loginctl enable-linger $USER` keeps the unit alive when you are logged out;
  `install-service` prints this hint.
- Linux without a systemd user bus (containers, WSL without systemd, some SSH sessions):
  `install-service` checks the bus first (`systemctl --user show-environment`) and refuses
  without writing anything; if `daemon-reload` fails anyway, the unit file it wrote is removed
  again (or the previous one put back). Over SSH on a systemd machine, `loginctl enable-linger
  $USER` starts your user manager; elsewhere keep `duskfleet serve` running in a terminal,
  tmux or your own supervisor. `doctor` then reports `installed: false` with the reason, and a
  unit file systemd has not loaded is `unit present, not loaded`, never `installed: true`.
- Windows (experimental, see the note above): check `data/logs/serve.log` if `doctor` reports
  the task running but nothing fires, and report what you find as an issue.
- The MCP server keeps ticking as a fallback: stop the service and it takes over after three
  ticks (90 s by default).
- `serve` has priority: on its first tick it takes the lease from a live `mcp` / `cli` /
  role-less holder instead of waiting for it to expire, and those never take it back while
  `serve` renews it. Without this an MCP server started before your last `npm run build`
  (a Claude Desktop or Claude Code session keeps it alive, running the old code) could hold
  the lease for days; the dashboard badge showed `host:pid` without a role. Two `serve`
  processes still share it first come, first served. The MCP server itself cannot be
  upgraded in place: after a build, restart the hosts that spawned it or kill the stale
  `packages/mcp/dist/index.js` processes, then `install-service`.

## Resume once on failure

By default a schedule whose run died out of budget or out of time starts fresh on its next
tick, and whatever the dead run half-did is left to the new one to discover. With
`on_failure: resume_once` (on the schedule, or inherited from the agent's frontmatter) the next
tick instead **resumes the session** of the run it last started, once:

- it applies when that run ended `budget_exhausted` or `timed_out`; a plain failure, a
  cancel or an orphan start fresh;
- the retry is a normal run of the schedule (`scheduleId`, WIP guards, `skipped_busy` if the
  agent is still busy), recorded in the firing log as `resumed` and counted as a fire; it
  runs `claude --resume <session>` with `resume_budget_usd` (schedule, else agent, else
  `max_budget_usd`) and a prompt that says to check what was already done, finish, and
  record the outcome;
- **once**: a retry that fails again is final, the tick after starts fresh; a retry that
  completes is followed by fresh runs as usual. `resumeRun` refuses a run that is itself a
  resume, and the retry row is the claim (`resumed_from_run_id` is unique), so two processes
  firing the same schedule at once cannot both resume it. A retry that fails to spawn gives
  the claim back;
- editing the schedule's agent, project, prompt, model or effort after the failure cancels the
  resume: the next fire starts fresh with the new values (effort is compared as it would be
  passed now, the schedule's else the agent's, with the failed run's `effort`). A resume runs
  with the effort of the run it resumes. A resume refused for any other
  reason than busy (the agent was deleted, the project unregistered) also starts fresh, with
  a note on the new run, so it cannot block the schedule;
- `list_schedules` shows the policy in force (`effectiveOnFailure`) and, when the next fire
  will be a resume, the run it resumes (`willResumeRunId`); the dashboard row shows "resume
  once on failure" and a "next: resume" badge; `run_schedule_now` and the dashboard's **Run
  now** follow the same decision.

Set it with `create_schedule` / `update_schedule` (`on_failure: resume_once | none`,
`resume_budget_usd`; `clear_on_failure: true` goes back to the agent's policy). It pairs with
the [wrap-up pass](agents.md#budget-reserve-and-wrap-up-pass): the wrap-up records where the
run stopped, the resume picks it up from there.

## Continue the session across fires

`continue: true` on a schedule (`create_schedule` / `update_schedule`, default false) makes
every fire **continue the Claude session** of the schedule's last ended run, whatever its
outcome, instead of starting a new one. The schedule's own prompt is sent into that session,
so the agent keeps what it read and did on earlier fires.

- The run is a normal fire (`started`, gate, WIP guards, caps and budgets as usual), linked to
  the run it continues by `continuedFromRunId`. It is not a retry: `retries` stays 0 and the
  `on_failure` retry is untouched.
- A last run that was **cancelled** or **exhausted its context** is not continued: the fire
  starts a fresh session. This is what keeps a continuing schedule from growing its context
  forever.
- The session is resumed only when the **agent, the project path and the agent definition
  (`agentHash`)** all match the run being continued. When one differs (you edited the agent
  file, for example), the fire starts a fresh session plus a `note` event that says why. A
  mismatch never skips the tick.
- If Claude Code no longer has the session ("No conversation found with session ID", no model
  call, cost 0), the run falls back to a fresh session once, with the same prompt, and says so
  in a note. `continuedFromRunId` is then null.
- With `on_failure: resume_once`, a budget or timeout failure is first **resumed** (that is
  the retry). `continue` applies again from the next cron fire, and continues the resume run.

A one-off continuation is `run_agent` with `resume_run_id` ([MCP server](mcp-server.md)).

## Run titles

A schedule's prompt is the same on every fire, so its runs would all be listed under the same
first prompt line. `title` on a schedule (`create_schedule` / `update_schedule`, at most 120
characters, trimmed) is stamped on every run it fires, so they list as "nightly review" instead.
`title: ""` on `update_schedule` removes it; runs fired afterwards fall back to the first prompt
line. A `resume_once` retry keeps the title of the run it resumes.

A single run gets its own title with `run_agent { title }` or `duskfleet run --title <text>`.
`list_runs`, `get_run`, `duskfleet runs` and `duskfleet run-info` return the stored `title`
(null when none) and the `label` every reader shows: the title, else the first prompt line.

## Gates: skip cheaply when there is no work

A gate is a cheap check that runs before the real run on every tick, so a schedule that finds
no work skips for (almost) nothing instead of paying a full agent session to say so. One per
schedule, set with `gate` on `create_schedule` / `update_schedule` (`clear_gate: true` removes
it). Two kinds:

**Command gate** (off by default): a shell command run with `/bin/sh -c` in the project
directory, outside every Claude Code allow-list, with the environment a run of the schedule's
agent would get (the default allow-list plus `claude.env_passthrough` and the agent's
`env_passthrough`, see [configuration](configuration.md#what-reaches-a-run)). Anything that can call `create_schedule` could otherwise make the
scheduler run arbitrary shell on every tick, so command gates are refused unless
`config/duskfleet.yaml` sets:

```yaml
scheduler:
  allow_command_gates: true
```

With the switch off, `create_schedule` / `update_schedule` fail with a message naming
`scheduler.allow_command_gates`, and a schedule that already has a command gate is kept but its
tick records `error` (reason "command gates are disabled…") instead of running the command.
Pausing or editing that row still works. The switch is re-read on every tick and every call: no
restart needed. It fails closed: while any file under `config/` fails to load, DuskFleet keeps the
last good config for everything else but refuses command gates (reason "command gates are refused
while config/ fails to load…"), since the kept value may be a stale `true`.

```
create_schedule { …, "gate": { "command": "./scripts/has-ready-work.sh", "timeout_seconds": 60 } }
```

Exit 0 means there is work and the real run starts. Exit 1-125 skips the tick: the
firing is `skipped_gate` and the command's stdout (else stderr) is kept as the reason
(`lastError`, the firing log, the dashboard row). A broken gate is an `error`, never a skip:
exit 126 (not executable), 127 (command not found: a typo, or a tool missing from the minimal
`PATH` a launchd / systemd service gets), death by a signal, a timeout (default 60 s, max 600)
or a command that cannot start. The command runs in its own process group and a timeout kills
the whole group, so a hanging pipeline (`gh … | jq …`) cannot stall the scheduler. It costs
nothing. Whatever "work" means is up to the command: a ticket query through a CLI, a `git log`
since the last tag, a file in an inbox folder.

**Agent gate**: a cheap agent run with its own prompt and budget.

```
create_schedule { …, "gate": { "agent": { "agent_id": "work-checker", "prompt": "Is there a Ready ticket for you? If not, end your answer with NO_WORK alone on the last line.", "budget_usd": 0.3, "model": "haiku", "marker": "NO_WORK" } } }
```

It is recorded as a run of kind `gate` (same schedule, same project, no wrap-up reserve). When
the last line of its final message is `marker` (default `NO_WORK`; case-insensitive, markdown
emphasis and a trailing full stop are ignored) the tick is `skipped_gate`, with the message as
the reason. A marker mentioned anywhere else ("… so this is not NO_WORK") does not count:
the real run starts. A gate run that fails or times out is an `error` and the real run does not
start; one still running past its agent's timeout is cancelled, and its cost is recorded either
way. The gate agent must be allowed to run on the schedule's project; give it `allowed_tools`
for what it checks, and a cheap `model`.

Rules:

- The busy check comes first: a tick whose agent or project is busy is
  [deferred](#busy-ticks-one-deferred-fire) (or `skipped_busy`) without running the gate; each
  retry of a deferred fire checks busy first too, so waiting costs nothing. Then the agent's daily caps: over a cap the tick is `skipped_daily_cap`
  without running the gate. Then the monthly budgets: a spent hard-stop budget makes it
  `skipped_budget`, again without running the gate.
- A gated fire runs in the background of the tick: a gate can take minutes, and the tick goes
  on renewing the lease and serving other schedules and **Run now** requests. The fire claims
  its tick (`next_run_at` moves on) before the gate starts, so no other process fires it again
  meanwhile, and a second fire of the same schedule while its gate runs is `skipped_busy`.
- A stored gate that cannot be read (a hand-edited `gate_json`) makes every fire an `error`
  until the gate is set again or cleared; it never silently runs ungated.
- A tick that [resumes](#resume-once-on-failure) a failed run skips the gate: the work exists.
- `run_schedule_now` and the dashboard's **Run now** go through the gate (an agent gate is
  waited for); `run_schedule_now { "skip_gate": true }` starts the real run directly.
- Gate cost is counted apart from run cost. Each firing records `gateRunId` / `gateCostUsd`,
  `idle7d` adds `gateChecks`, `gateSkips` and `gateCostUsd` (not included in `costUsd`),
  `list_runs { "kind": "gate" }` lists the gate runs, and the dashboard shows "on runs / on
  gates" under Spent and the gate spend per schedule.

## Idle cost

A schedule that fires every hour mostly finds nothing to do, and each of those runs still
costs money: on 2026-10-14, 49 of 50 scheduled runs ended "nothing to do" at $0.10–0.60 each.
Every schedule therefore reports, over the last 7 days (`idle7d` in `list_schedules` and
`duskfleet schedules`, the **Idle · 7 d** column on the dashboard):

| Field | Meaning |
|---|---|
| `ticks` | every time the schedule was considered (fired, skipped, error) |
| `fires` | ticks that started a run (`started` + `resumed`) |
| `runs`, `costUsd` | runs of the schedule and what they cost |
| `noopRuns`, `noopCostUsd` | completed runs whose final message matched the no-op marker, and their cost |
| `noopPattern`, `noopPatternError` | the marker used, and why it could not be parsed (else `null`; then the no-op counts are 0 for that schedule only) |

The marker is `scheduler.noop_pattern` in `duskfleet.yaml` (default
`/^\s*(nothing to do|no .* in ready)/i`, anchored at the start of the message so a run that
did work and mentions "nothing to do" further down is not counted), overridable per schedule
with `noop_pattern` on `create_schedule` / `update_schedule` (`clear_noop_pattern: true` goes
back to the default). Write it as a regex literal `/…/flags` or a plain string, matched
case-insensitively; surrounding whitespace is ignored and an empty pattern is refused. It is
tested against the first 2000 characters of the final message only. An invalid
`scheduler.noop_pattern` does not break the config: it is ignored with a warning and the
default applies. `noop_pattern` and `clear_noop_pattern` in one `update_schedule` call are
refused. Make the agent start its final message with a recognisable sentence when it finds no
work. Failed runs, and completed runs that [need review](dashboard.md#needs-review) (a
permission denial, a budget or context limit, an MCP mismatch), never count as no-op, even
when they end with "nothing to do": they were blocked, not idle. The one exception is a run
whose only reason is `empty_run` (no tool call at all): a text-only "nothing to do" answer is
exactly what a no-op looks like, so it still counts.

## Auto-pause

A schedule that keeps producing nothing is paused by the scheduler itself. Before every
scheduled fire (not a manual run now), it reads the schedule's last
`scheduler.auto_pause_after` ended runs (default 5; `0` turns the check off; gate runs are not
counted). When every one of them either completed with 0 tool calls or ended
[needs review](dashboard.md#needs-review), the tick does not fire: the schedule is set
`enabled: false`, the firing is recorded as `auto_paused`, and the reason (how many runs were
empty, how many needed review, the last run's id) is stored as `pausedReason`. It shows in
`list_schedules` and `duskfleet schedules`, and as an **auto-paused** badge on the
**Schedules** page. A cancelled or clean run breaks the streak; a run still going is not
counted yet. A run that failed on the subscription's usage limit with a known reset time
(`errorCode` `provider_quota` with `retryNotBefore`) is not the agent's fault: it is left out, so
it neither breaks nor extends the streak, and an outage of the whole account does not pause
every schedule (the ticks until the reset are `skipped_quota` instead). Every other failure
counts, a usage-limit failure without a reset time and `max_turns_exhausted` included: nothing
else would stop those from starting a run on every tick.

Resume it as any paused schedule (`update_schedule` with `enabled: true`, or **Resume** on the
dashboard): the reason is cleared, and only runs created after the pause count towards the
next streak, so the schedule gets `auto_pause_after` fresh runs before it can be paused again.
Run now still fires a paused schedule.

`scheduler.auto_pause` (default `true`) is the on/off switch of the whole check, editable in
`config/duskfleet.yaml` or as **Auto-pause** under Settings → Scheduler. `false` skips the check
on every tick while keeping `auto_pause_after` for when it is turned back on (`auto_pause_after:
0` still turns it off too). Both are re-read every tick, no restart. Turning the switch off never
resumes anything: a schedule paused earlier stays paused, with its badge and reason, until you
resume it.

## Busy ticks: one deferred fire

Agents that share a checkout often find it busy at their tick: a development run outlasts the
next agent's slot. A queue of ticks would pile up (three skipped ticks become three paid runs)
and start work an hour late on a different repository state, so DuskFleet keeps the trigger in
the smallest form instead. With `scheduler.defer_busy: true` (the default, in `duskfleet.yaml`):

- A **scheduled** tick refused by a concurrency guard (agent or project busy) is recorded as
  `deferred` and stays pending on the row (`deferredUntil` = the next cron occurrence,
  `deferredReason` = the busy message; a **deferred** badge on the dashboard).
- Every tick retries it (busy check first, then the gate if any). A retry that is busy again
  writes nothing: one busy spell is one `deferred` row, not one per tick (only a retry whose
  gate ran and was refused afterwards adds a `deferred` row carrying the gate's cost, so the
  gate spend stays counted). It is put back only if nothing newer is pending and the schedule
  was not paused meanwhile. When the guard has
  cleared the fire starts as usual (`started` or `resumed`, the run carries the `scheduleId`)
  and `next_run_at` is not moved (re-read at that moment: a long gate never writes back an
  occurrence that was claimed meanwhile).
- One pending per schedule, never more: when the next cron occurrence comes before it started,
  the pending is dropped and recorded as `skipped_busy` with the original tick's message (a lost
  trigger shows as lost), and that occurrence fires normally (deferred again if still busy).
- Pausing the schedule (by hand, auto-pause or a spent budget) drops the pending; a paused
  schedule never starts from it. A manual start (**Run now**, `run_schedule_now`) settles it; a
  retry that starts settles only its own pending, so a pending recorded for the next occurrence
  while the retry's gate ran is kept.
  A [`pause_scheduler`](#pausing-the-whole-scheduler) pause does not drop it: no tick retries it
  while the pause holds, and the first tick after the pause retries it or, past its deadline,
  settles it as `skipped_busy`.
- `deferred` counts as neither a fire nor a skip: the row that settles it does.
- Not deferred: daily caps (`skipped_daily_cap`), budgets (`skipped_budget`) and gate skips
  (`skipped_gate`), which a retry would defeat; manual triggers (`run_schedule_now`, **Run
  now**, `schedules run-now`) and `run_agent`, which stay `skipped_busy` / a busy error: the
  caller is there to retry.

`scheduler.defer_busy: false` gives the old behaviour: the busy tick is `skipped_busy` and the
trigger is lost until the next occurrence. A pending left from before the switch is settled as
`skipped_busy` on the next tick.

## Policies

Every schedule stores its two policies and its trigger kind, so the behaviour below is explicit
on the row (`concurrencyPolicy`, `catchUpPolicy`, `triggerKind` in `list_schedules`; set with
`concurrency_policy` / `catch_up_policy` / `trigger_kind` on `create_schedule` / `update_schedule`):

| Field | Values | Default |
|---|---|---|
| `concurrency_policy` | `skip_if_active` (the only one) | `skip_if_active` |
| `catch_up_policy` | `skip_missed`; `enqueue_missed_with_cap` is reserved and refused for now (planned: replay up to 3 missed ticks, never for sub-hourly schedules) | `skip_missed` |
| `trigger_kind` | `cron` (the only one for now; the field leaves room for other triggers, such as an API call, and the tick only fires `cron` schedules) | `cron` |

What to change when a schedule keeps skipping (`skipped_busy`, `skipped_daily_cap`,
`skipped_budget`, `skipped_quota`, `auto_paused`, or nothing recorded at all) is in
[troubleshooting](troubleshooting.md#runs-skipped-by-gates).

- A tick whose agent or project is still busy is never queued (checked before any
  [gate](#gates-skip-cheaply-when-there-is-no-work)): it becomes the schedule's one
  [deferred fire](#busy-ticks-one-deferred-fire), or `skipped_busy` with
  `scheduler.defer_busy: false`.
- A tick whose agent reached its [daily cap](agents.md#daily-caps) (`max_daily_runs`,
  `max_daily_cost_usd`, UTC day) is recorded as `skipped_daily_cap`, also before any gate; a
  pending resume is not tried either. The cap lifts at 00:00 UTC.
- A tick refused by a spent hard-stop [monthly budget](agents.md#monthly-budgets) (global, its
  agent's or its project's) is recorded as `skipped_budget`, also before any gate, and every
  schedule of that budget's scope is paused: it stays paused after the month turns, until you
  resume it (`update_schedule enabled: true` or the dashboard).
- A scheduled tick while the account is on its usage limit is recorded as `skipped_quota`
  (before auto-pause and any gate), with "usage limit until <reset time>" as its message: the
  last `provider_quota` run started on this host gave a reset time (`errorDetail.retryNotBefore`)
  that is still ahead. The check is per harness: only a `provider_quota` run, or a completed
  run that lifts it, of the schedule's agent's harness counts, so a Codex usage limit never
  holds back a Claude Code schedule and the other way round. It is per
  [named account](agents.md#who-pays-for-a-run-harness-account-model) too: only runs of the agent's `account:` (or of
  the default login, for an agent without one) count, so a limit on one account neither skips the
  schedules of another nor is lifted by a run that completed on another. Not deferred: the first tick after
  the reset fires as usual. A manual
  trigger (**Run now**, `run_schedule_now`) is not held back. The dashboard shows "usage limit
  until 15:40" on the schedule's card. An agent on an
  [endpoint account](configuration.md#local-models-base_url) uses no vendor account: neither this
  check nor a monthly budget holds back its schedule, and its runs never lift another's limit.
  A gate agent is checked the same way, on its own harness and account, before the gate starts: a local agent
  behind a hosted gate agent is `skipped_quota` while the gate's account is on its limit.
- Missed ticks (nobody running) are not caught up (`skip_missed`): the schedule fires once when
  it is next considered and its next tick is computed from then.
- `scheduler.enabled: false` in `duskfleet.yaml` is the kill switch, re-read every tick. For a
  stop that ends on its own, [pause the whole scheduler](#pausing-the-whole-scheduler) instead.
- A schedule whose last `scheduler.auto_pause_after` runs were all empty or needs review is
  [auto-paused](#auto-pause) instead of fired.
- Every run started by a schedule carries its `scheduleId`, and the schedule carries the
  state of the run it last started (`lastRun` in `list_schedules` and `duskfleet schedules`,
  a badge on the dashboard row): `started` is only the outcome of the tick; a run that then
  failed, timed out or ran out of budget is **needs review** right on the row (see
  [dashboard](dashboard.md#needs-review)).
- New schedules are best created paused (`enabled: false`), tried once with `run_schedule_now`
  or the dashboard's **Run now**, checked on the dashboard (denials, missing MCP servers, cost)
  and only then enabled.
- Pausing a schedule (`update_schedule { enabled: false }` with no other field, the dashboard's
  pause button) always works, even when its agent was deleted, no longer loads or is now bound
  to another project. Resuming it, or any other edit, is validated in full and is refused until
  the agent is fixed or the schedule points at another one.
- Two ways to fire a schedule by hand, both outside its cron and even when paused:
  `run_schedule_now` over MCP starts the run immediately in the MCP server process;
  **Run now** on the dashboard and `duskfleet schedules run-now <id or name>` on the CLI set
  `run_requested_at` on the row and the lease holder fires it on its next tick (neither spawns
  Claude, which makes the CLI form safe to call from a git hook, see [CLI](cli.md#firing-an-agent-from-a-script-or-a-git-hook)).
  All follow the busy rules of a tick.

## Pausing the whole scheduler

`pause_scheduler { "minutes": 60, "reason": "deploy" }` stops every schedule for an hour without
editing `duskfleet.yaml`. The pause is a row in the database, read on every tick by whichever
process holds the lease, so it holds for a `serve` service and an MCP server alike, and it ends
on its own. `list_schedules` shows it as `scheduler.pause` (`pausedUntil`, `pausedAt`, `reason`,
`pausedBy`), null when none is in force.

- While paused nothing fires and nothing is recorded: due ticks wait, and so do **Run now**
  requests from the dashboard or the CLI. When the pause ends they fire once, as after any
  missed ticks (no catch-up). `run_schedule_now` over MCP still fires at once.
- The lease holder keeps its lease and its orphan sweep during the pause.
- A new call replaces the previous pause (shorter or longer); `minutes: 0` lifts it now.
- `minutes` goes up to 10080 (7 days). For an open-ended stop, use the kill switch
  `scheduler.enabled: false`.
- Paused schedules (`enabled: false`) stay paused when the scheduler pause ends: the two are
  independent.
