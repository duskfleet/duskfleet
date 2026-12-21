# Freehand CLI fixtures

Real runs of **freehand 0.1.6** (PyPI package `freehand-ai`) on macOS, captured on 2026-12-21 for the
Freehand harness (issue #668, which holds the full table of what was tried). They are the contract the
adapter's parser is written against; tests replay them through `fake-freehand.js` and never launch the
real CLI.

Every run used a scratch git project, an empty directory as `FREEHAND_HOME` and a local Ollama model
through `--provider openai-chat --api-base http://localhost:11434/v1 --model qwen3.5`, so nothing was
billed. `<name>.jsonl` is stdout of `freehand -p "<task>" --json`.

- `run.jsonl`: a task that needs one command, exit 0.
- `resume.jsonl`: the same session with `--resume <id> -p -`, the task on stdin, exit 0. `usage` is
  cumulative over the session, `status` is `replied`.
- `unreachable.jsonl`: nothing listening at the API address, exit 1.
- `hook-blocked.jsonl`: a `pre_bash` hook that refuses `rm`. The first nine events only: on its next
  turn the model deleted the file with `python3 -c "import os; os.remove(...)"`, which is why a hook is
  not offered as a permission system.

Seen, and written by `fake-freehand.js` itself because the issue quotes them without the whole line:

- `--resume` of an unknown id: exit 2, no JSON event, `No single session matches '<id>'` on stderr;
- no credentials: exit 2, one `result` event with `status: "error"` and "Not signed in" (no
  `session` event, no `usage`).

Read in Freehand's source at tag `v0.1.6`, not seen in a run: the statuses that exit 0 without a
finished task (`stopped_max_turns`, `stopped_max_cost`, `stopped_refusal`, `context_full`),
`stopped_usage_limit` (exit 1), the session's counters in `sessions/<id>/.state/meta.json`
(`cost_known: false` once a model call had no known price), and that each `bash` command starts in a
session of its own. **No run on a priced provider was captured**: a `cost_usd` above zero is only
known from the source (Freehand's own price table).

## Redactions

The home became `<FREEHAND_HOME>`, the project `<project>`, the user name `<you>`. Nothing else was
edited.
