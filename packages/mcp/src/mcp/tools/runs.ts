import {
  costTotals,
  EFFORT_LEVELS,
  RUN_STATUSES,
  RUN_TITLE_MAX,
  type Run,
  type RunAgent,
  resumeCommand,
  runCostLabel,
  runLabel,
  subagentView,
  summarizeRun,
} from "@duskfleet/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorResult, jsonResult, type ToolContext } from "../server.js";

const MAX_WAIT_SECONDS = 300;
const OUTPUT_LIMIT = 8_000;

function presentRun(run: Run, includeOutput: boolean, ctx: ToolContext) {
  const { rawResultJson, resultText, ...rest } = run;
  return {
    ...rest,
    /** What costUsd is: "Cost" (billed on an API key) or "API value" (subscription, not billed). */
    costLabel: runCostLabel(run.billingType),
    /** What to list the run under: its title, else the first prompt line. */
    label: runLabel(run),
    /** The run's own harness's resume form, to run inside the project; null without a session or a known harness. */
    resumeCommand: resumeCommand(run, { dataDir: ctx.runs.config.dataDir }),
    resultText: includeOutput
      ? resultText
      : resultText && resultText.length > 300
        ? resultText.slice(0, 297) + "..."
        : resultText,
    resultTruncated: includeOutput && resultText !== null && resultText.length > OUTPUT_LIMIT,
    ...(includeOutput && resultText && resultText.length > OUTPUT_LIMIT
      ? { resultText: resultText.slice(0, OUTPUT_LIMIT) }
      : {}),
  };
}

/** Subagent rows are small except for prompt and report; those are shortened unless output was asked for. */
function presentSubagent(s: RunAgent, includeOutput: boolean) {
  // Same names as the CLI run-info (subagentView): the largest strings are sent, and clipped, once.
  return subagentView(s, (t) => (includeOutput || !t || t.length <= 300 ? t : t.slice(0, 297) + "..."));
}

export function registerRunTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "run_agent",
    {
      title: "Run agent",
      description:
        "Launch a Claude Code agent against a local project. The project directory becomes the working directory, " +
        "so the project's CLAUDE.md, .claude/ settings, skills and agents apply. Returns the run immediately " +
        "(status running) unless wait_seconds is given, in which case it waits up to that long for completion. " +
        "Poll with get_run afterwards. With resume_run_id the new prompt continues that ended run's Claude session " +
        "(same agent, project and agent definition; otherwise a fresh session and a note in the run's events).",
      inputSchema: {
        prompt: z.string().min(1).describe("The task for the agent"),
        title: z
          .string()
          .optional()
          .describe(
            `What the run is for, e.g. 'fix #381' (at most ${RUN_TITLE_MAX} characters, trimmed; empty = none). Runs are listed under it instead of the first prompt line`,
          ),
        project_path: z
          .string()
          .optional()
          .describe(
            "Absolute path of the project (or ~/...); a registered project id is accepted too. Mutually exclusive with project_id",
          ),
        project_id: z
          .string()
          .optional()
          .describe(
            "Id of a project from list_projects. Optional when the agent is bound to a project (list_agents → project)",
          ),
        agent_id: z
          .string()
          .optional()
          .describe("Agent id from list_agents; required unless duskfleet.yaml sets default_agent"),
        model: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Claude model alias or id, e.g. 'sonnet', 'opus'. Omit to use the agent/CLI default"),
        effort: z
          .enum(EFFORT_LEVELS)
          .optional()
          .describe(
            "Reasoning effort for this run only, over the agent's effort (passed to the agent's harness CLI; refused on a harness without effort). Omit for the agent's effort, else the CLI default",
          ),
        resume_run_id: z
          .string()
          .optional()
          .describe(
            "Continue the Claude session of this ended run (get_run / list_runs id) with the new prompt. Agent and project default to that run's; refused for a cancelled, running or context-exhausted run. When the agent, the project path or the agent definition no longer match, or Claude Code no longer has the session, the run starts a fresh session and says so in a note",
          ),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(`Wait up to N seconds (max ${MAX_WAIT_SECONDS}) for the run to finish`),
      },
    },
    async (args) => {
      try {
        const input: Parameters<typeof ctx.runs.startRun>[0] = { prompt: args.prompt };
        if (args.project_path !== undefined) input.projectPath = args.project_path;
        if (args.project_id !== undefined) input.projectId = args.project_id;
        if (args.agent_id !== undefined) input.agentId = args.agent_id;
        if (args.model !== undefined) input.model = args.model;
        if (args.effort !== undefined) input.effort = args.effort;
        if (args.title !== undefined) input.title = args.title;
        let run =
          args.resume_run_id !== undefined
            ? await ctx.runs.continueRun({ ...input, runId: args.resume_run_id })
            : await ctx.runs.startRun(input);
        if (args.wait_seconds) {
          run = await ctx.runs.waitForRun(run.id, args.wait_seconds * 1000);
        }
        return jsonResult(presentRun(run, Boolean(args.wait_seconds), ctx));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_run",
    {
      title: "Get run",
      description:
        "Fetch a run by id: status, timings, Claude session id, model, tokens, cost, tool calls, errors, " +
        "the command to resume the session and the subagents it delegated to (one entry per Agent call: type, brief, " +
        "report, tools, model, tokens), and `diff`: what the run changed in a git checkout (files, lines added / deleted, path of the patch), `artifacts`: what it produced ({kind: pr, value: the PR URL, source: tool_result | result_text}), and the raw log's logBytes, logSha256 and logTruncated (set when the run ends), and for a link `projectAgentHash` (its project agent file at start) with `projectAgentChange` ({previousRunId, previousHash, hash, changed} against the schedule's previous run, or null). Set include_output to get the full final message, full subagent briefs and reports, and the event timeline.",
      inputSchema: {
        run_id: z.string().describe("Run id returned by run_agent or list_runs"),
        include_output: z.boolean().optional().describe("Include the full final message and the event timeline"),
      },
    },
    async ({ run_id, include_output }) => {
      const run = ctx.runs.getRun(run_id);
      if (!run) return errorResult(`run not found: ${run_id}`);
      const view = presentRun(run, Boolean(include_output), ctx);
      const subagents = ctx.runs.agents(run_id).map((s) => presentSubagent(s, Boolean(include_output)));
      /** The run that continued this one's session after a budget / timeout failure (on_failure: resume_once), or null. */
      const resumedByRunId = ctx.runs.resumedBy(run_id)?.id ?? null;
      /** The runs that continued this one's session (run_agent resume_run_id, a schedule's continue), oldest first. */
      const continuedByRunIds = ctx.runs.continuedBy(run_id).map((r) => r.id);
      /** What the run changed in its git checkout (files, line counts, patch path), or null. */
      const diff = ctx.runs.diff(run_id);
      /** What the run produced (run_artifacts): today the PRs it opened. */
      const artifacts = ctx.runs.artifacts(run_id).map(({ kind, value, source }) => ({ kind, value, source }));
      /** A scheduled link: its project agent file against the schedule's previous run, or null. */
      const projectAgentChange = ctx.runs.projectAgentChange(run);
      const out = { ...view, projectAgentChange, resumedByRunId, continuedByRunIds, diff, artifacts, subagents };
      return jsonResult(include_output ? { ...out, events: ctx.runs.events(run_id) } : out);
    },
  );

  server.registerTool(
    "list_runs",
    {
      title: "List runs",
      description:
        "List recent runs, newest first, with optional filters. `cost` sums the listed runs' costUsd by billing type: " +
        "apiUsd is billed on an API key, subscriptionUsd is the API value of subscription usage (not money paid); " +
        "heading / note / column give the wording to use (e.g. 'Usage (API value)', never 'Spent', when all runs are subscription).",
      inputSchema: {
        status: z.enum(RUN_STATUSES).optional().describe("Only runs in this status"),
        kind: z
          .enum(["run", "gate"])
          .optional()
          .describe("Only real runs, or only schedule gate-agent runs; both by default"),
        agent_id: z.string().optional().describe("Only runs of this agent (id from list_agents)"),
        project_path: z.string().optional().describe("Exact resolved project path"),
        limit: z.number().int().min(1).max(200).optional().describe("Default 20"),
      },
    },
    async (args) => {
      const filter: Parameters<typeof ctx.runs.listRuns>[0] = {};
      if (args.status !== undefined) filter.status = args.status;
      if (args.kind !== undefined) filter.kind = args.kind;
      if (args.agent_id !== undefined) filter.agentId = args.agent_id;
      if (args.project_path !== undefined) filter.projectPath = args.project_path;
      if (args.limit !== undefined) filter.limit = args.limit;
      const runs = ctx.runs.listRuns(filter);
      // Linked retries both ways: a run that was resumed points at its retry, the retry at its origin.
      const resumedBy = ctx.runs.resumedByMany(runs.map((r) => r.id));
      return jsonResult({
        active: ctx.runs.activeCount(),
        // The listed costs summed by billing type, with their wording: subscription costs are API value, not money.
        cost: costTotals(runs),
        runs: runs.map((r) => ({ ...summarizeRun(r), resumedByRunId: resumedBy.get(r.id) ?? null })),
      });
    },
  );

  server.registerTool(
    "cancel_run",
    {
      title: "Cancel run",
      description: "Stop a running run (SIGTERM, then SIGKILL after a grace period). The run is recorded as cancelled.",
      inputSchema: { run_id: z.string().describe("Run id returned by run_agent or list_runs") },
    },
    async ({ run_id }) => {
      try {
        ctx.runs.cancelRun(run_id);
        const run = await ctx.runs.waitForRun(run_id, 8_000);
        return jsonResult(presentRun(run, false, ctx));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
