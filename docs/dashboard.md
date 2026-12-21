# Dashboard

```bash
npx duskfleet dashboard   # installed package: fetches @duskfleet/web once, opens http://localhost:4777
npm run web               # in a checkout: dev server on http://localhost:4777
# or: npm run build:web && npm run start -w @duskfleet/web
```

## duskfleet dashboard

```bash
duskfleet dashboard [--port 4777] [--no-open] [--no-install]
```

The dashboard is a separate npm package, `@duskfleet/web` (Next.js and React stay out of the
`duskfleet` package), published with the same version as `duskfleet`. The first time a version
of the CLI starts it, `duskfleet dashboard` runs
`npm install --prefix <dataDir>/web/<version> @duskfleet/web@<version>` (npm's progress on
stderr); later starts use that copy and need no network. It then starts the dashboard in the
foreground, bound to `127.0.0.1` on `--port` (default 4777), with the config of this CLI
(`DUSKFLEET_CONFIG`) and telemetry off, and opens `http://localhost:<port>` with `open`,
`xdg-open` or `start` unless `--no-open`. Ctrl-C stops it (exit 0). When something already
listens on that port (another dashboard, `npm run web`), the command exits 1 before installing or
starting anything and asks for another `--port`.

- **Where it lands**: `<dataDir>/web/<version>/` (`data/web/0.1.0/` with the default
  `data_dir`), with its own `node_modules` (next, react, react-dom).
- **Upgrades**: after a CLI upgrade the matching version is installed next to the old one (first
  into `<version>.<pid>.partial`, one per process); the directories of older versions are removed
  once it is installed with the right version. Two first starts of the same version at once do not
  clash: the one that finishes second reuses the other's install. A newer version (after a
  downgrade), another install's `.partial` directory and anything that is not a version stay. A
  failed install leaves the old ones in place.
- **Install fails** (offline, registry down): the command exits 1 and says how to install it by
  hand: `npm install -g @duskfleet/web@<version>`, then `duskfleet dashboard --no-install`.
  `--no-install` never installs: it uses the data directory copy, else the global package, and
  refuses one of another version.
- **Remove it**: delete `<dataDir>/web/` (and `npm uninstall -g @duskfleet/web` if you installed it
  globally). The next `duskfleet dashboard` installs it again.
- `DUSKFLEET_WEB_SPEC` replaces the npm spec of the install (a local tarball, a mirror); the
  installed package must still carry this CLI's version.

A Next.js app that reads the database the MCP server writes (SQLite WAL mode). It can run
while the MCP server is running or not; it only needs `config/` and `data/duskfleet.db`. It
has no authentication and answers on localhost only (see [Remote access](#remote-access)).
It never writes runs; it edits agent files, schedules and the editable settings keys (the
list closes this page).
It sends no telemetry: the `dev` and `build` scripts set `NEXT_TELEMETRY_DISABLED=1` (on
Windows, an [experimental platform](../README.md#platform-support), set it in your shell first), and `start` / `duskfleet-web` (`bin/start.mjs`) default it
to `1` on every platform. `bin/start.mjs` also drops the `- Network:` line of Next's start banner:
the server answers on `127.0.0.1` only, so that address is not reachable from the network.

Five views, plus the [trend](#trends) of the runs. The runs list and a running run's detail auto-refresh every 3 seconds (pause button
in the nav); the other pages are static. On every page the nav's **Runs** tab shows a badge with the
number of runs running now (every agent and project, the same definition as **Running now** below,
no badge when nothing runs); it re-reads the count every 5 seconds and on every navigation.

- **Runs** (the home page, `/`; `/runs` redirects there and keeps its query string): KPI cards (clean runs, needs review, spend) computed on the current project / agent
  filter; a Project and an Agent multi-select on the search line (repeated params,
  `?project=a&project=b&agent=x`: any of the projects AND any of the agents; a single `?agent=`
  still works; each select's × drops its filter), prompt search (`?q=`), `?schedule=`,
  `?model=` (the model a run counts under on [Costs](#costs), which links it; like `?q=` it
  looks through the newest 200 runs of the scope) and `?limit=` (load older).
  **Running now** counts the real runs not ended yet, `running` or `pending` (being spawned),
  and the Running list above Recent shows the same rows. The Agents page uses the same
  definition for its running state, so both pages agree (the Agents tile counts agents, an agent
  with two live runs once). A `pending` row whose process died before the spawn is failed as
  orphaned by the next sweep (see [troubleshooting](troubleshooting.md#runs)), not shown forever.
  The KPI cards filter the list by how runs ended, `?outcome=` (real runs only, gate runs left
  out, by the stored review verdict):
  - `needs_review`: every run with a review reason (click the **Needs review** card; it also shows
    how many of them started today, UTC day like the daily caps);
  - `clean`: completed with nothing to review;
  - `completed_review`: completed, but with a review reason;
  - `failed`: failed, timed out or cancelled.

  `clean` + `completed_review` + `failed` are the finished runs (the three links of the **Clean
  runs** card); the rest of that card opens the [trend](#trends) with the same agent / project
  filter. With `needs_review` on, the card has an amber outline and splits the count into since
  midnight (UTC) and earlier, and the list heading reads "Recent · needs review". `?reason=<id>`
  (`permission_denied`, `empty_run`, `timed_out`, ...; the reason rows of the trend link there)
  keeps only the runs with that stored reason. `outcome` and
  `reason` combine with the other parameters, and "× clear filters" drops them all. Runs are identified
  by a short title (first line of the prompt); the whole row links to the detail. A running run
  that produced no stream-json output for 5 minutes shows a "no output for N min" flag (amber,
  red from 15 minutes; since the start when it never produced any). Informational only: nothing
  kills the run. The timestamp is `last_event_at`, written at most every 15 seconds.
  The Model cell carries the harness the run was recorded with (`runs.harness`; `claude` for rows
  older than it) on a second line; under 900 px it drops with the Model column.
- **Run detail**: short title, status line, duration / cost / turns / tool calls / tokens (a
  subscription run's cost is labelled "reported, not billed"; an API key run's is billed, see
  [`billingType`](cli.md#what-a-run-records); the list's cost cell says the same on hover), the
  issues (denied calls highlighted in the timeline, missing MCP servers, context exhaustion,
  the error labelled with its [`errorCode`](cli.md#what-a-run-records) and the quota reset time,
  a "not logged in" callout naming the run's own CLI, with its login fix and link, for `auth_required`, a refusal warning),
  the linked retry when the run resumed an earlier one or was resumed by a later one
  (`on_failure: resume_once`; the list shows "resumes" / "retried" flags, each linking to the other run),
  final message (long results collapse), a callout when a budget exhaustion was followed by a
  wrap-up pass (what the main pass spent, what the wrap-up cost and whether it recorded where
  it stopped, plus how the reserve is sized: 10 % of the budget, at least $0.50, never more than
  half, the same line as the title of the agent page's "wrap-up" limit; the wrap-up's own tool
  calls sit between `wrap-up started` / `wrap-up ended` rows of the timeline), a **Changes** section when the project is a git checkout (files the
  run changed with lines added / deleted, the base commit, a link to the patch at
  `/runs/<id>/diff`; changes already there before the run are left out and counted in the
  footer, a file changed again is marked "also changed before the run", and each worktree the
  run created or moved, or the branch of one it removed, gets its own list with its commit count), event timeline with legend and grouped repeats,
  previous / next run of the same agent, a "run again" CLI command, the command that resumes the
  session in the run's own harness (`claude --resume`, `copilot --resume=`, `codex exec resume`,
  `cursor-agent --resume` with the agent's `CURSOR_CONFIG_DIR`, `freehand --resume` with its `FREEHAND_HOME`) and the exact command executed. Home paths print as `~/…`; Copy buttons give the
  full value. Every CLI command the dashboard shows (run again, `budgets set` on Costs,
  `install-service` and `schedules` on Schedules) is written for the install it runs from:
  `duskfleet <command>` for a global install, `npx -y duskfleet@<version> <command>` when
  `duskfleet dashboard` ran through npx (`install-service` then installs the package globally
  first, since npx refuses it), `npm run cli -- <command>` only in the repo checkout. The
  dashboard knows which from `DUSKFLEET_MCP_ENTRY`, the MCP server path `duskfleet dashboard`
  passes it, else from a checkout above its working directory (`npm run web`).
- **Agents**: four tiles (agents, running now, needs review, auto-paused), Project / Status
  filters, a search on id and description and a sort (id by default, last run, runs, clean, cost),
  then one table per project ("Any project" first, then projects by id), one row per agent: status (running with a pending or
  running run, else "paused · auto" when a bound schedule was auto-paused, else needs review from
  the stored review reasons of its last run, else idle; the tiles and the Status filter count the
  same status), id and kind, a one-line description, model with the [harness](harnesses.md)
  under it, runs over 7 days with a per-day
  sparkline, clean %, cost and last run, and links to its runs and schedule. From tablet width
  (1024 px) down the same row reflows into a four-line block, each number under its column label.
  The harness is the agent file's `harness:` as written (`claude` when it sets none). One this
  host cannot start is amber: "not installed" when Duskfleet ships it but its CLI was not found
  (`copilot` without a binary), "not registered" when no adapter has that name; the reason, as
  `doctor` words it, is on hover. The dashboard resolves the CLI itself, the way the MCP server
  and `serve` do at start-up.
- **Agent** (`/agents/<id>`): everything that configures one agent. Header with kind, builtin /
  override chip, status, project, model, harness (marked as on Agents) and file; 30-day tiles over UTC days (runs and cost with
  sparklines, clean %, needs review; gate runs left out of the counts, kept in the cost); the system prompt (own) or the link target with the project persona
  (link), expanding in place; the 5 latest runs (gate runs left out) with a Status filter; permissions (allow-list
  past 8 entries expands in place) and limits, including daily caps and the monthly budget; the
  bound schedules; and the needs-review reasons over 30 days, each bar opening Runs filtered by
  agent and reason. User agents can be deleted or unlinked here, with an inline confirmation;
  builtins are never edited here. **Run now…** appears only when a schedule runs the agent and uses that
  schedule's run now (see Schedules below): the dashboard never starts a run itself.
- **Schedules**: a status strip (kill switch, lease holder and when its lease expires, next
  firing, last 7 days fired / skipped busy), then the schedules grouped by project (the
  schedule's own, else its agent's; "no project" last), one card each, titled by its agent (a link to the agent's card on Agents,
  which links its runs), with the card's actions in its header: run now, pause / resume, edit the
  cron and time zone, delete (inline confirmation); the changes go through the same validation as
  `update_schedule`. Under the header, at most one message, never truncated: the auto-pause reason
  (its last run linked) or a monthly budget pause in an amber strip; "paused · nothing fires until
  Resume" (by hand, or by a budget whose tick another schedule of the scope tripped), or what the
  gate said on its run of consecutive skips, as a plain line; the error of a failed fire in red,
  also on a paused card with that plain pause line in front. Then
  cron (raw and in plain words), the schedule name, project, model, its agent's harness (marked
  as on Agents), the
  [gate](schedules.md#gates-skip-cheaply-when-there-is-no-work) and on-failure policy in force, the
  prompt, the last 10 firings as squares coloured by how the run they started **ended** (clean,
  needs review from the stored review reasons, failed, running, cancelled, deferred (busy, waiting
  as the schedule's one pending fire: hollow square with the accent border, and a **deferred**
  badge on the row while it waits), skipped busy, skipped by
  the gate, run gone), and a footer of stats only: the next tick (theoretical one for paused
  schedules), the fired / skipped counters, the [idle cost](schedules.md#idle-cost) over 7 days
  (no-op runs out of all runs and the dollars they cost, amber when at least half were no-ops) and
  what the gate skipped and cost. A "next: resume" badge says the next fire will resume the last
  run (`on_failure: resume_once`). **Run now** does not start Claude from the dashboard: it marks the row and the
  process that holds the scheduler lease fires it on its next tick (within `tick_seconds`, paused
  or not, busy = skip), so it waits while no process ticks. A callout warns when only an MCP host
  ticks, with the `install-service` command. Creating a schedule and changing its agent, project,
  prompt, model, gate or on-failure policy stay on MCP (copyable `create_schedule` example).
- **Usage** (Runs page): the last 30 days, rolling, under the Project / Agent filter, in three
  lines. The headline is the number of runs started in the period (any status, running
  included; every harness produces it), then "last 30 days" and the change against the 30 days
  before as a whole percent (`(+18%)`, `(−4%)`, `(0%)`; none when either period has no runs; the
  tooltip and accessible name read "+18% runs vs previous 30 days"). The money line sums the
  `cost_usd` of the priced runs and names it by their `cost_status`, never by a setting:
  `estimated` (a subscription) is "API value", `reported` (an API key) is "spent", both are
  "billed · API value"; no priced run reads "no dollar cost reported", never `$0.00`, and no run
  at all "nothing to price yet". The last line says where the cost lands ("included in your
  Claude plan" only when Claude Code is the only harness in the period, "in your plan" otherwise,
  "billed to your API key") and counts the unpriced runs ("212 runs not priced", no vendor
  named); with a Project or Agent filter on it starts with "in this filter". Counts and amounts
  use thousands separators. Gate runs carry a `gate` flag in the run list and are left out of
  the tile and of the run counts (total, clean, failed, needs review): a gate is a yes/no check,
  not work. The whole tile opens `/costs`, with the agent / project filter as the ticked row.
- **Usage limit** (Runs page): when runs hit the provider's usage limit (`errorCode:
  provider_quota`) in the last 7 days, an amber banner above the filters says how many, with the
  next reset time when the error gave one and it is still ahead. No percentage of the quota is
  shown: the subscription's rolling windows are not exposed to `claude -p`.
- **Budgets** (Runs page): one banner per [monthly budget](agents.md#monthly-budgets) past its
  `warn_percent` (amber) or spent (coral when `hard_stop` refuses runs and has paused the
  scope's schedules; amber when it only warns). When the scope's runs this month are all
  subscription runs it is a "usage budget", and the banner says "usage of your subscription, at
  API value": same semantics, a brake on the quota shared with interactive use. Nothing shows
  while every budget is `ok`. A tick refused by a budget shows as "skipped, monthly budget spent"
  in the schedule's strip.
- **MCP**: the tool catalogue (`packages/mcp/dist/tools.json`, generated at build time from the
  real server; the published `@duskfleet/web` ships a copy as `tools.json`) with a sticky index
  and a filter by tool or parameter name (`/mcp?q=agent`), plus the registration snippets for
  Claude Desktop and Claude Code: the same entry `duskfleet mcp register --dry-run` prints (one
  renderer in core), with your absolute paths, the npx form when the install runs from npx's
  cache, and the Claude Desktop config path of your OS. When the dashboard cannot find its
  install's MCP server (started by hand, not by `duskfleet dashboard`), it shows the
  `mcp register` command instead of a snippet.
- **Settings** (the gear at the right end of the nav): the theme (Dark / Light / Device, the
  same choice as the footer switch, kept in this browser) and the runtime keys of
  `duskfleet.yaml` (the header names the file the loader read: `config/` in a checkout,
  the user-level config directory for an npm install, or `DUSKFLEET_CONFIG`): concurrency limits, `scheduler.tick_seconds`, the `auto_pause` switch
  and `auto_pause_after` (dimmed, value kept, "ignored while auto-pause is off" while the switch is off),
  the Claude defaults (timeout, budget, `strict_mcp_config`, `setting_sources`, `binary`),
  `allowed_project_roots` and `default_agent`. Each section has its own Save, which lists the
  changes old → new in a confirmation first; a value the loader would refuse shows inline and
  blocks only its section. The save writes that file itself, keeping its comments,
  and is checked by loading the config: a refused change restores the file. Every process
  re-reads the file on its next run or tick, except `claude.binary` and
  `claude.setting_sources`, marked "Restart MCP host". The scheduler kill switch
  (`scheduler.enabled`) sits in a Danger zone with its own confirmation, which names the active
  schedules and the next firing. The other keys (`data_dir`, `user_agents_dir`,
  `user_projects_file`, `scheduler.default_time_zone`, `noop_pattern`, `allow_command_gates`,
  `claude.allow_bypass_permissions`, `env_passthrough`) stay hand edits of the file. The header
  shows when the file last changed and whether that was a hand edit. A read-only **Accounts**
  section lists the named accounts of `accounts:` ([configuration](configuration.md#named-accounts-accounts)):
  harness, kind (subscription login or API key), where the credentials come from (the directory or
  the variable name, never a value), whether that place exists on this host, the agents that use it
  and this month's cost; its footer counts the agents on each harness's default login. Accounts are
  edited in the file.
- **Runs on and cost cells**: wherever an agent or a run is named, the label is the harness mark,
  the model and, only when one is set, ` · account` (amber with "credentials not found" when its
  directory or variable is missing on this host). Runs show the harness, model and account stored on
  the run; the run page adds "Agent now runs on … (changed after this run)" when the agent's harness
  or account has changed since, or its model differs from the run's explicit `--model` override (a
  run without one does not record which model it inherited, so the model is not compared). Cost cells read `cost_status`: `$1.44` reported, `~$0.40` estimated, and `—` "no
  cost reported" for a CLI that reports none (Copilot, Codex), never `$0`.

## Alerts

`/attention`, the Alerts tab, last in the nav (first in the wrapped tab row on narrow screens, so its
badge stays in view), lists everything that needs a human, grouped by kind
in a fixed order. Empty sections are hidden:

1. **Login and quota errors**: one item per cause (`auth_required`, `provider_quota`, the
   harness's binary not found) and per harness (a Cursor login error is not Claude Code's), with
   the runs it failed folded in. "How to fix" opens the fix line in place (the same text as the
   CLI's hint, worded for that harness's CLI).
2. **Agent files that do not load**: one item per agent file the loader skipped (see
   [agents](agents.md)), with its file, source (builtin or user) and the loader's error. Coral; it
   leaves when the file loads again.
3. **Failed runs**: failed, timed-out and orphaned runs, one item per agent with a count.
4. **Needs review**: completed runs with a stored [review reason](#needs-review), one item per agent.
5. **Schedules paused or in error**: auto-paused schedules (`paused_reason`) and schedules whose
   last firing errored. A schedule paused by hand is not listed, nor one paused by a spent
   budget (its `paused_reason` names the budget; the budget's own item covers it).
6. **Link personas changed**: a schedule whose last run of a link agent started with a project
   agent file (`.claude/agents/<name>.md`) other than the schedule's previous run had. One item
   per schedule, opening the run; nothing is blocked.
7. **Budget warnings**: monthly budgets at or past `warn_percent`; a spent hard stop is coral.
8. **Repeated skipped busy**: a schedule whose last 3 or more firings were all `skipped_busy`
   (the `deferred` rows `scheduler.defer_busy` writes in between do not break the streak).

An item leaves when its cause is fixed: the agent ends a clean run, or its schedule is paused by
hand (run items); a later run ends without the login code; the agent file loads again; the
schedule is resumed or fires again (a persona item also leaves when the next run starts with the
same file); the spend drops below the warning or the month changes. Run, schedule and persona
items older than 48 hours are dropped too.

**Seen.** Each item has a check button that marks it seen; "Mark section seen" and "Mark all seen"
mark every item shown, and a toast offers Undo for about 8 seconds. A seen item moves to the
collapsible **Seen** group at the bottom ("seen hh:mm"); its pressed button un-sees it. The mark is
stored in the database (`attention_acks`), so it is the same in every browser and survives a
reload. It belongs to the item's latest event (the newest run of the agent, the newest firing of
the schedule, the budget's month and threshold, the run that started with a changed persona): a new
event brings the item back by itself, with a "New since seen hh:mm" pill. Login and quota errors,
agent files that do not load and a spent hard-stop budget cannot be marked seen; they leave only
when fixed.

The tab's badge counts unseen items, not runs. It is coral when a login or quota error, an agent
file that does not load or a spent hard stop is present, amber otherwise, and absent at 0.

## Trends

`/trends` (the **Clean runs** card of the Runs page) shows how the share of clean runs moves
over time, on the agent / project filter the page was opened with (`?agent=`, `?project=`; the
"opened with" chips remove them; a Runs filter with several values in one dimension opens the
trend unscoped in that dimension). `?range=` picks the period:

| `range` | Period | One point per |
|---|---|---|
| `1m` (default) | 30 days | UTC day |
| `3m` | 13 weeks | ISO week (Monday to Sunday, UTC) |
| `6m` | 26 weeks | ISO week |
| `1y` | 12 months | UTC month |

Every bucket of the period is on the axis, with or without runs. Counts are finished real runs
(gate runs left out, running runs not yet counted) by their start time and their stored review
verdict, the same as the KPI cards:

- **Clean rate by agent**: clean / finished per bucket, one thin line per agent and a thick line
  for all of them. A bucket without finished runs is a gap. The agent whose rate fell the most
  (at least 5 points between its first and last point) is drawn in the accent colour, with a
  line naming its most frequent reason among its last 10 reviews. A series with fewer than 3
  points is drawn as dots. When the first run of the filter falls inside the period, the
  buckets before it are one flat band ("no runs before 7 Sep"). Beside the chart, a table
  ranks every agent, lowest current clean rate first (rate, change over the period, runs, a
  0–100 % sparkline), with a find field. With up to 6 agents every line is drawn, unless several
  `?agent=` values are given (then those are the ticks, as below); above that,
  the chart draws at most 6 lines: "all agents" plus the agents ticked in the table, 5 at most,
  kept as a repeated `?agent=` (default: the most-worsening agent and the 4 lowest). Hovering
  or focusing a row highlights its line, ticked or not. A single `?agent=` keeps its filter
  meaning (the whole page on that agent); with several, the two charts below follow the ticked
  set, as the Runs filters do.
- **Finished runs per day / week / month**: stacked bars of clean, needs review and cancelled.
- **Why runs needed review**: one row per review reason with its count and its share of the
  runs that needed review in the period (a run can have several reasons); each row opens the
  Runs page on `?outcome=needs_review&reason=<id>` with the same filter.

With no finished run in the period, the page offers the 1-year view instead.

## Costs

`/costs` (the **Usage** tile of the Runs page opens it) shows where the money goes over time, across
every run. `?range=` is the same period selector as `/trends`, same UTC buckets. Runs count by
their start time, as budgets do.

- **KPIs**: spend this UTC month (gates included) against the global budget; the spend of the
  whole period with its average per bucket and its finished runs; the average cost of a
  finished real run of the period.
- **Ranked table**: one row per agent, project or model of the period (the split control in the
  table head, `?by=agent` by default, `project` or `model`; a run that mixed models counts under
  the one it asked for), ranked by spend: spent, share of the period total, finished runs and
  average per run, with a find field and a total row. Agent names open the agent, project and
  model names and runs counts open the Runs page filtered on them (`?project=`, `?model=`).
- **Spend per day / week / month**: stacked bars of the real runs' `cost_usd`. The ticked rows of
  the table are the segments, bottom to top in rank order, the first in the accent colour and
  the others faint; the unticked rows fold into one outlined "others" segment on top. Ticks are
  kept per split in `?agent=`, `?project=` (registry id) or `?model=`; without any, the top 5
  spenders are ticked; an empty `?agent=` ticks nothing and draws the total. Hovering or
  focusing a row (or a segment) highlights its segments. Labels at the right give each ticked
  row's total and the others'. A line under the panel title names the top spender and links to
  its runs. Gate runs are never in the bars: their spend is one line under the chart
  ("on runs · on gates").
- **Budget overlay**: the global monthly [budget](agents.md#monthly-budgets) as a dashed line
  and its `warn_percent` as a dotted one. With weekly or daily bars the line is the budget pro
  rata (a month = 365 / 12 days), so it marks where a bucket overspends. No budget: no lines,
  and the `budgets set` command to create one.

## Remote access

The dashboard is localhost only and has **no authentication**. It shows prompts, transcripts,
diffs, local paths and cost, and its agents and schedules pages can delete agents and change
schedules. Both scripts bind to the loopback interface (`--hostname 127.0.0.1`), so another
machine on the network gets "connection refused". A middleware (`apps/web/middleware.ts`) also
answers `403` to any request whose `Host` header is not `localhost`, `127.0.0.1` or `[::1]` on
the dashboard's port (4777, or `PORT`): a web page cannot reach it through DNS rebinding.

To open it from another machine, tunnel the port over SSH instead of exposing it:

```bash
ssh -L 4777:127.0.0.1:4777 <host>    # then browse http://localhost:4777 on this machine
```

## Needs review

One rule decides what needs a human: `reviewReasons()` in core. `RunManager` applies it once,
when a run reaches its terminal status, and stores the result on the row
(`review_reasons_json`, migration 9; older rows are backfilled when the database is opened).
`list_runs` (`needsReview`, `reviewReasons`), the status badges, the KPI cards, the agent stats
(`NEEDS_REVIEW_SQL`, a test on that column) and the schedule rows all read that stored value, so
there is no second copy of the rule to keep in step. A run needs review when it ended before
the agent chose to stop, or when something silently narrowed what it could do:

| Reason | When |
|---|---|
| `budget_exhausted` | `terminationReason` says the budget ran out (with or without a wrap-up pass); fix: [troubleshooting](troubleshooting.md#budget-exhausted-or-timed-out) |
| `timed_out` | the agent's `timeout_minutes` elapsed; fix: [troubleshooting](troubleshooting.md#budget-exhausted-or-timed-out) |
| `orphaned` | Duskfleet restarted while the run was in progress; see [troubleshooting](troubleshooting.md#context-exhausted-and-orphaned-runs) |
| `nonzero_exit` | the process exited with a code other than 0 |
| `failed` | any other failure (spawn error, no result line) |
| `permission_denied` | a tool call was refused: the allow-list is incomplete; fix: [troubleshooting](troubleshooting.md#permission-denial) |
| `context_exhausted` | structured signal that the context window ran out; see [troubleshooting](troubleshooting.md#context-exhausted-and-orphaned-runs) |
| `mcp_missing` | an allow-listed MCP server never mounted; fix: [troubleshooting](troubleshooting.md#permission-denial) |
| `sandbox_blocked` | Claude Code's sandbox blocked a network connection (structured `sandbox_violation` marker; the run note names the host). A blocked file write has no marker and is not detected; see [security](security.md#opt-in-sandbox-sandbox-true) |
| `empty_run` | the run completed with zero tool calls ("no work done"; the same signal the schedule auto-pause counts as empty). Structured only: the result text is never read |

A run that used tools but never edited a file (a read-only reviewer, a planner) is not empty
and stays green. Rows finished before `empty_run` existed keep the reasons they were stored with.

A completed run with a reason is **needs review** (amber), never plain green; a failed or
timed-out run is red and its badge title names the reasons. `cancelled` is not a reason: a
person did it, whatever the main pass had left behind (a cancel during the wrap-up pass keeps
`budget_exhausted` on the row but yields no reason). Running runs have none yet. The Clean
runs card splits finished runs three ways: clean, completed but to review, failed. The run detail opens with a "Needs review" callout listing the reasons and
what they imply (a timeout or a budget stop without wrap-up may have left half-done,
unrecorded work). The Schedules page shows, next to the outcome of the last tick, how the
run it started **ended**: `started` alone looked fine on 2026-10-14 while the run behind it
had died out of budget, and nobody noticed for 11 hours.

The dashboard never mutates runs or builtins: the Claude Code child processes belong to the
MCP server process, so cancelling goes through `cancel_run` (Cowork) or the CLI. Its writes are
the actions on user agent files (delete, unlink), on schedule rows (pause / resume, edit
when, delete, run now), all through the core API the MCP tools use, and the Settings page's edits of
`config/duskfleet.yaml` (core's `writeGlobalFile`).
