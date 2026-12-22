/**
 * @duskfleet/core public surface. Everything the MCP server, the CLI and the
 * web dashboard need is exported from here.
 */

export {
  agentWriteTarget,
  assertAgentFileFree,
  assertAgentIdFree,
  assertAgentWritable,
  assertSpecLoadable,
  createAgentFromFields,
  deleteSkippedUserAgentFiles,
  skippedUserAgentFiles,
  writeAgentAndVerify,
} from "./config/agent-create.js";
export {
  AGENT_ID_PATTERN,
  type AgentFieldSource,
  type AgentKind,
  type AgentSpec,
  accountNameSchema,
  agentDefinitionHash,
  agentFilePath,
  agentKind,
  agentSpecSchema,
  agentToSpec,
  assertAgentKind,
  assertSandboxSpec,
  assertWrapUpReserve,
  BOTH_PROJECT_AGENT_FIELDS,
  deleteAgentFile,
  deleteAgentFileAt,
  type EffectiveAgentFields,
  effectiveAgentFields,
  envPassthroughSchema,
  harnessNameSchema,
  type LinkToolCheck,
  type LinkToolGaps,
  linkProjectPath,
  linkToolCheck,
  linkToolGaps,
  linkToolWarnings,
  listProjectAgents,
  MAX_TIMEOUT_MINUTES,
  type ProjectAgentInfo,
  parseAgentSpec,
  projectAgentDefinitionHash,
  renderAgentMarkdown,
  sandboxAllowedDomainsSchema,
  skillsSchema,
  timeoutMinutesSchema,
  writeAgentFile,
  writeAgentFileAt,
} from "./config/agent-files.js";
export {
  type AgentLintProblem,
  assertAgentSpecClean,
  collapseHome,
  lintAgentSpec,
  lintText,
} from "./config/agent-lint.js";
export {
  AGENT_COLOURS,
  type AgentColour,
  type AgentMark,
  assertAgentColour,
  assertProjectColour,
  isAgentColour,
  isProjectColour,
  type MarkSubjects,
  type Marks,
  PREFERRED_PROJECT_COLOURS,
  PROJECT_COLOURS,
  type ProjectColour,
  type ProjectMark,
  pickAgentColour,
  pickColour,
  pickProjectColour,
  type Rng,
  resolveMarks,
  type StoredColours,
  seededRng,
} from "./config/colours.js";
export {
  EDITABLE_GLOBAL_KEYS,
  type EditableGlobalKey,
  type GlobalFileInfo,
  type GlobalValue,
  globalConfigPath,
  readGlobalFile,
  writeGlobalFile,
} from "./config/global-file.js";
export {
  ConfigFileError,
  type ConfigLocation,
  ConfigNotFoundError,
  type ConfigSource,
  dataDirFor,
  expandHome,
  findRepoRoot,
  guessAgentId,
  isDirectory,
  loadAgentDir,
  loadAgents,
  loadConfig,
  locateConfig,
  resolveConfigDir,
  skippedAgentError,
  splitFrontmatter,
} from "./config/loader.js";
export {
  dataDirFromEnv,
  type InitUserConfigResult,
  initUserConfig,
  type LocationContext,
  STARTER_CONFIG,
  userConfigDir,
  userDataDir,
} from "./config/locations.js";
export {
  claudeCodeAddArgs,
  desktopConfigPath,
  desktopSnippet,
  entryDirs,
  exportedDataDir,
  hostCliAddArgs,
  inNpxCache,
  type McpServerConfigInput,
  type McpServerEntry,
  mcpServerConfig,
  SERVER_NAME,
  type ServerEntryInput,
  serverEntry,
  serviceDirs,
  shellLine,
} from "./config/mcp-entry.js";
export {
  CLAUDE_PROJECT_AGENTS,
  CODEX_PROJECT_AGENTS,
  COPILOT_PROJECT_AGENTS,
  CURSOR_PROJECT_AGENTS,
  type ProjectAgentFolder,
  projectAgentFile,
} from "./config/project-agent-folder.js";
export {
  PROJECT_ID_PATTERN,
  projectIdFromPath,
  readUserProjects,
  realOrRaw,
  registryPath,
  sameDirectory,
  snapshotUserProjects,
  type UserProjectEntry,
  upsertUserProject,
} from "./config/project-files.js";
export {
  assertSkillsAvailable,
  prepareSkillBundle,
  type ResolvedSkill,
  resolveSkill,
  SKILL_NAME_PATTERN,
  type SkillBundle,
  type SkillSource,
  skillSearchDirs,
  skillsShadowedByProject,
} from "./config/skills.js";
export * from "./config/types.js";
export * from "./evals/llm-judge.js";
export * from "./evals/score.js";
export * from "./evals/types.js";
export {
  type AccountEnv,
  accountEnvFor,
  accountEnvRefusal,
  accountRefusal,
  assertAgentAccount,
  missingAccountEnv,
  withAccountEnv,
} from "./execution/account-env.js";
export {
  childEnv,
  DEFAULT_ENV_ALLOW,
  ENV_PASSTHROUGH_PATTERN,
  envNameMatches,
  mergeEnvPassthrough,
} from "./execution/child-env.js";
export {
  billingTypeOf,
  ClaudeCodeExecutor,
  type ClaudeCodeExecutorOptions,
  resolveClaudeBinary,
} from "./execution/claude-code.js";
export { cliVersionFrom } from "./execution/cli-version.js";
export {
  CODEX_NETWORK_NOTE,
  CODEX_SANDBOX_BY_MODE,
  CodexExecutor,
  type CodexExecutorOptions,
  resolveCodexBinary,
  tomlString,
} from "./execution/codex.js";
export {
  type CodexStreamState,
  type CodexTurnEnd,
  codexTurnUsage,
  createCodexState,
  ingestCodexLine,
  isCodexSessionNotFound,
} from "./execution/codex-jsonl.js";
export {
  COPILOT_PERSONA_AGENT,
  CopilotExecutor,
  type CopilotExecutorOptions,
  copilotEnv,
  copilotMcpServersToDisable,
  resolveCopilotBinary,
} from "./execution/copilot.js";
export {
  type CopilotResultLine,
  type CopilotStreamState,
  copilotToolSummary,
  copilotUsageByModel,
  createCopilotState,
  ingestCopilotLine,
  isCopilotSessionNotFound,
} from "./execution/copilot-jsonl.js";
export { COPILOT_RULE_SHAPES, copilotRuleRefusal } from "./execution/copilot-rules.js";
export {
  CURSOR_MCP_DENY,
  CURSOR_WRITE_DENY,
  CursorExecutor,
  type CursorExecutorOptions,
  cursorConfigDir,
  cursorPermissions,
  cursorPrompt,
  cursorSessionExists,
  resolveCursorBinary,
  writeCursorConfig,
} from "./execution/cursor.js";
export { CURSOR_RULE_SHAPES, cursorRuleRefusal } from "./execution/cursor-rules.js";
export {
  type CursorStreamState,
  createCursorState,
  cursorUsage,
  ingestCursorLine,
} from "./execution/cursor-stream.js";
export {
  FREEHAND_MAX_BODY_CHARS,
  FREEHAND_UNFENCED_NOTE,
  FreehandExecutor,
  type FreehandExecutorOptions,
  freehandHome,
  freehandSessionExists,
  resolveFreehandBinary,
  writeFreehandInstructions,
} from "./execution/freehand.js";
export {
  createFreehandState,
  type FreehandStreamState,
  freehandUsage,
  ingestFreehandLine,
  isFreehandSessionNotFound,
} from "./execution/freehand-jsonl.js";
export {
  assertAgentFitsHarness,
  builtinHarnesses,
  CLAUDE_CAPABILITIES,
  CODEX_CAPABILITIES,
  CODEX_HARNESS,
  CODEX_NETWORK_GRANT,
  COPILOT_CAPABILITIES,
  COPILOT_HARNESS,
  CURSOR_CAPABILITIES,
  CURSOR_HARNESS,
  effortRefusal,
  FREEHAND_CAPABILITIES,
  FREEHAND_HARNESS,
  FREEHAND_UNFENCED_GRANT,
  HARNESS_CAPABILITY_KEYS,
  type HarnessCapabilities,
  type HarnessLookup,
  HarnessRegistry,
  harnessBudgetRefusal,
  harnessGrantWarnings,
  harnessOf,
  harnessRefusal,
  linkBodyRefusal,
  linkFolder,
  linkRefusal,
  projectAgentFolderOf,
  projectAgentGuidance,
  SHIPPED_HARNESSES,
  startedSessionId,
} from "./execution/harness.js";
export * from "./execution/harness-failures.js";
export {
  CappedLogWriter,
  capEventJson,
  DEFAULT_MAX_EVENT_BYTES,
  DEFAULT_MAX_LOG_BYTES,
  LOG_TRUNCATED_LINE,
  LOG_TRUNCATED_TYPE,
  type LogMetadata,
  logMetadata,
  truncationMarker,
} from "./execution/log-caps.js";
export { mergeSubagent, needsRepair, sameSubagent, subagentsFromLog } from "./execution/log-replay.js";
export { allowListedMcpPrefixes, mcpToolPrefix, missingMcpServers } from "./execution/mcp.js";
export { parseProcessTable, snapshotTree, treeTargets } from "./execution/process-tree.js";
export { type ResumeCommandContext, resumeCommand, shellArg } from "./execution/resume-command.js";
export {
  SANDBOX_DOMAIN_PATTERN,
  SANDBOX_VIOLATION_KIND,
  type SandboxSupport,
  sandboxSettings,
  sandboxSupport,
} from "./execution/sandbox.js";
export {
  DEFAULT_PATH_DIRS,
  effectivePath,
  isMinimalPath,
  pathDefaulted,
  withEffectivePath,
} from "./execution/search-path.js";
export {
  cleanHandBack,
  createStreamState,
  ingestLine,
  isRawHandBack,
  isSessionNotFound,
  looksLikeContextExhaustion,
  type ParsedResult,
  type StreamState,
} from "./execution/stream-json.js";
export * from "./execution/types.js";
export { escapeCmdArgument, isBatchFile, type SpawnPlan, spawnPlan } from "./execution/win-cmd.js";
export {
  type CheckoutSnapshot,
  captureRunDiff,
  DIFF_MAX_COMMITS,
  DIFF_MAX_COUNTED_BYTES,
  DIFF_MAX_COUNTED_FILES,
  DIFF_MAX_FILES,
  DIFF_MAX_PATCH_BYTES,
  DIFF_TIME_BUDGET_MS,
  type DiffFile,
  type DiffFileStatus,
  gitEnv,
  headSha,
  parseNameStatus,
  parseNumstat,
  parseWorktreeList,
  type RunDiff,
  snapshotCheckout,
  type WorktreeDiff,
} from "./git/diff.js";
export * from "./observability/artifacts.js";
export * from "./observability/billing.js";
export * from "./observability/failure.js";
export * from "./observability/run.js";
export {
  BUDGET_SCOPES,
  type Budget,
  BudgetError,
  type BudgetInput,
  type BudgetScope,
  type BudgetSource,
  type BudgetState,
  type BudgetStatus,
  budgetForScope,
  budgetLabel,
  budgetPauseReason,
  budgetStatus,
  budgetStatuses,
  budgetStatusOf,
  DEFAULT_UNPRICED_POLICY,
  DEFAULT_WARN_PERCENT,
  isBudgetPause,
  scopeRunPath,
  UNPRICED_POLICIES,
  type UnknownCostRow,
  type UnknownCostRun,
  type UnpricedPolicy,
  unknownCostRuns,
  utcMonthStart,
  validateBudgetInput,
} from "./orchestration/budget.js";
export { BusyError } from "./orchestration/busy.js";
export { DailyCapError, utcDayStart } from "./orchestration/daily-cap.js";
export { ProjectValidationError, validateProjectPath } from "./orchestration/project-validation.js";
export {
  agentBudget,
  budgetPlan,
  type ContinueRunInput,
  continueMismatch,
  mergeResults,
  type ResumeRunInput,
  RunManager,
  type RunManagerOptions,
  resumePrompt,
  type StartRunInput,
  WRAP_UP_PROMPT,
} from "./orchestration/run-manager.js";
export { assertTransition, IllegalTransitionError } from "./orchestration/run-state.js";
export { allowListedMcpMissing, summarizeToolInput } from "./orchestration/tool-summary.js";
export {
  assertCronFires,
  assertTimeZone,
  CronError,
  type CronSpec,
  describeCron,
  localParts,
  nextFire,
  parseCron,
} from "./scheduler/cron.js";
export {
  assertCommandGateAllowed,
  assertOneSchedulePerAgent,
  autoPauseReason,
  COMMAND_GATES_OFF,
  commandGateRefusal,
  createSchedule,
  DEFAULT_TIME_ZONE,
  effectiveOnFailure,
  formatHolder,
  nextRunAtFor,
  parseHolder,
  processIdentity,
  type ScheduleRunState,
  type SchedulerRole,
  scheduleProjectId,
  scheduleRunState,
  updateSchedule,
  validateScheduleInput,
  willResume,
} from "./scheduler/crud.js";
export {
  evaluateGate,
  type GateVerdict,
  gateSaysNoWork,
  runCommandGate,
  validateGate,
} from "./scheduler/gate.js";
export {
  computeIdleStats,
  DEFAULT_NOOP_PATTERN,
  type IdleStats,
  isNoopRun,
  NOOP_TEXT_LIMIT,
  parseNoopPattern,
  scheduleIdleStats,
} from "./scheduler/idle.js";
export { attachLastRun, type RunSummarySource, type ScheduleWithLastRun } from "./scheduler/last-run.js";
export { type FireResult, Scheduler, type SchedulerOptions, type SchedulerStatus } from "./scheduler/scheduler.js";
export * from "./scheduler/types.js";
export { type AttentionAck, AttentionAckRepository } from "./storage/attention-acks.js";
export { BudgetRepository } from "./storage/budgets.js";
export {
  ColourRepository,
  colourNewAgent,
  colourUpdatedAgent,
  forgetAgentColour,
  type MarkKind,
  markColours,
  setAgentColour,
  setProjectColour,
} from "./storage/colours.js";
export {
  COST_SPLITS,
  type CostSeries,
  type CostSeriesFilter,
  type CostSplitBy,
  costSeries,
} from "./storage/costs.js";
export { BUSY_TIMEOUT_MS, migrationDigests, openDatabase } from "./storage/db.js";
export {
  type ListRunsFilter,
  NEEDS_REVIEW_SQL,
  RUN_OUTCOMES,
  type RunOutcome,
  type RunPatch,
  RunRepository,
} from "./storage/runs.js";
export { type EndedRunFacts, parseGate, ScheduleRepository } from "./storage/schedules.js";
export {
  type OutcomeCounts,
  type OutcomeSeries,
  type OutcomeSeriesFilter,
  outcomeSeries,
  recentReviewReasons,
  TREND_RANGE_SPEC,
  TREND_RANGES,
  type TrendBucket,
  type TrendRange,
  trendBuckets,
} from "./storage/trends.js";

export { type LogLevel, logger, parseLogLevel, setDefaultLogLevel } from "./util/log.js";
