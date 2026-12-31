import { Plugin } from "@opencode/plugin";

import {
  createOpenCodeGoTokenProvider,
  createOpenRouterTokenProvider,
  isAutoModelSelection,
  isLocalHost,
  OPENCODE_GO_DEFAULT_DECISION_MODEL,
  OPENROUTER_DEFAULT_DECISION_MODEL,
  resolveConfig,
  resolveOpenCodeGoModel,
  resolveOpenRouterModel,
  SKILL_SUGGEST_MIN_SCORE,
} from "./provider";
import { registerObscuraIntegration, resolveObscuraConfig } from "./obscura";
import { MAX_AUDIT_CHARS, humanizationNoteFor, humanizeRequest } from "./humanizer";
import type { EmbeddingsConfig } from "./provider";
import { configureInferenceGate } from "./runtime";
import {
  COMPACT_FOLD_BATCH_CHARS,
  COMPACT_FOLD_BATCH_MIN,
  COMPACT_KEEP_RECENT,
  COMPACT_MAX_PRESERVED,
  COMPACT_MIDTURN_MIN_MESSAGES,
  COMPACT_MIN_MESSAGES,
  CONFIDENCE_TOOL,
  EDIT_TOOLS,
  HUMANIZE_TOOL,
  LOOP_FLUSH_THRESHOLD,
  LOOP_LEXICAL_SKIP_SIMILARITY,
  LOOP_LEXICAL_WARN_SIMILARITY,
  LOOP_MIN_CALLS,
  LOOP_REWARN_AFTER,
  LOOP_WINDOW,
  loopTruncate,
  MEMORY_FORGET_TOOL,
  MEMORY_TOOL,
  SEMANTIC_SEARCH_TOOL,
  SHELL_ACTIONS,
  SHORT_TERM_PLAN_TOOL,
  SHORT_TERM_PROGRESS_TOOL,
  SHORT_TERM_REMINDER_TOOL,
  SKILL_SUGGEST_MAX,
  SKILL_TOOL,
  TASK_TYPE_TOOL,
  USER_MEMORY_FORGET_TOOL,
  USER_MEMORY_TOOL,
  applyConfidenceFinalAnswer,
  assessConfidence,
  buildConfidenceFinalKeepGoingNote,
  buildConfidenceFinalLimitNote,
  buildConfidenceFinalStopNote,
  buildConfidenceStageNote,
  buildLoopWarning,
  buildTextLoopWarning,
  findTextLoopEndingAt,
  confidenceCheckLimit,
  confidenceNextNote,
  createConfidenceRequestState,
  describeConfidenceAssessment,
  buildSkillSuggestionBlock,
  buildShortTermMemoryNote,
  buildWorkflowTaskAlreadyClassifiedResult,
  buildWorkflowTaskNote,
  buildWorkflowTaskRequestNote,
  buildWorkflowTaskToolResult,
  classifyWorkflowTask,
  clipChars,
  contentToText,
  createDangerScoreCache,
  createRequestDecisionCache,
  createSystemOneDecisionClient,
  dropOrphanToolParts,
  WORKFLOW_TASK_SUMMARY_MAX_CHARS,
  findExactLoop,
  findLoopCandidate,
  findSyntaxErrors,
  historyMessageKey,
  isConfidenceFinalGateQuestion,
  isFoldBlock,
  isStructuralMessage,
  latestUserMessage,
  latestUserPromptKey,
  loadedSkillIds,
  loopCallDetail,
  loopCallKey,
  loopOutputLexicalSimilarity,
  loopResultDetail,
  loopResultKey,
  mergeHistoryBlock,
  midTurnToolKeepIds,
  parseConfidenceFinalGateAnswer,
  partitionCompactionTail,
  planConfidenceStageCall,
  preservedVerbatimCopy,
  proseOfMessage,
  recentProseContext,
  recordConfidenceResult,
  requiredConfidenceStage,
  resumeConfidenceRequestState,
  shortTermMemoryEligible,
  scoreCommandDanger,
  SHELL_GUARD_THRESHOLD,
  TEXT_LOOP_MIN_SPAN,
  TEXT_LOOP_TAIL_WINDOW,
  skillSuggestionLine,
} from "./decision";
import {
  buildBurstNote,
  burstTaskEligible,
  createPrimarySessionResolver,
  refreshBurstMultiLimit,
  registerBurstAgents,
  registerBurstEnforcement,
  registerBurstFetcherScopeGuard,
  registerBurstIdle,
  registerBurstNote,
  resolveBurstConfig,
} from "./burst";
import type {
  ConfidenceRequestState,
  ConfidenceVerdict,
  HistoryFoldState,
  LoopCall,
  TextLoopMatch,
  RequestDecisionCache,
  SkillCandidate,
  SkillSuggestion,
  WorkflowTaskType,
} from "./decision";
import {
  EMBEDDINGS_PREFETCH_MAX_TEXTS,
  HISTORY_RELEVANCE_MIN_SCORE,
  LOOP_RESULT_SIMILARITY,
  SEARCH_DEFAULT_TOP_K,
  SEARCH_MAX_TOP_K,
  appendProjectMemoryFacts,
  appendUserMemoryFacts,
  buildHistoryDigest,
  captureShortTermPlanFromThought,
  createEmbeddingClient,
  ensureProjectMemoryFile,
  ensureShortTermMemory,
  flushShortTermCapture,
  formatShortTermFindings,
  formatShortTermPlan,
  scheduleShortTermCapture,
  shortTermPlanSummary,
  updateShortTermProgress,
  writeShortTermPlan,
  ensureUserMemoryFile,
  filterDurableProjectFacts,
  forgetProjectMemoryFact,
  forgetUserMemoryFact,
  healProjectMemoryFile,
  healUserMemoryFile,
  historyEmbeddingText,
  loopOutputSimilarity,
  memoryDurabilityEmbeddingTexts,
  projectAIDirectory,
  projectMemoryEmbeddingTexts,
  rankHistoryMessages,
  retrieveProjectMemory,
  retrieveUserMemory,
  scheduleProjectMemoryCapture,
  scheduleUserMemoryCapture,
  scoreFetcherContentRelevance,
  selectSkillsSemantically,
  semanticSearchProject,
  skillEmbeddingDocument,
  userMemoryEmbeddingTexts,
  userPreferenceEmbeddingTexts,
  wrapLanguageModelWithSemanticCache,
} from "./embed";
import type { EmbeddingRole, EmbeddingTask, MemoryForgetOutcome, MemoryWriteResult } from "./embed";
import {
  TOOL_SEARCH_DEFAULT_LIMIT,
  TOOL_SEARCH_NAME_PREVIEW,
  TOOL_SEARCH_TOOL,
  createToolSearch,
  isCoreTool,
} from "./search";
import {
  buildTinyEnhancerBlock,
  buildTinyReminder,
  enhanceTinyToolResult,
  extractTinyHistoryFacts,
  noteTinyModelEndpoint,
  resolveTinyModelTarget,
  resolveTinyTask,
  tinyCompactionPlan,
} from "./enhancer";
import type { TinyCompactionPlan, TinyModelTarget, TinyTaskKind } from "./enhancer";

// ============ PROJECT AGENT-DOCS NUDGE (AGENTS.md / .ai) ============
// It has become a convention for repositories to carry agent guidance at
// their root: an AGENTS.md file (the cross-agent standard, optionally also
// nested per subdirectory) or a .ai/ directory of structure and style notes.
// A model that never looks at them works against the project's own rules, so
// on the INITIAL prompt of a conversation — and only there — this feature
// checks the project directory for the two standard locations and, when
// guidance exists, injects a short system note asking the model to read it
// before starting the task. The note rides every model call of that opening
// turn and is never fed again afterwards: follow-up prompts steer a task
// already underway, and repeating the same pointer on each of them would
// only spend tokens on guidance the model was already told to apply. The
// check itself is a deterministic filesystem stat, not a classifier
// decision: it costs nothing beyond the first model call of a session, and
// a repository without guidance gets no note at all.

interface AgentDocsFound {
  agentsMd: boolean;
  aiDir: boolean;
}

// Checks the project root for agent guidance: an AGENTS.md file (lowercase
// agents.md counts too, for case-sensitive filesystems) and a non-empty .ai/
// directory. Only existence is checked — the note points the model at the
// files, it does not inline them; their size and content stay the project's
// own choice, read on demand through the agent's file tools.
async function detectAgentDocs(directory: string | undefined): Promise<AgentDocsFound> {
  const found: AgentDocsFound = { agentsMd: false, aiDir: false };
  if (!directory) return found;
  try {
    const { stat, readdir } = await import("node:fs/promises");
    for (const name of ["AGENTS.md", "agents.md"]) {
      try {
        if ((await stat(`${directory}/${name}`)).isFile()) {
          found.agentsMd = true;
          break;
        }
      } catch {
        // not there (or unreadable): the next candidate may still be
      }
    }
    try {
      if ((await readdir(`${directory}/.ai`)).length > 0) found.aiDir = true;
    } catch {
      // missing, or .ai is a file rather than a directory: no guidance there
    }
  } catch {
    // filesystem unavailable: fail to no guidance, never to a broken request
  }
  return found;
}

// The injected note, naming only what was actually found. It asks the model
// to read the guidance itself rather than inlining any of it, and mentions
// the per-subdirectory convention so the model also checks for an AGENTS.md
// in the directories it works in.
function buildAgentDocsNote(found: AgentDocsFound): string {
  const targets: string[] = [];
  if (found.agentsMd) targets.push("`AGENTS.md`");
  if (found.aiDir) targets.push("the `.ai/` directory");
  if (targets.length === 0) return "";
  const pronoun = targets.length === 1 ? "it" : "them";
  return (
    `[Project guidance]: This repository provides agent guidance in ${targets.join(" and ")}. ` +
    `Read ${pronoun} now, before starting the task, and follow the structure, conventions and rules described there for the rest of this conversation. ` +
    `Subdirectories may carry their own AGENTS.md covering the areas they contain: check for one when you start working in a new directory. ` +
    `This note is shown only on this initial prompt and is not repeated later.`
  );
}

// Tells the model that semantic retrieval is available and when it beats the
// literal search tools. The tool schema alone says what the tool does; this
// note says to reach for it first on concept-level lookups, which is the
// behavior that actually saves the grep/list/read round-trips.
function buildSemanticSearchNote(): string {
  return (
    `[Semantic search]: The \`${SEMANTIC_SEARCH_TOOL}\` tool is available in this project. ` +
    `Use it when you need to find where a concept, behavior or decision is handled but do not know the exact identifier: ` +
    `describe the intent in natural language instead of guessing grep terms. ` +
    `Reach for grep when you already know the exact text to match, and read when you need a whole file. ` +
    `This note is shown only on this initial prompt and is not repeated later.`
  );
}

interface ProjectNoteOptions {
  agentDocs: boolean;
  semanticSearch: boolean;
}

// The opening-turn orientation note. It combines the guidance pointer and the
// semantic-search advice into one system message, so the model pays for the
// pointers once per conversation instead of on every prompt. Each part is
// independently gated and an empty combination produces no note at all.
function buildProjectNote(found: AgentDocsFound, options: ProjectNoteOptions): string {
  const parts: string[] = [];
  if (options.agentDocs) {
    const docs = buildAgentDocsNote(found);
    if (docs) parts.push(docs);
  }
  if (options.semanticSearch) parts.push(buildSemanticSearchNote());
  return parts.join("\n\n");
}

// The platform's question tool returns either a plain string or a content
// array; append the gate note to whichever shape the host produced without
// replacing the answer the model needs to read.
function appendToolResultNote(result: any, note: string): any {
  if (typeof result === "string") return `${result}\n\n${note}`;
  if (!result || typeof result !== "object" || !("content" in result)) return result;
  const content = (result as any).content;
  if (typeof content === "string") return { ...result, content: `${content}\n\n${note}` };
  if (Array.isArray(content)) {
    const parts = [...content];
    const last = parts[parts.length - 1];
    if (last && typeof last === "object" && typeof last.text === "string") {
      parts[parts.length - 1] = { ...last, text: `${last.text}\n\n${note}` };
    } else {
      parts.push({ type: "text", text: note });
    }
    return { ...result, content: parts };
  }
  return result;
}

// Per-request confidence state and the final gate live in decision.ts; the
// plugin keeps one state object per session and applies the gate answer here.
export default Plugin.define({
  id: "cardinal",

  async setup(ctx) {
    // ---- BURST MODE ----
    // Burst Mode is independent of the System One endpoints: it registers native
    // subagents (`burst-explore` and `burst-worker`, plus the optional
    // `burst-fetcher` when Obscura is enabled) and lets the host's `subagent`
    // tool open child sessions.
    // A configured provider enables it automatically; `enabled: true` without
    // one reuses the main session's model. With neither, `burstConfig` stays
    // null and nothing is registered, so the main agent keeps working alone.
    const burstConfig = resolveBurstConfig((ctx.options as Record<string, unknown> | undefined)?.burst, (message) =>
      console.warn(`[Burst Mode]: ${message}`),
    );
    // ---- OBSCURA INTEGRATION ----
    const obscuraConfig = resolveObscuraConfig(
      (ctx.options as Record<string, unknown> | undefined)?.obscura,
      (message) => console.warn(`[Obscura]: ${message}`),
    );
    let obscuraActive = false;
    if (obscuraConfig) {
      try {
        await registerObscuraIntegration(ctx, obscuraConfig);
        obscuraActive = true;
        const mode = obscuraConfig.remote ? "remote" : "local";
        const endpoint = obscuraConfig.remote
          ? obscuraConfig.baseURL ?? obscuraConfig.cdpURL ?? obscuraConfig.mcp.remoteURL ?? "Obscura"
          : `CDP port ${obscuraConfig.port}`;
        console.log(
          `[Obscura]: Enabled (${mode} ${endpoint}, MCP ${obscuraConfig.mcp.mode}` +
            `${obscuraConfig.mcp.remoteURL ? ` @ ${obscuraConfig.mcp.remoteURL}` : ""}).`,
        );
      } catch (error) {
        console.warn(
          `[Obscura]: Could not register the integration (${error instanceof Error ? error.message : String(error)}); Obscura is off.`,
        );
      }
    }
    // Enable optional burst-fetcher agent when both Burst and Obscura are active
    if (obscuraActive && burstConfig) {
      burstConfig.fetcher = true;
    }
    let burstActive = false;
    if (burstConfig) {
      try {
        const resolved = await registerBurstAgents(ctx, burstConfig);
        burstActive = true;
        console.log(
          `[Burst Mode]: Enabled via ${burstConfig.provider ?? "the main session's model"}` +
            `${resolved ? ` (${resolved.providerID}/${resolved.id})` : ""}` +
            `${burstConfig.fetcher ? ", fetcher enabled" : ""}` +
            `${burstConfig.multiLimit ? `, multiLimit ${burstConfig.multiLimit}` : ", no multiLimit"}` +
            `, enforce ${burstConfig.enforce}.`,
        );
      } catch (error) {
        // Agent registration is an enhancement: a host that rejects it must not
        // take the session down with it.
        console.warn(
          `[Burst Mode]: Could not register the subagents (${error instanceof Error ? error.message : String(error)}); Burst Mode is off.`,
        );
      }
    }
    const activeBurst = burstActive ? burstConfig : null;
    // The idle hooks live with the Burst setup, so they fire for every
    // classifier path. Registering them here, before the `!config` early return,
    // is what keeps the turn open once a child is launched.
    if (activeBurst) {
      try {
        await registerBurstIdle(ctx);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[Burst Mode] idle hooks unavailable: ${detail}`);
      }
    }

    const config = resolveConfig((ctx.options ?? {}) as Record<string, unknown>);
    if (!config) {
      console.warn("[System One Orchestrator]: Missing 'decision.model' or 'decision.baseURL' in plugin options. Orchestration disabled.");
      if (activeBurst) {
        await registerBurstNote(ctx, activeBurst, () => (ctx.options as Record<string, unknown> | undefined)?.burst);
        await registerBurstEnforcement(ctx, activeBurst);
      }
      return;
    }
    for (const warning of config.deprecations ?? []) {
      console.warn(`[System One Orchestrator]: ${warning}`);
    }
    // The local shell analysis resolves project-relative paths against the
    // workspace the plugin was loaded for.
    config.shellCwd = ctx.location?.directory;
    // OpenCode Go and OpenRouter can both bill through a credential stored by
    // OpenCode instead of a plugin apiKey. Resolve the bearer token from the
    // explicitly selected provider only; every other preset is untouched.
    const decisionProvider =
      config.provider === "opencode-go"
        ? {
            label: "OpenCode Go",
            resolve: resolveOpenCodeGoModel,
            fallback: OPENCODE_GO_DEFAULT_DECISION_MODEL,
            token: () => createOpenCodeGoTokenProvider(ctx),
          }
        : config.provider === "openrouter"
          ? {
              label: "OpenRouter",
              resolve: resolveOpenRouterModel,
              fallback: OPENROUTER_DEFAULT_DECISION_MODEL,
              token: () => createOpenRouterTokenProvider(ctx),
            }
          : undefined;
    if (decisionProvider) {
      if (!config.apiKey) config.resolveApiKey = decisionProvider.token();
      if (isAutoModelSelection(config.model)) {
        const selected = await decisionProvider.resolve("decision", {
          apiKey: config.apiKey,
          resolveApiKey: config.resolveApiKey,
          baseURL: config.baseURL,
        });
        config.model = selected ?? decisionProvider.fallback;
        console.log(
          `[System One]: ${decisionProvider.label} decision model: ${config.model}` +
            `${selected ? " (cheapest advertised)" : " (catalog unavailable; default)"}.`,
        );
      }
    }
    if (config.embeddings?.provider === "opencode-go" && !config.embeddings.apiKey) {
      config.embeddings.resolveApiKey = createOpenCodeGoTokenProvider(ctx);
    } else if (config.embeddings?.provider === "openrouter" && !config.embeddings.apiKey) {
      config.embeddings.resolveApiKey = createOpenRouterTokenProvider(ctx);
    }

    // One concurrency budget for both models. On a laptop both endpoints are
    // local and this serializes inference, so semantic prefetching and history
    // indexing cannot pile several large requests on top of a shell check.
    const decisionLocal = isLocalHost(config.baseURL);
    const embeddingsLocal = config.embeddings ? isLocalHost(config.embeddings.baseURL) : false;
    const localEndpoints = Number(decisionLocal) + Number(embeddingsLocal);
    // The embeddings requests are the memory-heavy ones. Serialize them when
    // the embeddings endpoint is local; a local decision endpoint alone can
    // still share the gate with a remote embedding request.
    const autoConcurrency = !config.embeddings ? 1 : embeddingsLocal ? 1 : decisionLocal ? 2 : 3;
    const inferenceConcurrency = config.inferenceConcurrency ?? autoConcurrency;
    configureInferenceGate(inferenceConcurrency);
    console.log(
      `[System One Orchestrator]: Inference gate: ${inferenceConcurrency} request(s) at a time ` +
        `(${decisionLocal ? "local" : "remote"} decision, ` +
        `${config.embeddings ? (embeddingsLocal ? "local" : "remote") : "no"} embeddings).`,
    );
    if (localEndpoints > 0) {
      console.log(
        "[System One Orchestrator]: Local inference detected. Start each local server with --parallel 1 " +
          "and a modest -c (for example --parallel 1 -c 2048) to bound the memory its own slots reserve.",
      );
    }

    // DEPRECATED option, accepted for compatibility and ignored:
    // - "protocol": the classifier is always asked through the System One shape
    //   (model, state, questions) at <baseURL>/systemone, since System One
    //   models return typed decisions, never text.
    const deprecated = ctx.options ?? {};
    if ("protocol" in deprecated) {
      console.warn("[System One Orchestrator]: The 'protocol' option is deprecated and has no effect. The classifier is always asked through the System One endpoint (<baseURL>/systemone).");
    }

    const tinyEnhancerEnabled = config.tinyEnhancer;
    if (tinyEnhancerEnabled) {
      console.log("[Tiny Enhancer]: Enabled for locally served models (remote models are never touched).");
    }
    // Optional semantic features. Creating the client does not contact the
    // endpoint; discovery happens on first use, so a configured-but-down server
    // only fails the feature that needed it.
    const embeddings = config.embeddings ? createEmbeddingClient(config.embeddings) : null;
    if (activeBurst && embeddings) {
      try {
        await registerBurstFetcherScopeGuard(ctx, (assignment, output) =>
          scoreFetcherContentRelevance(embeddings, assignment, output),
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[Burst Mode]: Could not register the fetcher scope guard (${detail}); fetcher prompts still apply.`);
      }
    }
    // The durable-memory exemplars are stable metadata used by background
    // capture and the compaction mirror. Warm them once, after the first
    // request's own semantic work, instead of paying the round-trip later.
    let durabilityExemplarsWarmed = false;
    let preferenceExemplarsWarmed = false;
    if (config.embeddings) {
      const features = [
        config.embeddings.memory ? "project memory" : null,
        config.embeddings.userMemory ? "user memory" : null,
        config.embeddings.shortTerm ? "short-term task memory" : null,
        config.embeddings.search ? "semantic search" : null,
        config.embeddings.cache ? "answer cache" : null,
      ].filter(Boolean);
      if (features.length > 0) {
        console.log(`[System One Embeddings]: Enabled ${features.join(", ")} via ${config.embeddings.baseURL}.`);
      }
      // Make the opt-in visible immediately: a repository with .ai/ gets its
      // LONGTERM.md before the first prompt, even before any fact exists. The
      // same check heals duplicates written by older plugin versions.
      if (config.embeddings.memory) {
        if (await ensureProjectMemoryFile(ctx.location?.directory)) {
          await healProjectMemoryFile(ctx.location?.directory);
        }
      }
      // The cross-project user-preference file is outside every project, so
      // its configured location is created once at startup, independently of
      // whether (or where) a repository is open. The same check heals
      // conversation debris written by older plugin versions.
      if (config.embeddings.userMemory) {
        await ensureUserMemoryFile(config.embeddings);
        await healUserMemoryFile(config.embeddings, embeddings);
      }
    }

    console.log(`[System One Orchestrator]: Initialized (${config.model} @ ${config.baseURL}), monitoring context...`);
    const askSystemOneQueued = createSystemOneDecisionClient(config);
    // Exact shell-command verdicts are shared across every command check.
    // Repeated commands in a test/build loop skip the classifier.
    const commandDangerScore = createDangerScoreCache((command) =>
      scoreCommandDanger(config, command, askSystemOneQueued),
    );

    const requestDecisionsBySession = new Map<string, RequestDecisionCache>();
    // Latest user request text per session. The confidence tool grounds its
    // judgement in this task instead of evaluating a plan in isolation.
    const latestUserPromptBySession = new Map<string, string>();
    // Per-request confidence state: the tool completes plan, draft and final in
    // order, and a repeated stage returns the stored verdict without another
    // model request.
    const confidenceStateBySession = new Map<string, ConfidenceRequestState>();
    // Incremental long-term fold state per session. `folded` holds the message
    // identities already summarized into the block (scored by the same identity
    // key as the history verdicts, so a message is folded at most once per
    // session); `pending` holds aged-out messages between fold passes; `lines`
    // is the long-term block injected on every compacted request. State lives
    // in plugin memory, so restarting the server (or a resumed session on a
    // fresh process) re-folds the whole tail once — bounded by the same tail
    // cap the digest always had — and continues incrementally from there.
    const historyFoldBySession = new Map<string, HistoryFoldState>();
    // History relevance verdicts persist across user requests within the session:
    // the similarity of an old message to the work does not depend on the exact
    // prompt wording, so re-embedding the whole history on every new prompt would
    // spend the bulk of the compaction budget repeating scores it already had.
    // Verdicts are cached by message identity (historyMessageKey) and only numeric
    // answers are cached — a failure (embeddings unavailable) stays uncached so it
    // is retried on the next user request instead of pinning fail-open "preserve"
    // for the session.
    const historyScoresBySession = new Map<string, Map<string, number | null>>();
    // Per-session tool catalog and discovered tools for the on-demand tool
    // search. Non-core tool definitions are replaced by a one-token stub on
    // every model request and restored after `cardinal_tool_search` names them.
    const toolSearch = createToolSearch();
    // Judged skill suggestions per session, keyed to the user request they were
    // computed from (the conversation's initial prompt, see the check-once gate
    // below). Injected into the model input on every call of that request, minus
    // the skills the model has already loaded.
    const skillSuggestionsBySession = new Map<string, { promptKey: string; items: SkillSuggestion[] }>();
    // The skill-relevance check runs once per session — on the initial prompt —
    // and never again for that conversation's follow-up prompts. The flag holds
    // the prompt it ran for; it is set as soon as the check actually answered, so
    // a first turn that could not reach the embeddings endpoint leaves the check
    // pending and retries on the next user prompt.
    const skillCheckedOnceBySession = new Map<string, string>();
    // One-shot project orientation note per session, keyed to the user request
    // it was created from (the conversation's initial prompt). It carries the
    // agent-docs pointer and the semantic-search advice. `text` is empty when
    // neither applies, so the remaining calls of that turn skip both the
    // filesystem check and the injection. The entry is dropped as soon as the
    // conversation leaves its opening prompt, so the note can never return on a
    // later prompt.
    const projectNoteBySession = new Map<string, { promptKey: string; text: string }>();
    // Workflow task type per conversation. It is classified once from the
    // opening request and never re-evaluated on follow-up prompts, so every
    // later model call receives the same instruction set. The chosen type is
    // also persisted per session so compaction, restart or resume can restore
    // the same type and instruction set. The request-note map holds the
    // opening-turn nudge until the agent calls the task-type tool; the
    // attempted map prevents a classifier outage from making the note loop for
    // the rest of that prompt.
    const workflowTaskTypeBySession = new Map<string, WorkflowTaskType>();
    const workflowTaskRequestBySession = new Map<string, { promptKey: string; text: string }>();
    const workflowTaskAttemptedBySession = new Map<string, string>();
    const workflowTasksRestoredBySession = new Set<string>();
    const workflowTaskStorageKey = (sessionID: string) => `cardinal:workflowTask:${sessionID}`;
    const isWorkflowTaskType = (value: unknown): value is WorkflowTaskType =>
      value === "information" ||
      value === "general" ||
      value === "documentation" ||
      value === "document-review" ||
      value === "media" ||
      value === "code" ||
      value === "code-review";
    // A successful read marks the session even when nothing was stored, so a
    // missing type is not re-read on every call. Storage failures fail open and
    // leave the session unmarked for a later retry.
    const restoreWorkflowTaskType = async (sessionID: string): Promise<WorkflowTaskType | null> => {
      const existing = workflowTaskTypeBySession.get(sessionID);
      if (existing) return existing;
      if (workflowTasksRestoredBySession.has(sessionID)) return null;
      try {
        const stored = await ctx.storage.get(workflowTaskStorageKey(sessionID));
        workflowTasksRestoredBySession.add(sessionID);
        if (isWorkflowTaskType(stored)) {
          workflowTaskTypeBySession.set(sessionID, stored);
          return stored;
        }
      } catch {
        // Storage unavailable: fail open and allow a later restore attempt.
      }
      return null;
    };
    // The in-memory verdict applies to this session even if storage rejects
    // the write, so a storage failure never fails the classification itself.
    const persistWorkflowTaskType = async (sessionID: string, type: WorkflowTaskType): Promise<void> => {
      workflowTaskTypeBySession.set(sessionID, type);
      workflowTasksRestoredBySession.add(sessionID);
      try {
        await ctx.storage.set(workflowTaskStorageKey(sessionID), type);
      } catch {
        // Classification succeeded; a storage failure must not fail the tool.
      }
    };
    // Real user prompts, tracked by the session "prompt" hook. A context
    // transcript can carry synthetic user-role messages (task wakeups and
    // similar) that inflate the user count without starting a new request, so
    // the opening-request notes use the prompt message id instead. The map is
    // the latest prompt; the opening one is kept separately so a follow-up
    // prompt closes the opening window for good.
    const activePromptBySession = new Map<string, string>();
    const openingPromptBySession = new Map<string, string>();
    // Whether a session is a main conversation or a subagent child. Burst Mode
    // uses it to keep its note out of children; a failed lookup stays silent.
    const isPrimarySession = createPrimarySessionResolver(ctx);
    // Sessions whose current conversation actually received the Burst note.
    // Enforcement keys off this set, so the hard contract never applies to a
    // conversation that was never told about the agents (for example an
    // Information prompt or one whose classification is still pending).
    const burstAdvertisedBySession = new Set<string>();
    if (activeBurst) {
      await registerBurstEnforcement(ctx, activeBurst, {
        isPrimarySession,
        eligible: (sessionID) => burstAdvertisedBySession.has(sessionID),
      });
    }

    // Tiny local-model enhancer state. `tinyModelBySession` is set on every
    // model call once the gate has confirmed a loopback/LAN endpoint; it also
    // gates tool-output compression. `tinyTaskBySession` stores the routed
    // task for the current prompt so tool continuations do not re-classify it.
    // `tinyContractPromptBySession` makes the full contract a once-per-prompt
    // message: continuations receive a short reminder instead.
    const tinyModelBySession = new Map<string, { target: TinyModelTarget; plan: TinyCompactionPlan }>();
    const tinyTaskBySession = new Map<string, { promptKey: string; task: TinyTaskKind }>();
    const tinyContractPromptBySession = new Map<string, string>();
    const tinyAnnouncedModels = new Set<string>();

    // Consecutive failed checks per session and file. Reset when a check passes.
    const failuresByFile = new Map<string, number>();

    // Loop guard state. `loopCallsBySession` is a bounded sliding window of the
    // session's most recent completed tool calls (fingerprint + summaries);
    // `loopCallCountBySession` counts every completed call monotonically so
    // "warned N calls ago" stays meaningful once the window starts trimming;
    // `loopPendingBySession` buffers calls since the last semantic check so the
    // embeddings endpoint is queried at most once per LOOP_FLUSH_THRESHOLD
    // calls; `loopWarnedBySession`/`loopWarnedAt` mark that the guard has fired
    // for the current loop so it nudges once and then again only if the loop
    // persists past LOOP_REWARN_AFTER more calls.
    const loopCallsBySession = new Map<string, LoopCall[]>();
    const loopCallCountBySession = new Map<string, number>();
    const loopPendingBySession = new Map<string, number>();
    const loopWarnedBySession = new Map<string, string>();
    const loopWarnedAtBySession = new Map<string, number>();
    const loopWarningsBySession = new Map<string, string>();

    // ==========================================
    // HOOK 0: USER PROMPT (OPENING-REQUEST BOUNDARY)
    // Runs once when a real user prompt is admitted. Synthetic user-role
    // messages never reach this hook, so it is the authoritative boundary for
    // "the opening request" and for closing it on the next user prompt.
    // ==========================================
    await ctx.session.hook("prompt", (event) => {
      const promptKey = `id:${event.messageID}`;
      activePromptBySession.set(event.sessionID, promptKey);
      if (!openingPromptBySession.has(event.sessionID)) {
        openingPromptBySession.set(event.sessionID, promptKey);
      } else if (openingPromptBySession.get(event.sessionID) !== promptKey) {
        workflowTaskRequestBySession.delete(event.sessionID);
        projectNoteBySession.delete(event.sessionID);
      }
    });

    // ==========================================
    // HOOK 1: CONTEXT (COMPACTION + PARAMETERS + SUGGESTION)
    // Runs before every model call of the agent loop.
    // ==========================================
    await ctx.session.hook("context", async (event) => {
      const messages = event.messages || [];
      if (messages.length < 1) return;

      // Restore a persisted verdict before any workflow or short-term reads.
      if (config.workflowTask) await restoreWorkflowTaskType(event.sessionID);

      // Burst Mode re-reads its configured cap on every model call so a limit
      // changed between turns reaches both the per-request note and the launch
      // guard without a plugin restart.
      if (activeBurst) {
        refreshBurstMultiLimit(activeBurst, (ctx.options as Record<string, unknown> | undefined)?.burst);
      }

      // Tiny local-model gate. The provider record is authoritative when it
      // exposes a base URL; an endpoint observed on an earlier primary request
      // covers providers that hide it. Unknown endpoints stay remote, so a
      // cloud model can never receive the enhancer by accident.
      const tinyTarget = tinyEnhancerEnabled
        ? await resolveTinyModelTarget(ctx, event.model).catch(() => null)
        : null;
      const tinyActive = Boolean(tinyTarget?.local);
      let tinyPlan: TinyCompactionPlan | null = null;
      if (tinyActive && tinyTarget) {
        tinyPlan = tinyCompactionPlan(tinyTarget.contextWindow);
        tinyModelBySession.set(event.sessionID, { target: tinyTarget, plan: tinyPlan });
        const announcement = `${event.model?.providerID ?? ""}/${event.model?.id ?? ""}/${tinyTarget.contextWindow}`;
        if (!tinyAnnouncedModels.has(announcement)) {
          tinyAnnouncedModels.add(announcement);
          console.log(
            `[Tiny Enhancer]: Active for local model ${event.model?.id ?? "(unknown)"} ` +
              `(context ${tinyTarget.contextWindow}, keep ${tinyPlan.keepRecent} recent, ` +
              `compaction every ${tinyPlan.minMessages} messages).`,
          );
        }
      } else {
        tinyModelBySession.delete(event.sessionID);
        tinyTaskBySession.delete(event.sessionID);
        tinyContractPromptBySession.delete(event.sessionID);
      }

      const promptKey = latestUserPromptKey(messages);
      const userMessage = latestUserMessage(messages);
      const userPrompt0 = contentToText(userMessage?.content);
      if (userPrompt0.trim()) latestUserPromptBySession.set(event.sessionID, userPrompt0);
      // The prompt hook is the authoritative request boundary. Synthetic
      // user-role messages (task wakeups, shell completions) change the latest
      // message key mid-turn; keying the confidence state on that key would
      // reset the plan/draft sequence — and, worse, the final gate — in the
      // middle of a request. The recorded prompt key only changes on a real
      // user prompt, so it is preferred whenever the hook has run.
      const activePromptKey = activePromptBySession.get(event.sessionID) ?? "";
      const confidenceKey = activePromptKey || promptKey;
      let confidenceState = confidenceStateBySession.get(event.sessionID);
      if (!confidenceState) {
        confidenceState = createConfidenceRequestState(confidenceKey);
      } else {
        confidenceState = resumeConfidenceRequestState(confidenceState, confidenceKey);
      }
      confidenceStateBySession.set(event.sessionID, confidenceState);
      let decisionCache = promptKey ? requestDecisionsBySession.get(event.sessionID) : undefined;
      // True exactly for the first model call of a user request. Request-level
      // semantic decisions (memory retrieval, skill matching) are computed once
      // here. Compaction is deliberately NOT gated on this
      // flag: OpenCode V2 rebuilds `event.messages` from the session store for
      // every model call, so a compacted list produced on the first call is
      // not carried into tool continuations. The flag only selects the
      // compaction trigger (standard on a new request, a higher one mid-turn).
      let isNewUserRequest = false;
      if (promptKey && (!decisionCache || decisionCache.promptKey !== promptKey)) {
        decisionCache = createRequestDecisionCache(promptKey);
        requestDecisionsBySession.set(event.sessionID, decisionCache);
        isNewUserRequest = true;
      }
      if (!decisionCache) decisionCache = createRequestDecisionCache(promptKey);
      // Synthetic user-role messages (task wakeups, shell completions) change
      // the latest user key mid-turn even though the real prompt has not
      // changed. The prompt hook is authoritative for the request boundary, so
      // those calls keep the mid-turn compaction trigger and tool pinning.
      const syntheticContinuation = Boolean(activePromptKey && promptKey && promptKey !== activePromptKey);
      const startsUserRequest = isNewUserRequest && !syntheticContinuation;

      // History scores point at the session-wide cache, so verdicts survive past
      // this user request and only unscored messages are sent to the embeddings
      // endpoint.
      let sharedHistoryScores = historyScoresBySession.get(event.sessionID);
      if (!sharedHistoryScores) {
        sharedHistoryScores = new Map<string, number | null>();
        historyScoresBySession.set(event.sessionID, sharedHistoryScores);
      }
      decisionCache.historyScores = sharedHistoryScores;

      // Project memory is opted in by the .ai/ directory. Create the file on
      // the first user prompt if setup could not (e.g. .ai/ was added after
      // the plugin loaded), then let the background capture pass summarize
      // older turns even when this session never reaches compaction.
      const projectDirectory = ctx.location?.directory;
      if (isNewUserRequest && config.embeddings?.memory) {
        if (await ensureProjectMemoryFile(projectDirectory)) {
          await healProjectMemoryFile(projectDirectory);
        }
      }
      if (isNewUserRequest && config.embeddings?.userMemory) {
        await ensureUserMemoryFile(config.embeddings);
        await healUserMemoryFile(config.embeddings, embeddings);
      }
      // User preferences are independent of compaction and of the project:
      // the pass reads only the user's own turns and writes to the fixed
      // cross-project file. It runs even on a request that compacts, before the
      // history is shortened, so an old turn's preference is not lost. It never
      // deletes facts on its own.
      if (config.embeddings?.userMemory && embeddings) {
        scheduleUserMemoryCapture(config, embeddings, event.sessionID, messages);
      }

      // ---- LOOP GUARD (stuck-loop detection) ----
      // A guard verdict is decided incrementally in the execute.after hook as
      // tool calls complete; here we only inject its warning into the model
      // input for the very next call so the model can pull out of the loop.
      // Injected before compaction so it is never folded away. The warning is
      // CONSUMED on injection — one nudge per arming — so a model that ignores
      // it is not spammed on every subsequent call; it is nudged again only
      // when the guard re-arms after LOOP_REWARN_AFTER more loop calls. Both
      // guard paths always arm with their own text (the identical-output proof
      // or the near-identical embedding evidence), so there is no separate
      // fallback message.
      const decision = loopWarningsBySession.get(event.sessionID);
      if (decision) {
        // Names the offending calls and the evidence for the loop, so the model
        // can see the repetition rather than take the guard's word for it.
        loopWarningsBySession.delete(event.sessionID);
        event.system.push({ type: "text", text: decision });
      }

      // Every request-level decision below is an embedding operation: history
      // relevance and skill matching compare the same semantic query against
      // their own candidate sets. Each feature fails open on its own when the
      // embeddings endpoint is unavailable.
      //
      // Prefer the latest user prompt: appending recent assistant prose adds
      // unrelated tool/skill vocabulary. Short follow-ups ("continue", "fix it")
      // still fall back to the recent prose context so their meaning is not lost.
      const recentQuery = recentProseContext(messages) || userPrompt0;
      const requestQuery = userPrompt0.trim().length >= 24 ? userPrompt0 : recentQuery;
      const memoryRoot = ctx.location?.directory;

      // History relevance: only prose that has never been scored in this
      // session is embedded. A failed ranking stays uncached so the next model
      // call retries it, and compaction treats an unscored message as relevant
      // (fail-open, bounded by the preservation cap).
      //
      // Every model call is checked, not only the first call of a user request:
      // the V2 host rebuilds the message list from the session store for each
      // call, so tool continuations would otherwise receive the full long
      // history again. A new prompt uses the standard trigger; a tool
      // continuation waits for the higher mid-turn trigger, so an ordinary
      // productive turn can finish before its first compaction. A synthetic
      // user-role message mid-turn is still a continuation, not a new prompt,
      // and keeps the higher trigger. A very long turn still compacts per call
      // once it crosses that trigger, because the host rebuilds the full
      // history each time; the higher threshold just reduces how often the turn
      // pays for a compaction. A tiny local model uses its own window-sized
      // trigger and keep window. The shared score cache and incremental fold
      // state still prevent re-embedding or re-folding an already-processed
      // message.
      const compactMinMessages = tinyPlan
        ? tinyPlan.minMessages
        : startsUserRequest
          ? COMPACT_MIN_MESSAGES
          : COMPACT_MIDTURN_MIN_MESSAGES;
      const compactionEligible = messages.length > compactMinMessages;
      const historyToScore = compactionEligible
        ? messages.slice(0, -(tinyPlan?.keepRecent ?? COMPACT_KEEP_RECENT))
        : [];
      const historyToRank: any[] = [];
      for (const message of historyToScore) {
        if (isStructuralMessage(message)) continue;
        const key = historyMessageKey(message);
        if (decisionCache.historyScores.has(key)) continue;
        historyToRank.push(message);
      }

      // ---- SKILL SUGGESTION (which available skills fit this task) ----
      // The catalog is read on the INITIAL prompt of a conversation only (a
      // local GET; skills listed for this location), skills the model already
      // loaded are skipped, and scores come from the embeddings model comparing
      // the task with each skill description. Suggestions always use the
      // high-level policy (score every skill, suggest every candidate above
      // threshold); there is no cheap reduced tier.
      const skillSuggestionScores = new Map<string, number>();
      const skillSuggestionDescriptions = new Map<string, string | undefined>();
      const skillCheckEligible =
        isNewUserRequest &&
        event.tools?.[SKILL_TOOL] &&
        typeof (ctx.skill as any)?.list === "function" &&
        !skillCheckedOnceBySession.has(event.sessionID);
      let skillCandidates: SkillCandidate[] = [];
      let skillCatalogFailed = false;
      if (skillCheckEligible) {
        try {
          const directory = ctx.location?.directory;
          const catalog = await ctx.skill.list(directory ? { location: { directory } } : undefined);
          const loadedIds = loadedSkillIds(messages);
          for (const skill of (catalog as any)?.data ?? []) {
            const id = String(skill?.id ?? "").trim();
            if (!id || loadedIds.has(id)) continue;
            const description = typeof skill?.description === "string" ? skill.description : undefined;
            skillCandidates.push({ id, description });
            skillSuggestionDescriptions.set(id, description);
          }
        } catch (error: any) {
          skillCatalogFailed = true;
          console.warn(`[System One Skill]: Skill catalog unavailable, skipping suggestions (${error.message}).`);
        }
      }

      const wantsProjectMemory = Boolean(
        isNewUserRequest &&
        embeddings &&
        config.embeddings?.memory &&
        !decisionCache.memoryResolved &&
        memoryRoot &&
        requestQuery.trim(),
      );
      const wantsUserMemory = Boolean(
        isNewUserRequest &&
        embeddings &&
        config.embeddings?.userMemory &&
        !decisionCache.userMemoryResolved &&
        requestQuery.trim(),
      );
      const wantsHistory = Boolean(historyToRank.length > 0 && embeddings && requestQuery.trim());
      const wantsSkills = Boolean(skillCheckEligible && embeddings && skillCandidates.length > 0 && requestQuery.trim());

      // Request-level prefetch: collect every text the request will need and
      // start one shared embedding batch before the features begin. Each feature
      // still asks for its own slice below, joining the in-flight entries or the
      // cache instead of opening another request.
      if (
        isNewUserRequest &&
        embeddings &&
        requestQuery.trim() &&
        (wantsProjectMemory || wantsUserMemory || wantsHistory || wantsSkills)
      ) {
        const prefetchTexts: string[] = [];
        const prefetchStable: boolean[] = [];
        const prefetchTasks: Array<EmbeddingTask | undefined> = [];
        const prefetchRoles: Array<EmbeddingRole | undefined> = [];
        const addPrefetch = (
          texts: string[],
          stable: boolean,
          task: EmbeddingTask,
          role?: EmbeddingRole,
        ) => {
          for (const text of texts) {
            if (!text.trim()) continue;
            prefetchTexts.push(text);
            prefetchStable.push(stable);
            prefetchTasks.push(task);
            prefetchRoles.push(role);
          }
        };

        addPrefetch([requestQuery], false, "search", "query");
        const [projectMemoryTexts, userMemoryTexts] = await Promise.all([
          wantsProjectMemory && memoryRoot
            ? projectMemoryEmbeddingTexts(memoryRoot).catch(() => [] as string[])
            : Promise.resolve([] as string[]),
          wantsUserMemory && config.embeddings
            ? userMemoryEmbeddingTexts(config.embeddings).catch(() => [] as string[])
            : Promise.resolve([] as string[]),
        ]);
        if (wantsProjectMemory) addPrefetch(projectMemoryTexts, true, "search", "document");
        if (wantsUserMemory) addPrefetch(userMemoryTexts, true, "search", "document");
        if (wantsHistory) {
          addPrefetch(
            historyToRank.map((message) => historyEmbeddingText(message)),
            false,
            "search",
            "document",
          );
        }
        if (wantsSkills) addPrefetch(skillCandidates.map(skillEmbeddingDocument), true, "search", "document");

        if (prefetchTexts.length > 1 && prefetchTexts.length <= EMBEDDINGS_PREFETCH_MAX_TEXTS) {
          embeddings.prefetch(prefetchTexts, {
            stable: (_text, index) => prefetchStable[index] === true,
            task: (_text, index) => prefetchTasks[index],
            role: (_text, index) => prefetchRoles[index],
          });
        }
      }

      const memoryPromise =
        wantsProjectMemory && embeddings && config.embeddings && memoryRoot
          ? retrieveProjectMemory(embeddings, memoryRoot, requestQuery, config.embeddings).catch(() => "")
          : null;
      // User-preference retrieval has no project gate: it asks the configured
      // cross-project file for the chunks closest to the current request.
      const userMemoryPromise =
        wantsUserMemory && embeddings && config.embeddings
          ? retrieveUserMemory(embeddings, config.embeddings, requestQuery).catch(() => "")
          : null;

      const historyRankingPromise =
        wantsHistory && embeddings
          ? rankHistoryMessages(embeddings, requestQuery, historyToRank).catch(() => null)
          : null;

      const skillScoresPromise =
        wantsSkills && embeddings
          ? selectSkillsSemantically(embeddings, requestQuery, skillCandidates).catch(() => null)
          : null;

      // Tiny task routing runs once per user prompt. The contract, the
      // compaction policy and the tool-output compressor all key off it, and
      // tool continuations reuse the stored verdict instead of paying for a
      // second classification.
      const cachedTinyTask = tinyTaskBySession.get(event.sessionID);
      const tinyTaskNeeded = Boolean(
        tinyPlan && promptKey && (!cachedTinyTask || cachedTinyTask.promptKey !== promptKey),
      );
      const tinyTaskPromise =
        tinyTaskNeeded ? resolveTinyTask(config, embeddings, requestQuery).catch(() => null) : null;

      // ---- AWAIT THE PARALLEL SEMANTIC WORK ----
      const [
        memoryBlockValue,
        userMemoryBlockValue,
        historyRanks,
        skillScores,
        tinyTaskClassification,
      ] = await Promise.all([
        memoryPromise ?? Promise.resolve(null),
        userMemoryPromise ?? Promise.resolve(null),
        historyRankingPromise ?? Promise.resolve(null),
        skillScoresPromise ?? Promise.resolve(null),
        tinyTaskPromise ?? Promise.resolve(null),
      ]);

      const tinyTaskKind: TinyTaskKind =
        tinyTaskClassification?.kind ??
        (cachedTinyTask?.promptKey === promptKey ? cachedTinyTask.task : "general");
      if (tinyPlan && promptKey && tinyTaskClassification) {
        tinyTaskBySession.set(event.sessionID, {
          promptKey,
          task: tinyTaskClassification.kind,
        });
      }

      // Start warming the durable-memory exemplar vectors only after this
      // request's own semantic work has been requested, so the prefetch cannot
      // queue ahead of the retrieval the model is waiting for. Best-effort:
      // failures are already swallowed by the client's cooldown.
      if (config.embeddings?.memory && wantsProjectMemory && embeddings && !durabilityExemplarsWarmed) {
        durabilityExemplarsWarmed = true;
        embeddings.prefetch(memoryDurabilityEmbeddingTexts(), { stable: true, task: "classification" });
      }
      // Same warm-up for the user-preference exemplar vectors, gated on the
      // user-memory capture pass that would otherwise need them on its first
      // batch. Best-effort, like the project-memory prefetch above.
      if (config.embeddings?.userMemory && embeddings && !preferenceExemplarsWarmed) {
        preferenceExemplarsWarmed = true;
        embeddings.prefetch(userPreferenceEmbeddingTexts(), { stable: true, task: "classification" });
      }

      // Capture runs after this request's retrieval work has been requested, so
      // its exemplar/candidate embeddings cannot queue ahead of the memory the
      // model is waiting for. It stays background-only and never blocks the call.
      // Durable-memory capture previously shared the "first call of a user
      // request / tiny session" boundary with compaction. Compaction now runs on
      // every over-threshold call, but background capture keeps its original
      // cadence (tool continuations of a regular session, where the fold is not
      // re-planning the whole tail) and does not race the fold pass for the same
      // new user request. Deduplication in the memory writer covers any overlap.
      const capturePrimaryPass = (isNewUserRequest || Boolean(tinyPlan)) && messages.length > compactMinMessages;
      if (!capturePrimaryPass && config.embeddings?.memory && embeddings) {
        scheduleProjectMemoryCapture(
          config,
          embeddings,
          projectDirectory,
          event.sessionID,
          messages,
          historyFoldBySession.get(event.sessionID)?.folded,
        );
      }

      if (memoryPromise && memoryBlockValue !== null) {
        decisionCache.memoryResolved = true;
        decisionCache.memoryBlock = memoryBlockValue;
      }
      if (userMemoryPromise && userMemoryBlockValue !== null) {
        decisionCache.userMemoryResolved = true;
        decisionCache.userMemoryBlock = userMemoryBlockValue;
      }
      const memoryBlock = decisionCache.memoryBlock;
      const userMemoryBlock = decisionCache.userMemoryBlock;

      if (historyRanks) {
        for (const [key, score] of historyRanks) decisionCache.historyScores.set(key, score);
      }

      // Turn the scores into the request's suggestion: only skills that clear
      // the threshold, best first, capped. Recorded for the initial prompt of
      // the conversation; later prompts in the same session inherit nothing.
      if (skillScores) {
        for (const [id, score] of skillScores) skillSuggestionScores.set(id, score);
      }
      // One global floor for every embedder; an explicit config value wins.
      const skillMinScore = config.embeddings?.skillMinScore ?? SKILL_SUGGEST_MIN_SCORE;
      const suggestedSkills: SkillSuggestion[] = [...skillSuggestionScores.entries()]
        .filter(([, score]) => score >= skillMinScore)
        .sort((a, b) => b[1] - a[1])
        .slice(0, SKILL_SUGGEST_MAX)
        .map(([skillId]) => ({ id: skillId, line: skillSuggestionLine({ id: skillId, description: skillSuggestionDescriptions.get(skillId) }) }));
      if (suggestedSkills.length > 0) {
        console.log(`[System One Skill]: Suggesting ${suggestedSkills.length} skill(s): ${suggestedSkills.map((s) => s.id).join(", ")}.`);
      }
      // The once-per-session gate closes when the check ran to an answer: every
      // candidate was scored, or there was nothing to score. A catalog failure
      // or an embeddings outage leaves it pending so the next prompt retries.
      if (skillCheckEligible && !skillCatalogFailed && (skillCandidates.length === 0 || skillScores !== null)) {
        skillCheckedOnceBySession.set(event.sessionID, promptKey);
      } else if (skillCheckEligible && !embeddings) {
        // Without embeddings this feature can never produce a suggestion.
        skillCheckedOnceBySession.set(event.sessionID, promptKey);
      }
      if (isNewUserRequest && promptKey) {
        skillSuggestionsBySession.set(event.sessionID, { promptKey, items: suggestedSkills });
      }

      if (promptKey) requestDecisionsBySession.set(event.sessionID, decisionCache);

      // ---- SUB-ROUTINE A: DECISION-DRIVEN HISTORY COMPACTION ----
      // Keeps the most recent messages verbatim (the fixed 40-message keep
      // window, or the tiny enhancer's context-sized plan), keeps a bounded set
      // of high-relevance older messages verbatim as prose
      // alone (tool plumbing and reasoning stripped from the copies), discards
      // the structural tail outright, and folds the remaining older messages
      // into the per-session long-term block so their detail is compressed
      // rather than discarded (incrementally: only the messages that aged out
      // since the last fold pass are summarized).
      // Compaction runs on every model call once the transcript is over the
      // threshold. The V2 host reloads messages from the session store for each
      // call, so skipping tool continuations would send the full long history
      // again and defeat the whole keep window. Folding stays incremental: the
      // per-session score cache and fold state mean each message is embedded
      // once and summarized once, no matter how many tool rounds replay it.
      if (compactionEligible) {
        const keepRecent = tinyPlan ? tinyPlan.keepRecent : COMPACT_KEEP_RECENT;
        const maxPreserved = tinyPlan?.maxPreserved ?? COMPACT_MAX_PRESERVED;
        const distantPast = messages.slice(0, -keepRecent);
        const recentPast = messages.slice(-keepRecent);

        // The discarded tail splits by content, not by verdict. Tool results,
        // pure tool-call turns, reasoning and image-only messages carry no
        // prose: they are discarded outright past the keep window — never
        // scored, never preserved, never folded — no matter how large their
        // payload used to be. The turns that interpreted that payload are the
        // conversation, and they are what gets scored; a preserved slot spent
        // on a file read instead of a decision was a slot wasted.
        //
        // Exception, mid-turn only: the current turn's edit/write and
        // cardinal_* calls and results stay verbatim, outside the keep window
        // and outside the preservation cap, until the next user request. Those
        // payloads are the working context of the turn in progress; folding
        // them in the middle of the work would leave the model without the
        // content it just wrote. A new prompt ends the turn, so they follow
        // the standard rules from then on. Synthetic user-role messages do not
        // end the turn; the recorded prompt key keeps the whole turn in scope.
        const midTurnKeep = startsUserRequest ? new Set<string>() : midTurnToolKeepIds(messages, activePromptKey);
        const {
          prose: prosePast,
          pinned: pinnedToolMessages,
          prompt: activePromptMessage,
          structuralCount,
        } = partitionCompactionTail(distantPast, midTurnKeep, activePromptKey);

        const scored: Array<{ msg: any; score: number | null }> = prosePast.map((msg) => ({
          msg,
          score: decisionCache.historyScores.get(historyMessageKey(msg)) ?? null,
        }));

        // The active user request is pinned regardless of rank. A long tool
        // chain can add more messages in one turn than the keep window holds;
        // without this, the prompt that started the work would age into the
        // discarded tail and the model would keep only recent tool plumbing.
        // It is normally already inside the keep window, in which case there is
        // nothing to pin; once it crosses the boundary it stays verbatim and is
        // never folded. Partitioning removes it before scoring, so it cannot
        // consume a relevance slot, and it is matched by the prompt-hook key
        // rather than by user role so a later synthetic notice cannot take its
        // place.

        // Keep the highest-relevance older prose messages verbatim, bounded so
        // a long session cannot preserve its whole tail. A null score
        // (embeddings unavailable) counts as relevant so we fail open, but the
        // bound still holds.
        const ranked = scored
          .map((s, i) => ({ ...s, i, s: s.score ?? 1 }))
          .sort((a, b) => b.s - a.s);
        const preservedIdx = new Set<number>();
        for (const r of ranked) {
          if (preservedIdx.size >= maxPreserved) break;
          if (preservedIdx.has(r.i)) continue;
          if (r.s > HISTORY_RELEVANCE_MIN_SCORE) preservedIdx.add(r.i);
        }
        // Preserved copies carry no tool parts and no reasoning, so no
        // tool-call id can survive past the keep window and no pair can be
        // split by preservation. A recent result whose call aged past the
        // window is removed as an orphan by the final guard below; the model
        // re-reads an output it genuinely needs instead of the request keeping
        // full old tool payloads around forever.
        const preservedMessages = scored
          .filter((_, i) => preservedIdx.has(i))
          .map((s) => preservedVerbatimCopy(s.msg));
        const dropped = scored.filter((_, i) => !preservedIdx.has(i));

        // ---- Incremental long-term fold ----
        // Prose messages that did not survive verbatim fold into the
        // per-session long-term block exactly once: only the ones that aged out
        // since the last fold pass are summarized, so the embeddings model never
        // re-reads the same old history on every user request and older facts
        // are not redrawn away by each fresh digest run. Messages that turn out
        // to be preserved again later (their cached score ranks into the
        // preserved cap) simply travel verbatim alongside the block — harmless
        // overlap that the block caps drain away.
        let fold = historyFoldBySession.get(event.sessionID);
        if (!fold) {
          fold = { folded: new Set(), pending: [], lines: [] };
          historyFoldBySession.set(event.sessionID, fold);
        }
        const pendingKeys = new Set(fold.pending.map((p) => p.key));
        for (const s of dropped) {
          const key = historyMessageKey(s.msg);
          // A previously injected fold block is never folded again: its exact
          // content changes whenever the block does, so its identity key alone
          // cannot dedupe it (watchdog against a harness that would re-deliver
          // the compacted list instead of the stored history).
          if (isFoldBlock(s.msg)) continue;
          if (!fold.folded.has(key) && !pendingKeys.has(key)) {
            fold.pending.push({ key, msg: s.msg });
            pendingKeys.add(key);
          }
        }

        // One batched summarizer pass over the whole buffer, chronological.
        // Prose only: the buffer never contains structural messages, and a
        // prose message's excerpt ends at its prose (any lingering tool-part
        // payloads would both bloat the state and feed the digest sentences
        // the buckets cannot match). Wait for a batch worth folding unless the
        // buffer alone already exceeds the character valve.
        const pendingText = fold.pending
          .map(({ msg }) => `[${String(msg.role).toUpperCase()}]: ${proseOfMessage(msg) || contentToText(msg.content)}`)
          .join("\n")
          .slice(0, tinyPlan?.foldTextMaxChars ?? 12_000);
        const foldBatchMin = tinyPlan?.foldBatchMin ?? COMPACT_FOLD_BATCH_MIN;
        const foldBatchChars = tinyPlan?.foldBatchChars ?? COMPACT_FOLD_BATCH_CHARS;
        // A decision/requirement line is cheap to keep and expensive to lose.
        // Extracted deterministically even when the embeddings digest is
        // unavailable; the pending buffer stays for a later retry.
        const keyFacts = tinyPlan ? extractTinyHistoryFacts(pendingText) : [];
        let foldAnswered = false;
        let newLines: string[] = [];
        if (fold.pending.length > 0 && (fold.pending.length >= foldBatchMin || pendingText.length >= foldBatchChars)) {
          if (embeddings) {
            try {
              const digest = await buildHistoryDigest(embeddings, pendingText);
              newLines = digest.lines;
              foldAnswered = digest.cacheable;
            } catch {
              foldAnswered = false; // retry the same buffer on the next user request
            }
          }
        }
        if (foldAnswered) {
          // Marked folded even when the pass found nothing to extract: those
          // messages match no bucket keyword, and they would match none on any
          // retry — re-asking would burn an embeddings round-trip for the same
          // silence. Only a pass the embeddings endpoint could not answer keeps
          // the buffer for the next request.
          for (const p of fold.pending) fold.folded.add(p.key);
          fold.pending = [];
        }
        // The digest may already carry a decision line; do not repeat it just
        // because the deterministic extractor found the same sentence.
        const extraKeyFacts = keyFacts.filter((fact) => {
          const text = fact.replace(/^-\s*/, "");
          return !newLines.some((line) => line.includes(text));
        });
        fold.lines = mergeHistoryBlock(
          fold.lines,
          tinyPlan ? [...newLines, ...extraKeyFacts] : newLines,
          tinyPlan
            ? {
                maxLines: tinyPlan.blockMaxLines,
                maxChars: tinyPlan.blockMaxChars,
                lineChars: tinyPlan.blockLineChars,
              }
            : undefined,
        );

        // Folded facts are the session's durable summary: with project memory
        // enabled, mirror the durable lines into .ai/LONGTERM.md so the next
        // sessions can retrieve them. The session digest intentionally keeps
        // transient task state (goal, files, pending work); long-term memory
        // does not, so the mirror runs through the durable-fact gate first. It
        // is best-effort and does not delay the model call: a cold exemplar set
        // can take a few seconds on a local endpoint.
        if (foldAnswered && newLines.length > 0 && config.embeddings?.memory && embeddings) {
          const memoryRoot = ctx.location?.directory;
          const sessionID = event.sessionID;
          void filterDurableProjectFacts(embeddings, newLines)
            .then(async (durable) => {
              if (durable.cacheable && durable.facts.length > 0) {
                await appendProjectMemoryFacts(memoryRoot, durable.facts, sessionID);
              }
            })
            .catch((error: any) => {
              console.warn(`[System One Memory]: Could not update .ai/LONGTERM.md (${error?.message ?? error}).`);
            });
        }

        const compacted: any[] = [];
        if (fold.lines.length > 0) {
          compacted.push({
            role: "system",
            content: [
              {
                type: "text",
                text: `Earlier context in this session, compacted (the messages below were folded into these facts):\n${fold.lines.join("\n")}`,
              },
            ],
          });
        }

        event.messages = dropOrphanToolParts([
          ...compacted,
          ...(activePromptMessage ? [activePromptMessage] : []),
          ...preservedMessages,
          ...pinnedToolMessages,
          ...recentPast,
        ]);
        console.log(
          `[${tinyPlan ? "Tiny Enhancer" : "System One"}]: History compacted to ${event.messages.length} turns ` +
            `(${recentPast.length} recent + ${preservedMessages.length + (activePromptMessage ? 1 : 0)} preserved + ` +
            `${pinnedToolMessages.length} current-turn tool messages + ${fold.lines.length} long-term facts` +
            `${foldAnswered ? `, ${newLines.length} newly folded` : ""}; ` +
            `${structuralCount} structural discarded without scoring; ${fold.pending.length} messages buffered for the next fold).`
        );
      }

      // ---- SUB-ROUTINE B1: CONFIDENCE STAGE ENFORCEMENT ----
      // The confidence tool is a required sequence (plan, draft, final) for the
      // main agent. A subagent child is executing a delegated assignment, so it
      // neither receives the stage notes nor keeps the tool: it reports back to
      // the main agent, which owns the staged workflow. The session parent is
      // authoritative here; an agent's mode is not, because an "all" agent can
      // also run as a subagent.
      const primarySession = await isPrimarySession(event.sessionID);
      if (primarySession) {
        // The pending stage's note rides on every model call of the request, so
        // a tool continuation cannot bury it the way a first-call-only nudge
        // can. After two failed final checks the note becomes the user gate
        // instead: the model must ask whether to continue or stop, and a
        // stopped request is reminded to summarize rather than keep polishing.
        const confidenceStage = requiredConfidenceStage(confidenceState);
        if (confidenceState.finalGate === "awaiting-user") {
          event.system.push({ type: "text", text: buildConfidenceFinalLimitNote() });
        } else if (confidenceState.finalGate === "stopped") {
          event.system.push({ type: "text", text: buildConfidenceFinalStopNote() });
        } else if (confidenceStage !== "complete") {
          event.system.push({ type: "text", text: buildConfidenceStageNote(confidenceStage) });
        }
      } else if (event.tools) {
        delete event.tools[CONFIDENCE_TOOL];
      }

      // ---- SUB-ROUTINE B2: SKILL SUGGESTION INJECTION ----
      // Suggested skills ride into the model's input for every call of this user
      // request. Skills the model has already loaded drop out of the nudge at
      // call time (no nagging), so once each fit is loaded or ignored on its own
      // terms the suggestion goes quiet without any bookkeeping.
      const skillSuggestion = skillSuggestionsBySession.get(event.sessionID);
      if (skillSuggestion && skillSuggestion.promptKey === promptKey && skillSuggestion.items.length > 0) {
        const loadedIds = loadedSkillIds(messages);
        const pendingSkills = skillSuggestion.items.filter((s) => !loadedIds.has(s.id));
        if (pendingSkills.length > 0) {
          event.system.push({ type: "text", text: buildSkillSuggestionBlock(pendingSkills) });
        }
      }

      // ---- SUB-ROUTINE B2b: LONG-TERM PROJECT MEMORY (.ai/LONGTERM.md) ----
      // Retrieved once per user request and injected into every model call of
      // that request. Only projects carrying a .ai/ directory participate; the
      // block is silent when nothing is relevant, so it stays additive help.
      if (memoryBlock) {
        event.system.push({ type: "text", text: memoryBlock });
      }

      // ---- SUB-ROUTINE B2c: CROSS-PROJECT USER-PREFERENCE MEMORY (USER_CARDINAL.md) ----
      // The user-preference counterpart of project memory. It is available in
      // every session — with or without a repository or a .ai/ directory —
      // because its file lives at the configured user path.
      if (userMemoryBlock) {
        event.system.push({ type: "text", text: userMemoryBlock });
      }

      // ---- SUB-ROUTINE B2d: WORKFLOW TASK TYPE ----
      // One classification per main conversation. The opening prompt receives a
      // one-call nudge asking the agent to summarize the request and call the
      // task-type tool; once classified, the same instruction set rides every
      // model call of the session, including all follow-up prompts. The nudge
      // and the tool itself remain available throughout the opening request,
      // even across tool/search round-trips: only calling the task-type tool (or
      // the next user prompt) closes the window. Tool and search continuations
      // no longer consume the one-call offer. The prompt hook still owns the
      // opening/follow-up boundary, so synthetic user-role messages cannot close
      // the window early. Subagent children are excluded (primarySession is
      // resolved once in B1): they execute a delegated assignment and never
      // classify it for the main conversation.
      const openingPromptKey = openingPromptBySession.get(event.sessionID);
      const onOpeningPrompt = Boolean(
        openingPromptKey && activePromptBySession.get(event.sessionID) === openingPromptKey,
      );
      const hasAssistantOrTool = messages.some((m) => m?.role === "assistant" || m?.role === "tool");
      const workflowType = workflowTaskTypeBySession.get(event.sessionID);
      if (config.workflowTask && primarySession) {
        if (workflowType) {
          event.system.push({ type: "text", text: buildWorkflowTaskNote(workflowType) });
          if (config.humanizer) {
            const humanization = humanizationNoteFor(
              workflowType,
              latestUserPromptBySession.get(event.sessionID) ?? "",
              config.humanizerVoice,
            );
            if (humanization) event.system.push({ type: "text", text: humanization });
          }
          // Burst Mode is advertised only for General, Documentation, Document
          // Review, Code and Code Review conversations, so simple prompts and
          // media production tasks (which need shell/media tools) keep the
          // single-threaded flow.
          if (activeBurst && burstTaskEligible(workflowType)) {
            burstAdvertisedBySession.add(event.sessionID);
            event.system.push({ type: "text", text: buildBurstNote(activeBurst, workflowType) });
          }
        } else if (onOpeningPrompt && openingPromptKey) {
          const workflowRequest = workflowTaskRequestBySession.get(event.sessionID);
          if (workflowRequest) {
            if (workflowRequest.promptKey !== openingPromptKey) {
              workflowTaskRequestBySession.delete(event.sessionID);
            } else if (!workflowTaskAttemptedBySession.has(event.sessionID)) {
              event.system.push({ type: "text", text: workflowRequest.text });
            }
          } else if (!workflowTaskAttemptedBySession.has(event.sessionID)) {
            const text = buildWorkflowTaskRequestNote();
            workflowTaskRequestBySession.set(event.sessionID, { promptKey: openingPromptKey, text });
            event.system.push({ type: "text", text });
          }
        }
        // The opening window can close without a verdict (the classifier is
        // unavailable, the model already answered, or it never called the tool).
        // An explicitly configured Burst Mode then advertises itself without the
        // type framing instead of staying invisible for the rest of the
        // conversation.
        if (!workflowType && (!onOpeningPrompt || hasAssistantOrTool) && activeBurst) {
          burstAdvertisedBySession.add(event.sessionID);
          event.system.push({ type: "text", text: buildBurstNote(activeBurst) });
        }
      } else if (activeBurst && primarySession) {
        // Without the task-type classifier there is nothing to gate on, so an
        // explicitly configured Burst Mode advertises itself and the main agent
        // decides whether the request is general, documentation, a review, media
        // production or a code task.
        burstAdvertisedBySession.add(event.sessionID);
        event.system.push({ type: "text", text: buildBurstNote(activeBurst) });
      }

      // ---- SUB-ROUTINE B2e: SHORT-TERM TASK MEMORY (.ai/SHORTTERM.md) ----
      // General, documentation, document review, media, code and code review
      // tasks accumulate findings across many tool calls.
      // The reminder rides every model call of such a task so the cache is
      // consulted before extending the work, while reasoning blocks feed it in
      // the background. The file is only created inside an opted-in .ai/ dir.
      if (config.embeddings?.shortTerm) {
        const shortTermTask = workflowTaskTypeBySession.get(event.sessionID);
        if (shortTermTask && shortTermMemoryEligible(shortTermTask) && embeddings) {
          const shortTermRoot = ctx.location?.directory;
          // Only advertise the cache after the file was actually ensured: a
          // project without .ai/ (or a read-only one) should not tempt the
          // model into calling tools that cannot work.
          const shortTerm = await ensureShortTermMemory(shortTermRoot, event.sessionID, shortTermTask);
          if (shortTerm) {
            scheduleShortTermCapture(embeddings, shortTermRoot, event.sessionID, shortTermTask, messages);
            const noGoalInProgress =
              shortTerm.goals.some((goal) => goal.status === "pending") &&
              !shortTerm.goals.some((goal) => goal.status === "in-progress");
            // Carry the current plan status so finished goals are not redone.
            const planSummary = shortTermPlanSummary(shortTerm);
            event.system.push({ type: "text", text: buildShortTermMemoryNote(planSummary, noGoalInProgress) });
          }
        }
      }

      // ---- SUB-ROUTINE B3: PROJECT ORIENTATION NUDGE (AGENTS.md / .ai / semantic search) ----
      // The opening turn's model calls carry the note (its content cannot
      // change between continuations of the same prompt); the entry is dropped
      // when the prompt hook reports a follow-up prompt, so later prompts never
      // see it again. Creation happens on the first model call of a session
      // whose transcript carries no assistant output yet — a subagent session
      // starts mid-task with its own prompt, so the note is only written for
      // an agent that runs primary conversations; when the agent's mode cannot
      // be read, the note stays silent rather than nudge the wrong session.
      const semanticSearchNote = Boolean(embeddings && config.embeddings?.search);
      const projectNoteWanted = config.agentDocs !== "off" || semanticSearchNote;
      const projectNoteState = projectNoteBySession.get(event.sessionID);
      if (projectNoteState) {
        if (!onOpeningPrompt || projectNoteState.promptKey !== openingPromptKey) {
          projectNoteBySession.delete(event.sessionID);
        } else if (projectNoteState.text) {
          event.system.push({ type: "text", text: projectNoteState.text });
        }
      } else if (
        projectNoteWanted &&
        onOpeningPrompt &&
        openingPromptKey &&
        !messages.some((m) => m?.role === "assistant" || m?.role === "tool")
      ) {
        let primaryAgent = false;
        try {
          const info = await ctx.agent.get({ agentID: event.agent });
          primaryAgent = info?.data?.mode !== "subagent";
        } catch {
          primaryAgent = false;
        }
        if (primaryAgent) {
          const found = config.agentDocs !== "off"
            ? await detectAgentDocs(ctx.location?.directory)
            : { agentsMd: false, aiDir: false };
          const text = buildProjectNote(found, {
            agentDocs: config.agentDocs !== "off",
            semanticSearch: semanticSearchNote,
          });
          projectNoteBySession.set(event.sessionID, { promptKey: openingPromptKey, text });
          if (text) event.system.push({ type: "text", text });
        }
      }

      // ---- SUB-ROUTINE B4: TINY LOCAL-MODEL CONTRACT ----
      // A local tiny model gets one compact contract on the first call of each
      // user prompt and a one-line reminder on every tool continuation. The
      // full text is task-specific; the reminder protects the two behaviors
      // that decay first in a small model: exact tool arguments and the "do
      // not invent facts" rule. The contract lives in the system input only —
      // it is never persisted into the transcript.
      if (tinyActive && promptKey) {
        const previousPrompt = tinyContractPromptBySession.get(event.sessionID);
        const fullContract = previousPrompt !== promptKey;
        const compact = (tinyTarget?.contextWindow ?? 0) <= 4_096;
        event.system.push({
          type: "text",
          text: fullContract
            ? buildTinyEnhancerBlock(tinyTaskKind, { compact })
            : buildTinyReminder(tinyTaskKind),
        });
        if (fullContract) tinyContractPromptBySession.set(event.sessionID, promptKey);
      }

      // The task-type tool is only exposed while its one-call offer stands.
      // Hiding it (rather than only rejecting a later call) keeps a follow-up
      // or tool continuation from inviting the model to classify work already
      // underway. The execute handler repeats the check for direct calls.
      const taskTypeRequest = workflowTaskRequestBySession.get(event.sessionID);
      const taskTypeToolVisible =
        Boolean(config.workflowTask) &&
        primarySession &&
        onOpeningPrompt &&
        Boolean(openingPromptKey) &&
        taskTypeRequest?.promptKey === openingPromptKey &&
        !workflowTaskTypeBySession.has(event.sessionID) &&
        !workflowTaskAttemptedBySession.has(event.sessionID);
      if (!taskTypeToolVisible && event.tools) {
        delete event.tools[TASK_TYPE_TOOL];
      }

      // ---- SUB-ROUTINE C: TOOL SEARCH (defer non-core tool definitions) ----
      // Runs last so it sees the final tool surface for this request. Non-core
      // tools keep their name but advertise a one-token description and a
      // placeholder schema; `cardinal_tool_search` reveals the full definition
      // on demand for the rest of the session. The catalog is remembered even
      // when the host hands back already-stubbed definitions, so repeated model
      // calls keep resolving matches.
      if (config.toolSearch && event.tools) {
        const outcome = toolSearch.apply(event.sessionID, event.tools);
        if (outcome.stubbed > 0 && config.debugLog) {
          console.log(
            `[Tool Search]: ${outcome.visible} tools visible, ${outcome.stubbed} deferred (${outcome.total} total).`,
          );
        }
      }
    });

    // ==========================================
    // HOOK 1B: NATIVE COMPACTION
    // The compaction request itself must carry the fixed workflow policy, and
    // the per-session persisted type is restored after compaction or a restart.
    // ==========================================
    if (config.workflowTask) {
      await ctx.session.hook("compaction", async (event) => {
        if (!config.workflowTask) return;
        const workflowType = await restoreWorkflowTaskType(event.sessionID);
        if (workflowType) {
          event.system.push({ type: "text", text: buildWorkflowTaskNote(workflowType) });
          if (config.humanizer) {
            const humanization = humanizationNoteFor(
              workflowType,
              latestUserPromptBySession.get(event.sessionID) ?? "",
              config.humanizerVoice,
            );
            if (humanization) event.system.push({ type: "text", text: humanization });
          }
        }
      });
    }

    // ==========================================
    // SEMANTIC ANSWER CACHE (LanguageModelV3 wrapper)
    // When enabled, the opening turn of a conversation can return a stored
    // plain-text answer for a near-duplicate question without contacting the
    // provider. Tool-call answers are never cached; every other request passes
    // straight through to the real model.
    // ==========================================
    if (embeddings && config.embeddings?.cache && typeof (ctx as any).aisdk?.hook === "function") {
      await ctx.aisdk.hook("language", (event) => {
        if (!event?.language) return;
        try {
          event.language = wrapLanguageModelWithSemanticCache(
            event.language,
            embeddings,
            config.embeddings as EmbeddingsConfig,
            ctx.location?.directory ?? "",
          );
        } catch (error: any) {
          console.warn(`[System One Cache]: Could not wrap the language model (${error?.message ?? error}); caching disabled for it.`);
        }
      });
    }

    // ==========================================
    // TINY ENHANCER ENDPOINT TRACKING
    // Providers normally expose their base URL in provider metadata, but a
    // provider that hides it is classified from the real request URL.
    // ==========================================
    if (tinyEnhancerEnabled) {
      await ctx.session.hook("model.request", (event) => {
        if (event.kind !== "primary") return;
        noteTinyModelEndpoint(event.model, event.baseURL);
      });

      await ctx.session.hook("http.request", (event) => {
        if (event.kind !== "primary") return;
        noteTinyModelEndpoint(event.model, event.request.url);
      });
    }

    // ==========================================
    // DEBUG: LOG OUTGOING REQUEST BODY (enable with "debugLog" option)
    // ==========================================
    if (config.debugLog) {
      const logPath = config.debugLog;
      await ctx.session.hook("http.request", async (event) => {
        if (event.kind !== "primary") return;
        const body = await event.request.clone().text();
        const { appendFile } = await import("node:fs/promises");
        await appendFile(logPath, `--- ${new Date().toISOString()} ${event.request.url}\n${body}\n`);
      });
    }

    // ==========================================
    // TOOL: STAGED CONFIDENCE CHECK
    // The model completes plan, draft and final in order; each call gets
    // separate completion and quality scores plus the evidence behind the verdict.
    // ==========================================
    await ctx.tool.transform((editor) => {
      editor.add({
        name: CONFIDENCE_TOOL,
        description:
          "Grade your current work against the user's request before proceeding. Required order: kind=\"plan\" with your approach, kind=\"draft\" with the partial result, kind=\"final\" with the exact result. Returns completion and quality scores plus CONTINUE, VERIFY, COMPLETE or RESTART; repeating a checked plan or draft returns its stored verdict. Each new user prompt starts a fresh plan, draft and final cycle against that prompt.",
        input: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: ["plan", "draft", "final"],
              description:
                "Stage to check: plan before work, draft before finalizing, final before delivery. Omit to use the required stage.",
            },
            thought: {
              type: "string",
              description:
                "The plan, draft, or final result for the current user prompt to evaluate, with the concrete details that matter.",
            },
            // `summary` is not part of the contract, but models keep sending
            // it here because the task-type tool uses that key. It is declared
            // (and the two keys are left unrequired) so a summary-shaped call
            // survives client-side validation and gets normalized in execute
            // instead of failing the whole turn.
            summary: {
              type: "string",
              description:
                "Not part of this tool: the work goes in `thought`. A value passed here is still used.",
            },
          },
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const sessionID: string = context?.sessionID ?? "";
          // The staged sequence belongs to the main conversation. A child
          // session that still reaches this handler is answered locally instead
          // of starting a check round it was never meant to run.
          if (sessionID && !(await isPrimarySession(sessionID))) {
            return {
              content: `${CONFIDENCE_TOOL} applies to the main conversation only; a subagent session completes its assignment and reports back.`,
            };
          }
          // Models keep sending the task-type tool's `summary` key here;
          // accept it and correct the caller instead of failing the turn.
          const rawThought =
            input?.thought ?? input?.summary ?? input?.request ?? input?.task ?? "";
          const usedSummary = !input?.thought && Boolean(input?.summary);
          const thought = String(rawThought).trim();
          const aliasNote = usedSummary
            ? `<tool-repair>\n${CONFIDENCE_TOOL} takes the work to evaluate in the \`thought\` parameter; \`summary\` was accepted this time and mapped onto thought.\n</tool-repair>\n\n`
            : "";
          if (!thought) {
            return {
              content: `${aliasNote}No work provided. Pass the plan, draft, or result in \`thought\`.`,
            };
          }

          let existing = confidenceStateBySession.get(sessionID);
          if (!existing) {
            // Only reachable if the context hook has not run for this session;
            // reuse the recorded prompt boundary so the next hook does not
            // mistake this request for a new one.
            existing = createConfidenceRequestState(activePromptBySession.get(sessionID) ?? "");
            confidenceStateBySession.set(sessionID, existing);
          }
          const state = existing;

          const stageCall = planConfidenceStageCall(state, input?.kind, thought);
          if (stageCall.action === "reply") return { content: `${aliasNote}${stageCall.content}` };
          const kind = stageCall.kind;
          const checkLimit = confidenceCheckLimit(state);
          if (state.count >= checkLimit) {
            // Fail open: a bookkeeping limit must never strand the request. A
            // final result stays deliverable; plan and draft simply advance.
            recordConfidenceResult(state, kind, thought, "unavailable");
            return {
              content: `${aliasNote}Confidence check limit (${checkLimit}) reached for this request. Continue with your current approach.\n${confidenceNextNote(state)}`,
            };
          }
          state.count++;

          const finish = (
            content: string,
            verdict: ConfidenceVerdict | "unavailable",
          ): { content: string } => {
            state.lastByKind.set(kind, content);
            recordConfidenceResult(state, kind, thought, verdict);
            if (kind === "final" && state.finalGate === "awaiting-user") {
              console.log(
                `[System One Tool]: final gate opened for session ${sessionID} after ${state.finalFails} failed final checks.`,
              );
            }
            return {
              content: `${aliasNote}${content}\n\n${confidenceNextNote(state)}`,
            };
          };

          const shortTermTask = workflowTaskTypeBySession.get(sessionID);

          try {
            const task = latestUserPromptBySession.get(sessionID) ?? "";
            // The confidence check is where the model states its approach even
            // when it never calls cardinal_plan. Capture the plan check's
            // thought for each user prompt, so this prompt's draft plan capture
            // can replace a completed plan from an earlier prompt; a later
            // cardinal_plan call still replaces it with the user-approved goals.
            if (
              config.embeddings?.shortTerm &&
              kind === "plan" &&
              shortTermTask &&
              shortTermMemoryEligible(shortTermTask)
            ) {
              await captureShortTermPlanFromThought(ctx.location?.directory, sessionID, shortTermTask, thought);
            }
            const assessment = await assessConfidence(config, thought, task, kind, askSystemOneQueued);
            if (!assessment) {
              return finish("System One confidence check unavailable. Continue with your current approach.", "unavailable");
            }
            const completion =
              assessment.completion === null
                ? "unavailable"
                : `${(assessment.completion * 100).toFixed(1)}%`;
            const quality =
              assessment.quality === null
                ? "unavailable"
                : `${(assessment.quality * 100).toFixed(1)}%`;
            const overall = `${(assessment.overall * 100).toFixed(1)}%`;
            console.log(
              `[System One Tool]: ${kind} completion ${completion}, quality ${quality}, overall ${overall}, verdict ${assessment.verdict}.`,
            );
            return finish(describeConfidenceAssessment(assessment), assessment.verdict);
          } catch (error: any) {
            return finish(
              `System One confidence check failed (${error.message}). Continue with your current approach.`,
              "unavailable",
            );
          }
        },
      });
    });

    // ==========================================
    // HOOK: FINAL CONFIDENCE GATE ANSWER
    // After two failed final checks the confidence tool tells the model to put
    // a keep-going/stop choice to the user through the platform `question`
    // tool. The answer is applied on the tool result, so the gate opens or
    // closes in the same turn instead of waiting for the next prompt.
    // ==========================================
    await ctx.tool.hook("execute.after", async (event: any) => {
      const input = event.input ?? event.args ?? {};
      if (!isConfidenceFinalGateQuestion(event.tool, input)) return;
      const sessionID = String(event.sessionID ?? event.state?.sessionID ?? "");
      // Only the main conversation owns a final gate; a subagent child never
      // opens one, and a matching question there must not touch parent state.
      if (sessionID && !(await isPrimarySession(sessionID))) return;
      const state = sessionID ? confidenceStateBySession.get(sessionID) : undefined;
      if (!state || state.finalGate !== "awaiting-user") return;
      const output = event.state?.output ?? event.output ?? event.result;
      if (event.status !== "completed") {
        // A dismissed or failed gate question must not leave the request parked
        // waiting for an answer that will never arrive; stopping is recoverable
        // with a new prompt.
        applyConfidenceFinalAnswer(state, "stop");
        console.log(`[System One Tool]: final gate dismissed for session ${sessionID}; stopping.`);
        return;
      }
      const answer = parseConfidenceFinalGateAnswer(output);
      // A dismissed or unreadable answer stops: a new prompt can always resume,
      // while guessing "keep going" would restart the loop the gate exists to
      // stop.
      applyConfidenceFinalAnswer(state, answer ?? "stop");
      console.log(
        `[System One Tool]: final gate answered "${answer ?? "unreadable"}" for session ${sessionID}.`,
      );
      const note =
        answer === "keep-going"
          ? buildConfidenceFinalKeepGoingNote()
          : buildConfidenceFinalStopNote();
      event.result = appendToolResultNote(output, note);
    });

    // ==========================================
    // TOOL: WORKFLOW TASK TYPE (once per conversation)
    // The model summarizes the opening request; System One returns the task
    // type, whose instruction payload is then fixed for the session.
    // ==========================================
    if (config.workflowTask) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TASK_TYPE_TOOL,
          description:
            "Classify the opening request's workflow from a one-sentence summary (pass `summary`, not `thought`). Keep every distinct requirement; a compressed goal hides code or review tasks. Only available on the first model call; returns the instructions that apply to the rest of the conversation.",
          input: {
            type: "object",
            properties: {
              summary: {
                type: "string",
                description:
                  "One or two sentences covering every distinct requirement, deliverable or phase the request names. Summarize the request; do not paste the prompt.",
              },
              // `thought` is not part of the contract, but models keep sending
              // it here because the confidence-check tool uses that key. It is
              // declared (and the two keys are left unrequired) so a
              // thought-shaped call survives client-side validation and gets
              // normalized in execute instead of failing the whole turn.
              thought: {
                type: "string",
                description:
                  "Not part of this tool: the summary goes in `summary`. A value passed here is still used.",
              },
            },
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const sessionID = String(context?.sessionID ?? "");
            if (!sessionID) {
              return { content: `[${TASK_TYPE_TOOL}] Cannot identify the current session; the workflow type was not classified.` };
            }
            // The workflow type belongs to the main conversation. A child
            // session that still reaches this handler is answered locally
            // instead of classifying a delegated assignment.
            if (!(await isPrimarySession(sessionID))) {
              return {
                content: `[${TASK_TYPE_TOOL}] The workflow task type applies to the main conversation only; a subagent session completes its assignment and reports back.`,
              };
            }

            const existing = workflowTaskTypeBySession.get(sessionID);
            if (existing) return { content: buildWorkflowTaskAlreadyClassifiedResult(existing) };

            const openingPromptKey = openingPromptBySession.get(sessionID);
            const onOpeningPrompt =
              Boolean(openingPromptKey) && activePromptBySession.get(sessionID) === openingPromptKey;
            const request = workflowTaskRequestBySession.get(sessionID);
            if (!onOpeningPrompt || !request || request.promptKey !== openingPromptKey) {
              return {
                content: `[${TASK_TYPE_TOOL}] The workflow type can only be set on the first model call of the conversation's opening request. The classification window has closed, so continue with your current approach.`,
              };
            }

            // Models keep sending the confidence tool's `thought` key here;
            // accept it and correct the caller instead of failing the turn.
            const rawSummary =
              input?.summary ?? input?.thought ?? input?.request ?? input?.task ?? "";
            const usedThought = !input?.summary && Boolean(input?.thought);
            const summary = clipChars(
              String(rawSummary).replace(/\s+/g, " ").trim(),
              WORKFLOW_TASK_SUMMARY_MAX_CHARS,
            );
            if (!summary) {
              return { content: `[${TASK_TYPE_TOOL}] No summary provided. Pass a one-sentence summary of the user's request in \`summary\`.` };
            }
            const repairNote = usedThought
              ? `<tool-repair>\n${TASK_TYPE_TOOL} takes the request summary in the \`summary\` parameter; \`thought\` was accepted this time and mapped onto summary.\n</tool-repair>\n\n`
              : "";

            // A failed classification still consumes the opening-turn nudge so
            // a classifier outage does not keep asking for the same summary on
            // every continuation. The type simply stays unset for the
            // conversation.
            workflowTaskAttemptedBySession.set(sessionID, request.promptKey);
            workflowTaskRequestBySession.delete(sessionID);

            try {
              const classification = await classifyWorkflowTask(askSystemOneQueued, summary);
              if (!classification) {
                return {
                  content: `[${TASK_TYPE_TOOL}] System One could not classify this request. Continue without a workflow instruction set.`,
                };
              }
              await persistWorkflowTaskType(sessionID, classification.type);
              const confidence =
                classification.confidence == null ? "" : ` (confidence ${(classification.confidence * 100).toFixed(1)}%)`;
              console.log(`[System One Workflow]: Session ${sessionID} task type ${classification.type}${confidence}.`);
              return { content: `${repairNote}${buildWorkflowTaskToolResult(classification.type)}` };
            } catch (error: any) {
              return {
                content: `[${TASK_TYPE_TOOL}] System One workflow classification failed (${error.message}). Continue without a workflow instruction set.`,
              };
            }
          },
        });
      });
    }

    // ==========================================
    // TOOL: HUMANIZATION AUDIT / GUIDE
    // Read-only, deterministic, and task-type-aware: writing/voice audits for
    // Documentation and Document Review, UI audits for Code and General tasks
    // that touch a frontend, and a voicing/audio/video/compositing guide for
    // Media tasks. It never edits files or source text.
    // ==========================================
    if (config.humanizer) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: HUMANIZE_TOOL,
          description:
            "Read-only humanization helper. mode=\"audit\" scans writing for AI-slop phrases, structure tells and preserved-fact gaps (pass original=<source> when checking a rewrite) or scans UI source for gradients, glows, emoji, bad spacing/type/copy and motion slop; medium=\"media\" audits scripts/overlay UI and adds the post-production reminder. mode=\"guide\" returns the writing+voice contract, the UI direction, pass order and tokens, or the voicing/audio/video/compositing guide. Pass text or a workspace path; medium auto-detects prose vs UI.",
          input: {
            type: "object",
            properties: {
              mode: {
                type: "string",
                enum: ["audit", "guide"],
                description: "audit to scan text/source; guide for the full checklist and rules.",
              },
              medium: {
                type: "string",
                enum: ["auto", "writing", "ui", "media"],
                description: "What to audit or guide; auto detects prose vs UI source; media returns the post-production guide or audits a script/overlay.",
              },
              text: {
                type: "string",
                description: "Text or UI source to audit. Omit when passing path.",
              },
              path: {
                type: "string",
                description: "Optional workspace file to read and audit instead of text.",
              },
              original: {
                type: "string",
                description: "Original source for a writing rewrite, to report missing facts.",
              },
              genre: {
                type: "string",
                enum: ["prose", "docs", "social"],
                description: "Writing genre for structure thresholds (default prose, or docs for markdown).",
              },
              preset: {
                type: "string",
                enum: ["crisp", "warm", "expert", "story"],
                description: "Voice preset for writing guidance or task notes.",
              },
              include_quoted: {
                type: "boolean",
                description: "Also scan quoted text and Markdown blockquotes (off by default).",
              },
            },
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const sessionID = String(context?.sessionID ?? "");
            try {
              const root = ctx.location?.directory || process.cwd();
              const readFile = async (rawPath: string): Promise<string> => {
                const fs = await import("node:fs/promises");
                const path = await import("node:path");
                const rootResolved = await fs.realpath(root).catch(() => path.resolve(root));
                const candidate = path.isAbsolute(rawPath) ? rawPath : path.join(rootResolved, rawPath);
                const resolved = await fs.realpath(candidate).catch(() => path.resolve(candidate));
                if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
                  throw new Error("path must be inside the workspace");
                }
                const stat = await fs.stat(resolved);
                if (!stat.isFile()) throw new Error("path is not a readable file");
                if (stat.size > MAX_AUDIT_CHARS) {
                  throw new Error(`file exceeds ${MAX_AUDIT_CHARS} characters`);
                }
                return fs.readFile(resolved, "utf8");
              };
              const content = await humanizeRequest((input ?? {}) as Record<string, unknown>, {
                taskType: sessionID ? workflowTaskTypeBySession.get(sessionID) : undefined,
                voice: config.humanizerVoice,
                readFile,
              });
              return { content };
            } catch (error: any) {
              return {
                content: `[Humanization] Audit failed (${error?.message ?? error}); continue with your current approach.`,
              };
            }
          },
        });
      });
    }

    // A deferred tool has only a placeholder schema until it is revealed. If the
    // model calls one anyway, fail that call with a pointer to the search tool
    // instead of executing it with meaningless arguments.
    if (config.toolSearch) {
      await ctx.tool.hook("execute.before", async (event: any) => {
        const sessionID = String(event?.sessionID ?? "");
        const toolName = String(event?.tool ?? "");
        if (!toolName || toolName === TOOL_SEARCH_TOOL || !toolSearch.isDeferred(sessionID, toolName)) return;
        throw new Error(
          `[${TOOL_SEARCH_TOOL}] \`${toolName}\` is deferred and its parameters are not loaded yet. ` +
            `Call ${TOOL_SEARCH_TOOL} with query "${toolName}" first, then call it with the returned parameters.`,
        );
      });
    }

    // ==========================================
    // TOOL: SEARCH THE DEFERRED TOOL CATALOG
    // ==========================================
    if (config.toolSearch) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: TOOL_SEARCH_TOOL,
          description:
            "Find a tool whose full definition is deferred (listed with a [d] description). Pass a natural-language capability query or the exact tool name; matching tools become fully visible for the rest of the session.",
          input: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "What you need to do, in natural language, or the exact name of a tool.",
              },
              limit: {
                type: "number",
                description: `Maximum number of matches to return (default ${TOOL_SEARCH_DEFAULT_LIMIT}, max 20).`,
              },
            },
            required: ["query"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const sessionID = String(context?.sessionID ?? "");
            const query = String(input?.query ?? "").trim();
            if (!query) {
              return {
                content: `[${TOOL_SEARCH_TOOL}] No query provided. Describe the capability you need in \`query\`.`,
              };
            }
            if (!sessionID) {
              return {
                content: `[${TOOL_SEARCH_TOOL}] Cannot identify the current session, so the tool catalog is unavailable.`,
              };
            }
            if (isCoreTool(query.toLowerCase())) {
              return {
                content: `[${TOOL_SEARCH_TOOL}] \`${query}\` is always visible; call it directly.`,
              };
            }

            const limit = Number(input?.limit);
            const outcome = toolSearch.search(
              sessionID,
              query,
              Number.isFinite(limit) ? limit : TOOL_SEARCH_DEFAULT_LIMIT,
            );
            if (outcome.matches.length === 0) {
              const preview = outcome.availableNames.slice(0, TOOL_SEARCH_NAME_PREVIEW).join(", ");
              const more =
                outcome.availableNames.length > TOOL_SEARCH_NAME_PREVIEW
                  ? ` (first ${TOOL_SEARCH_NAME_PREVIEW} of ${outcome.availableNames.length})`
                  : "";
              return {
                content:
                  `[${TOOL_SEARCH_TOOL}] No deferred tool matched "${outcome.query}". ` +
                  `Available deferred tools${more}: ${preview || "(none)"}.`,
              };
            }

            const rendered = outcome.matches
              .map((match) => {
                const schema = JSON.stringify(match.input, null, 2);
                return (
                  `## ${match.name}${match.alreadyVisible ? " (already visible)" : ""}\n` +
                  `${match.description || "(no description)"}\n\n` +
                  "Parameters:\n```json\n" +
                  `${schema}\n\`\`\``
                );
              })
              .join("\n\n");
            const matchedNames = new Set(outcome.matches.map((match) => match.name));
            const remaining = outcome.availableNames.filter((name) => !matchedNames.has(name));
            const remainingNames = remaining.slice(0, TOOL_SEARCH_NAME_PREVIEW).join(", ");
            const remainingNote = remaining.length
              ? `\n\nStill deferred${remaining.length > TOOL_SEARCH_NAME_PREVIEW ? ` (first ${TOOL_SEARCH_NAME_PREVIEW} of ${remaining.length})` : ""}: ` +
                `${remainingNames}. Pass one of these names as \`query\` to reveal it.`
              : "";
            console.log(
              `[Tool Search]: "${outcome.query}" revealed ${outcome.matches.length} tool(s) in session ${sessionID}.`,
            );
            return {
              content:
                `[${TOOL_SEARCH_TOOL}] ${outcome.matches.length} match(es) for "${outcome.query}". ` +
                `Their full definitions are now visible for the rest of the session; call them directly with the parameters below. ` +
                `${outcome.deferred} deferred tool(s) remain hidden.\n\n${rendered}${remainingNote}`,
            };
          },
        });
      });
    }

    // ==========================================
    // TOOL: SEMANTIC SEARCH OVER PROJECT DOCS/CODE (embeddings)
    // ==========================================
    if (embeddings && config.embeddings?.search) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: SEMANTIC_SEARCH_TOOL,
          description:
            "Search the project's code and documentation by meaning rather than exact text. Returns the closest chunks with file paths and line ranges. Prefer grep for exact identifiers and read for whole files.",
          input: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "Natural-language description of what to find (e.g. 'where is the retry budget configured').",
              },
              path: {
                type: "string",
                description: "Optional subdirectory or file path to restrict the search to.",
              },
              top_k: {
                type: "number",
                description: `How many chunks to return (1-${SEARCH_MAX_TOP_K}, default ${SEARCH_DEFAULT_TOP_K}).`,
              },
            },
            required: ["query"],
            additionalProperties: false,
          },
          execute: async (input: any) => {
            const query = String(input?.query ?? "").trim();
            if (!query) return { content: "No search query provided. Pass what to find in `query`." };
            const requested = Number(input?.top_k ?? input?.topK);
            const topK = Number.isFinite(requested) ? Math.min(SEARCH_MAX_TOP_K, Math.max(1, Math.round(requested))) : SEARCH_DEFAULT_TOP_K;
            const result = await semanticSearchProject(
              embeddings,
              ctx.location?.directory,
              query,
              topK,
              typeof input?.path === "string" ? input.path : undefined,
            );
            return { content: result };
          },
          // Read-only: the tool only searches, it never modifies the project.
        });
      });
    }

    // ==========================================
    // TOOL: REMEMBER A DURABLE PROJECT FACT (.ai/LONGTERM.md)
    // ==========================================
    // Registered whenever memory is configured, even if .ai/ does not exist
    // yet: the tool can be called in a repository that opts in later, and its
    // execute() reports the disabled state when no .ai/ directory is present.
    if (config.embeddings?.memory) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: MEMORY_TOOL,
          description:
            "Save a durable project fact to .ai/LONGTERM.md: a convention, architectural decision, gotcha or environment detail future sessions need. Not for transient task state or facts already in the code or AGENTS.md. Requires a project with a .ai/ directory.",
          input: {
            type: "object",
            properties: {
              fact: {
                type: "string",
                description: "The fact to remember, as one self-contained sentence.",
              },
            },
            required: ["fact"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const fact = String(input?.fact ?? "").trim();
            if (!fact) return { content: `[${MEMORY_TOOL}] No fact provided.` };
            const root = ctx.location?.directory;
            let result: MemoryWriteResult;
            try {
              result = await appendProjectMemoryFacts(root, [fact], String(context?.sessionID ?? ""), {
                config,
                embeddings,
                prune: true,
              });
            } catch (error: any) {
              return { content: `[${MEMORY_TOOL}] Could not write .ai/LONGTERM.md: ${error?.message ?? error}` };
            }
            if (result.added === 0) {
              const aiDir = await projectAIDirectory(root);
              return {
                content: aiDir
                  ? `[${MEMORY_TOOL}] Not saved: the fact is already present in .ai/LONGTERM.md or covered by the repository's agent documentation.`
                  : `[${MEMORY_TOOL}] Not saved: project memory is disabled because this repository has no .ai/ directory.`,
              };
            }
            const pruned = result.removed.length > 0
              ? ` Removed ${result.removed.length} superseded fact(s): ${result.removed.map((line) => clipChars(line, 160)).join("; ")}.`
              : "";
            return { content: `[${MEMORY_TOOL}] Saved to .ai/LONGTERM.md; future requests can retrieve it.${pruned}` };
          },
        });
      });

      // ==========================================
      // TOOL: FORGET AN OUTDATED PROJECT FACT (.ai/LONGTERM.md)
      // ==========================================
      // The removal counterpart. A fact that a new decision, a changed
      // convention or a fixed environment detail has made wrong must not keep
      // being retrieved: the model can delete it by its stored text, and the
      // semantic candidates point it at the exact wording when it only
      // remembers the meaning. Registered under the same memory gate.
      await ctx.tool.transform((editor) => {
        editor.add({
          name: MEMORY_FORGET_TOOL,
          description:
            "Remove a stored fact from .ai/LONGTERM.md once it no longer applies. Pass the stored text or a distinctive phrase; if nothing matches exactly, the closest facts are returned for a retry. Use cardinal_remember to save the correction.",
          input: {
            type: "object",
            properties: {
              fact: {
                type: "string",
                description: "The stored fact to remove, or a distinctive phrase from it.",
              },
            },
            required: ["fact"],
            additionalProperties: false,
          },
          execute: async (input: any) => {
            const fact = String(input?.fact ?? "").trim();
            if (!fact) return { content: `[${MEMORY_FORGET_TOOL}] No fact provided.` };
            let result: MemoryForgetOutcome;
            try {
              result = await forgetProjectMemoryFact(ctx.location?.directory, fact, embeddings);
            } catch (error: any) {
              return { content: `[${MEMORY_FORGET_TOOL}] Could not update .ai/LONGTERM.md: ${error?.message ?? error}` };
            }
            if (result.disabled) {
              return { content: `[${MEMORY_FORGET_TOOL}] Not removed: project memory is disabled because this repository has no .ai/ directory.` };
            }
            if (result.absent) {
              return { content: `[${MEMORY_FORGET_TOOL}] No stored facts were found in .ai/LONGTERM.md.` };
            }
            if (result.removed.length > 0) {
              return {
                content:
                  `[${MEMORY_FORGET_TOOL}] Removed ${result.removed.length} fact(s) from .ai/LONGTERM.md:\n` +
                  result.removed.map((line) => `- ${line}`).join("\n"),
              };
            }
            if (result.candidates.length > 0) {
              return {
                content:
                  `[${MEMORY_FORGET_TOOL}] No exact match for "${fact}". Closest stored facts:\n` +
                  result.candidates.map((line) => `- ${line}`).join("\n") +
                  `\nCall the tool again with the exact text of the fact to remove.`,
              };
            }
            return { content: `[${MEMORY_FORGET_TOOL}] No stored fact matched "${fact}".` };
          },
        });
      });
    }

    // ==========================================
    // TOOLS: CROSS-PROJECT USER-PREFERENCE MEMORY (USER_CARDINAL.md)
    // ==========================================
    // The user-preference counterparts of cardinal_remember / cardinal_forget.
    // They target the configured USER_CARDINAL.md, which — unlike .ai/LONGTERM.md
    // — is not tied to a repository and applies to every project and task, so
    // the model can save a standing preference stated outside a .ai/ project
    // and remove one that no longer holds.
    const userMemoryConfig = config.embeddings;
    if (userMemoryConfig?.userMemory) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: USER_MEMORY_TOOL,
          description:
            "Save a standing, repository-agnostic user preference to USER_CARDINAL.md, the cross-project user memory: communication style, working conventions, favored tools, boundaries. Not for project facts, project paths, package layouts, repository status, or transient state (use cardinal_remember for project-specific info, or repository docs). Repository agent docs take precedence.",
          input: {
            type: "object",
            properties: {
              preference: {
                type: "string",
                description: "The standing, repository-agnostic user preference, as one self-contained sentence.",
              },
            },
            required: ["preference"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const preference = String(input?.preference ?? "").trim();
            if (!preference) return { content: `[${USER_MEMORY_TOOL}] No preference provided.` };
            let result: MemoryWriteResult;
            try {
              result = await appendUserMemoryFacts(userMemoryConfig, [preference], String(context?.sessionID ?? ""), {
                config,
                embeddings,
                prune: true,
              });
            } catch (error: any) {
              return { content: `[${USER_MEMORY_TOOL}] Could not write USER_CARDINAL.md: ${error?.message ?? error}` };
            }
            if (result.rejected?.length) {
              const rejection = result.rejected[0];
              const redirect = rejection.reason.startsWith("repository")
                ? " Project-specific information belongs in .ai/LONGTERM.md (use cardinal_remember) or in the repository docs."
                : "";
              return {
                content: `[${USER_MEMORY_TOOL}] Not saved (${rejection.reason}): USER_CARDINAL.md only holds repository-agnostic standing preferences.${redirect}`,
              };
            }
            if (result.added === 0) {
              return { content: `[${USER_MEMORY_TOOL}] Not saved: the preference is already present in USER_CARDINAL.md.` };
            }
            const pruned = result.removed.length > 0
              ? ` Removed ${result.removed.length} superseded preference(s): ${result.removed.map((line) => clipChars(line, 160)).join("; ")}.`
              : "";
            return { content: `[${USER_MEMORY_TOOL}] Saved to USER_CARDINAL.md; future requests in any project can retrieve it.${pruned}` };
          },
        });
      });

      await ctx.tool.transform((editor) => {
        editor.add({
          name: USER_MEMORY_FORGET_TOOL,
          description:
            "Remove a stored preference from USER_CARDINAL.md once it no longer applies. Pass the stored text or a distinctive phrase; if nothing matches exactly, the closest preferences are returned for a retry. Use cardinal_remember_user to save the correction.",
          input: {
            type: "object",
            properties: {
              preference: {
                type: "string",
                description: "The stored user preference to remove, or a distinctive phrase from it.",
              },
            },
            required: ["preference"],
            additionalProperties: false,
          },
          execute: async (input: any) => {
            const preference = String(input?.preference ?? "").trim();
            if (!preference) return { content: `[${USER_MEMORY_FORGET_TOOL}] No preference provided.` };
            let result: MemoryForgetOutcome;
            try {
              result = await forgetUserMemoryFact(userMemoryConfig, preference, embeddings);
            } catch (error: any) {
              return { content: `[${USER_MEMORY_FORGET_TOOL}] Could not update USER_CARDINAL.md: ${error?.message ?? error}` };
            }
            if (result.disabled) {
              return { content: `[${USER_MEMORY_FORGET_TOOL}] Not removed: user memory is disabled.` };
            }
            if (result.absent) {
              return { content: `[${USER_MEMORY_FORGET_TOOL}] No stored preferences were found in USER_CARDINAL.md.` };
            }
            if (result.removed.length > 0) {
              return {
                content:
                  `[${USER_MEMORY_FORGET_TOOL}] Removed ${result.removed.length} preference(s) from USER_CARDINAL.md:\n` +
                  result.removed.map((line) => `- ${line}`).join("\n"),
              };
            }
            if (result.candidates.length > 0) {
              return {
                content:
                  `[${USER_MEMORY_FORGET_TOOL}] No exact match for "${preference}". Closest stored preferences:\n` +
                  result.candidates.map((line) => `- ${line}`).join("\n") +
                  `\nCall the tool again with the exact text of the preference to remove.`,
              };
            }
            return { content: `[${USER_MEMORY_FORGET_TOOL}] No stored preference matched "${preference}".` };
          },
        });
      });
    }

    // ==========================================
    // TOOLS: SHORT-TERM TASK MEMORY (.ai/SHORTTERM.md)
    // ==========================================
    // The per-task thought cache. Reasoning blocks are summarized into the
    // Findings section in the background; these tools expose the read side and
    // the explicit write side (plan and goal status). The cache applies to
    // general, documentation, document review, media, code and code review tasks and
    // accumulate for the whole task.
    if (config.embeddings?.shortTerm) {
      const shortTermTaskOf = (sessionID: string): WorkflowTaskType | undefined =>
        workflowTaskTypeBySession.get(sessionID);

      await ctx.tool.transform((editor) => {
        editor.add({
          name: SHORT_TERM_REMINDER_TOOL,
          description:
            "Read the findings and user decisions in the short-term task memory (.ai/SHORTTERM.md): the facts captured from your reasoning and the answers to your questions. Use it to reload what the task established instead of re-reading files. The plan and goal statuses are returned by cardinal_plan and cardinal_progress. General, documentation, document review, media, code and code review tasks only.",
          input: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          execute: async (_input: any, context: any) => {
            const sessionID = String(context?.sessionID ?? "");
            if (!sessionID) return { content: `[${SHORT_TERM_REMINDER_TOOL}] Cannot identify the current session.` };
            const root = ctx.location?.directory;
            if (!root) return { content: `[${SHORT_TERM_REMINDER_TOOL}] No working directory; short-term memory is unavailable.` };
            const task = shortTermTaskOf(sessionID);
            if (!task || !shortTermMemoryEligible(task)) {
              return {
                content: `[${SHORT_TERM_REMINDER_TOOL}] Short-term memory applies to general, documentation, document review, media, code and code review tasks only.`,
              };
            }
            const ensured = await ensureShortTermMemory(root, sessionID, task);
            if (!ensured) {
              return {
                content: `[${SHORT_TERM_REMINDER_TOOL}] Short-term memory is only available in projects carrying a .ai/ directory.`,
              };
            }
            await flushShortTermCapture(sessionID);
            const snapshot = await ensureShortTermMemory(root, sessionID, task);
            if (!snapshot) return { content: `[${SHORT_TERM_REMINDER_TOOL}] Could not read .ai/SHORTTERM.md.` };
            return { content: formatShortTermFindings(snapshot) };
          },
        });
      });

      await ctx.tool.transform((editor) => {
        editor.add({
          name: SHORT_TERM_PLAN_TOOL,
          description:
            "Replace the task's plan in .ai/SHORTTERM.md with the user-approved goals and return the updated plan checklist. Goals whose text matches an existing goal keep their recorded status and note. The plan you submit to the confidence check is captured automatically; call this after the user approves or changes it. Call it once per plan change, not for each subagent assignment. Include every goal on each call. Track status with cardinal_progress. After approval, mark the first goal in-progress with cardinal_progress before starting it.",
          input: {
            type: "object",
            properties: {
              goals: {
                type: "array",
                items: { type: "string" },
                description: "The approved goals, one short sentence per step, in execution order.",
              },
            },
            required: ["goals"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const sessionID = String(context?.sessionID ?? "");
            if (!sessionID) return { content: `[${SHORT_TERM_PLAN_TOOL}] Cannot identify the current session.` };
            const root = ctx.location?.directory;
            if (!root) return { content: `[${SHORT_TERM_PLAN_TOOL}] No working directory; short-term memory is unavailable.` };
            const task = shortTermTaskOf(sessionID);
            if (!task || !shortTermMemoryEligible(task)) {
              return {
                content: `[${SHORT_TERM_PLAN_TOOL}] Short-term planning applies to general, documentation, document review, media, code and code review tasks only.`,
              };
            }
            const snapshot = await writeShortTermPlan(root, sessionID, task, input?.goals);
            if (!snapshot) {
              return {
                content: `[${SHORT_TERM_PLAN_TOOL}] No plan recorded: provide at least one goal and a project with a .ai/ directory.`,
              };
            }
            return { content: formatShortTermPlan(snapshot) };
          },
        });
      });

      await ctx.tool.transform((editor) => {
        editor.add({
          name: SHORT_TERM_PROGRESS_TOOL,
          description:
            "Update one goal's status in .ai/SHORTTERM.md and return the updated plan checklist. Pass the goal text or its 1-based number and a status: pending, in-progress, done or blocked. Add a note when the change carries a finding later steps depend on. Call it immediately when a goal starts (in-progress) and again the moment it finishes (done), before starting the next goal; never batch the updates at the end, never leave a finished goal pending or in-progress, and do not redo goals already marked done. Before delivering a prompt's final answer, ensure every completed goal is marked done.",
          input: {
            type: "object",
            properties: {
              goal: {
                type: "string",
                description: "The goal text as stored in the plan, or its 1-based number.",
              },
              status: {
                type: "string",
                enum: ["pending", "in-progress", "done", "blocked"],
                description: "The goal's new status.",
              },
              note: {
                type: "string",
                description: "Optional short note: the outcome, blocker, or finding tied to this status change.",
              },
            },
            required: ["goal", "status"],
            additionalProperties: false,
          },
          execute: async (input: any, context: any) => {
            const sessionID = String(context?.sessionID ?? "");
            if (!sessionID) return { content: `[${SHORT_TERM_PROGRESS_TOOL}] Cannot identify the current session.` };
            const root = ctx.location?.directory;
            if (!root) return { content: `[${SHORT_TERM_PROGRESS_TOOL}] No working directory; short-term memory is unavailable.` };
            const task = shortTermTaskOf(sessionID);
            if (!task || !shortTermMemoryEligible(task)) {
              return {
                content: `[${SHORT_TERM_PROGRESS_TOOL}] Short-term progress tracking applies to general, documentation, document review, media, code and code review tasks only.`,
              };
            }
            const result = await updateShortTermProgress(
              root,
              sessionID,
              task,
              input?.goal,
              input?.status,
              input?.note,
            );
            if (!result) {
              return { content: `[${SHORT_TERM_PROGRESS_TOOL}] Could not update .ai/SHORTTERM.md; use a known status.` };
            }
            if (!result.found) {
              const listed = result.snapshot.goals.length > 0
                ? `\nCurrent goals:\n${result.snapshot.goals.map((goal, index) => `${index + 1}. ${goal.text}`).join("\n")}`
                : "\nNo plan is recorded yet; call cardinal_plan with the approved goals first.";
              return {
                content: `[${SHORT_TERM_PROGRESS_TOOL}] No goal matched "${String(input?.goal ?? "")}".${listed}`,
              };
            }
            return { content: formatShortTermPlan(result.snapshot) };
          },
        });
      });
    }


    // ==========================================
    // HOOK 3: SHELL GUARDRAIL (PERMISSION EVALUATION)
    // Escalates shell commands to "deny" when the classifier flags them.
    // ==========================================
    await ctx.permission.hook("evaluate", async (event) => {
      const commandText =
        typeof event.metadata?.command === "string" ? event.metadata.command : event.resources.join(" ");

      if (config.debugLog) {
        const { appendFile } = await import("node:fs/promises");
        await appendFile(
          config.debugLog,
          `--- ${new Date().toISOString()} permission action=${event.action} effect=${event.effect} resources=${JSON.stringify(event.resources)} metadata=${JSON.stringify(event.metadata ?? {})}\n`
        );
      }

      if (!SHELL_ACTIONS.has(event.action)) return;
      if (!commandText) return;

      try {
        const dangerScore = await commandDangerScore(commandText);

        if (config.debugLog) {
          const { appendFile } = await import("node:fs/promises");
          await appendFile(config.debugLog, `--- guard score=${dangerScore} command=${JSON.stringify(commandText)}\n`);
        }

        if (dangerScore !== null && dangerScore > SHELL_GUARD_THRESHOLD) {
          event.effect = "deny";
          event.message = "[GUARDRAIL BLOCKED]: Potentially dangerous command aborted.";
        }
      } catch (error: any) {
        console.warn(`[Guardrail Warning]: Failed to check command safety: ${error.message}`);
      }
    });

    // ==========================================
    // HOOK 4: SYNTAX CHECK AFTER EDITS
    // Reports parser errors back to the agent so it can fix them on the next turn.
    // ==========================================
    // ==========================================
    // HOOK 5: LOOP GUARD (capture completed tool calls)
    // Watches every completed tool call and feeds the session's sliding window
    // of fingerprints. The deterministic check — same call, same result, several
    // times in the recent tail — runs on every completed call and needs no
    // embeddings endpoint. Structurally repeated calls whose output varies are
    // compared by output embedding at most once per LOOP_FLUSH_THRESHOLD new
    // calls; near-identical outputs arm the warning the context hook injects on
    // the next model call. Runs on all tools (a loop can be a repeated
    // read/search/shell call, not just an edit).
    // ==========================================
    await ctx.tool.hook("execute.after", async (event: any) => {
      if (event.status !== "completed") return;
      const sessionID = String(event.sessionID ?? event.state?.sessionID ?? "");
      if (!sessionID) return;
      if (config.loopDetection === "off") return;

      const tool = String(event.tool ?? "unknown");
      const args = event.input ?? event.args ?? {};
      const output = event.state?.output ?? event.output ?? event.result;
      const key = loopCallKey(tool, args);
      const detail = loopCallDetail(tool, args);
      const result = loopResultDetail(output);

      const calls = loopCallsBySession.get(sessionID) ?? [];
      calls.push({ tool, key, detail, result, resultKey: loopResultKey(output) });
      if (calls.length > LOOP_WINDOW * 2) calls.splice(0, calls.length - LOOP_WINDOW * 2);
      loopCallsBySession.set(sessionID, calls);

      const seenCount = (loopCallCountBySession.get(sessionID) ?? 0) + 1;
      loopCallCountBySession.set(sessionID, seenCount);

      const pending = (loopPendingBySession.get(sessionID) ?? 0) + 1;
      const flush = pending >= LOOP_FLUSH_THRESHOLD;
      loopPendingBySession.set(sessionID, flush ? 0 : pending);

      // The exact-loop check is pure computation over the window, so it runs on
      // every completed call; only the embedding comparison waits for a flush.
      try {
        const window = calls.slice(-LOOP_WINDOW);
        const exact = findExactLoop(window);
        const candidate = exact ?? (flush && calls.length >= LOOP_MIN_CALLS ? findLoopCandidate(window) : null);
        if (!candidate) return;

        // Warn once per loop, then go quiet until the loop has repeated some
        // more — the model may simply have ignored the first nudge.
        const warnedKey = loopWarnedBySession.get(sessionID);
        const warnedAt = loopWarnedAtBySession.get(sessionID) ?? 0;
        if (warnedKey === candidate.key && seenCount - warnedAt < LOOP_REWARN_AFTER) return;

        let warning: string | null = null;
        if (candidate.exact) {
          // Deterministic: identical arguments and identical output need no
          // embeddings comparison (and cannot fail when the endpoint is down).
          warning = buildLoopWarning(candidate, window, null);
        } else {
          // Cheap local prefilter first: effectively identical outputs warn
          // without an embedding call, clearly different outputs are ignored,
          // and only the ambiguous middle band reaches the embeddings model.
          const lexical = loopOutputLexicalSimilarity(candidate, window);
          if (lexical !== null && lexical >= LOOP_LEXICAL_WARN_SIMILARITY) {
            warning = buildLoopWarning(candidate, window, lexical);
          } else if (embeddings && (lexical === null || lexical >= LOOP_LEXICAL_SKIP_SIMILARITY)) {
            const similarity = await loopOutputSimilarity(embeddings, candidate, window);
            if (similarity !== null && similarity >= LOOP_RESULT_SIMILARITY) {
              warning = buildLoopWarning(candidate, window, similarity);
            }
          }
        }
        if (warning) {
          // Arm the warning the context hook injects on the next model call, and
          // mark this key warned so it nudges once per loop, then only again
          // after LOOP_REWARN_AFTER more calls of the same loop.
          loopWarningsBySession.set(sessionID, warning);
          loopWarnedBySession.set(sessionID, candidate.key);
          loopWarnedAtBySession.set(sessionID, seenCount);
        }
      } catch {
        // Fail open: never break the run because the loop guard errored.
      }
    });

    await ctx.tool.hook("execute.after", async (event: any) => {
      if (event.status !== "completed" || !EDIT_TOOLS.has(event.tool)) return;

      const rawPath = event.input?.path ?? event.args?.path ?? event.input?.filePath ?? event.args?.filePath;
      if (typeof rawPath !== "string" || !rawPath) return;

      const filePath = rawPath.startsWith("/") ? rawPath : `${ctx.location.directory}/${rawPath}`;

      try {
        let errors: string[] = [];
        try {
          errors = (await findSyntaxErrors(filePath)) ?? [];
        } catch (error: any) {
          console.warn(`[Syntax Check Warning]: Parser failed for ${filePath}: ${error.message}`);
        }
        const notes: string[] = [];

        if (errors.length > 0) {
          notes.push(
            `[Syntax check]: ${filePath} has ${errors.length} syntax error(s). Fix them before continuing:\n` +
              errors.map((e) => `- ${e}`).join("\n")
          );
        }

        const key = `${event.sessionID ?? ""}:${filePath}`;
        if (notes.length === 0) {
          failuresByFile.delete(key);
          return;
        }

        const failures = (failuresByFile.get(key) ?? 0) + 1;
        if (failures === 1) {
          failuresByFile.set(key, failures);
          notes.push("Retry once: fix the problem above, then edit the file again.");
        } else {
          failuresByFile.delete(key);
          notes.push("The check still fails after one retry. Stop and ask the user how to proceed before editing this file again.");
        }

        if (typeof event.result?.content === "string") {
          event.result = { ...event.result, content: event.result.content + "\n\n" + notes.join("\n\n") };
        }
      } catch (error: any) {
        console.warn(`[Syntax Check Warning]: Skipped ${filePath}: ${error.message}`);
      }
    });

    // ==========================================
    // HOOK 6: TINY TOOL-OUTPUT COMPRESSION
    // Long web pages, search results and test logs fill a small local context
    // with mostly irrelevant text. For an active tiny session, the embeddings
    // model scores the output's sentences against the user's request and the
    // result keeps the most relevant passages; a lexical pass covers an
    // embeddings outage. Registered after the loop hook so loop detection still
    // fingerprints the original output, and never applied to read/edit inputs.
    // ==========================================
    if (tinyEnhancerEnabled) {
      await ctx.tool.hook("execute.after", async (event: any) => {
        if (event.status !== "completed") return;
        const sessionID = String(event.sessionID ?? event.state?.sessionID ?? "");
        const tinyState = sessionID ? tinyModelBySession.get(sessionID) : undefined;
        if (!tinyState) return;
        try {
          const enhanced = await enhanceTinyToolResult({
            tool: String(event.tool ?? ""),
            input: event.input ?? event.args ?? {},
            result: event.result,
            query: latestUserPromptBySession.get(sessionID) ?? "",
            maxChars: tinyState.plan.toolOutputMaxChars,
            embeddings,
          });
          if (enhanced.changed) {
            event.result = enhanced.result;
            console.log(
              `[Tiny Enhancer]: Compressed ${String(event.tool ?? "tool")} output ` +
                `${enhanced.before} → ${enhanced.after} characters.`,
            );
          }
        } catch (error: any) {
          // Compression is additive help; a failure must leave the tool result
          // exactly as the tool produced it.
          console.warn(`[Tiny Enhancer]: Tool-output compression skipped (${error?.message ?? error}).`);
        }
      });
    }

    // ==========================================
    // HOOK 7: INTRA-BLOCK TEXT LOOP GUARD
    // Guards against repeated text/spam within a single block of
    // reasoning or output, interrupting the session when the same
    // pattern repeats beyond the minimum span threshold.
    // ==========================================
    if (config.loopDetection !== "off") {
      const loopTextAbort = new AbortController();
      const loopTextBlocks = new Map<string, { tail: string; triggered: boolean }>();
      const loopTextInterrupting = new Set<string>();

      void (async () => {
        try {
          const events = ctx.event.subscribe({
            types: [
              "session.reasoning.started",
              "session.reasoning.delta",
              "session.reasoning.ended",
              "session.text.started",
              "session.text.delta",
              "session.text.ended",
            ],
            signal: loopTextAbort.signal,
          });
          for await (const event of events) {
            const data = event.data as {
              sessionID: string;
              assistantMessageID: string;
              ordinal: number;
              delta?: string;
            };
            const sessionID = String(data.sessionID ?? "");
            if (!sessionID) continue;
            const kind: "reasoning" | "text" = event.type.includes(".reasoning.") ? "reasoning" : "text";
            const key = `${sessionID}:${kind}:${String(data.assistantMessageID ?? "")}:${String(data.ordinal ?? "")}`;

            if (event.type.endsWith(".started")) {
              loopTextBlocks.set(key, { tail: "", triggered: false });
              continue;
            }
            if (event.type.endsWith(".ended")) {
              loopTextBlocks.delete(key);
              continue;
            }

            const delta = typeof data.delta === "string" ? data.delta : "";
            if (!delta) continue;
            const existing = loopTextBlocks.get(key);
            if (existing?.triggered) continue;

            const previousTail = existing?.tail ?? "";
            const combined = previousTail + delta;
            const firstEnd = Math.max(TEXT_LOOP_MIN_SPAN, previousTail.length + 1);
            let match: TextLoopMatch | null = null;
            for (let end = firstEnd; end <= combined.length; end++) {
              match = findTextLoopEndingAt(combined, end);
              if (match) break;
            }
            const tail = combined.length > TEXT_LOOP_TAIL_WINDOW
              ? combined.slice(-TEXT_LOOP_TAIL_WINDOW)
              : combined;
            const state = existing ?? { tail: "", triggered: false };
            state.tail = tail;
            loopTextBlocks.set(key, state);
            if (loopTextBlocks.size > 512) {
              const oldest = loopTextBlocks.keys().next().value;
              if (oldest && oldest !== key) loopTextBlocks.delete(oldest);
            }
            if (!match) continue;

            state.triggered = true;
            const blockKind = kind === "reasoning" ? "thinking" : "output";
            if (loopTextInterrupting.has(sessionID)) continue;
            loopTextInterrupting.add(sessionID);
            try {
              await ctx.session.interrupt({ sessionID });
              await ctx.session.synthetic({
                sessionID,
                text: buildTextLoopWarning(match, blockKind),
                description: "loop detection",
                delivery: "queue",
                resume: true,
              });
              console.warn(
                `[Loop detection]: Interrupted repeated ${match.kind} spam in ${blockKind === "thinking" ? "a thinking" : "an output"} block ` +
                `(${match.repeats} repeats of ${JSON.stringify(loopTruncate(match.unit, 40))}).`,
              );
            } catch (error: any) {
              // Fail open: an interrupt or synthetic-message failure must never break the session.
              console.warn(`[Loop detection]: Could not interrupt repeated text (${error?.message ?? error}); continuing.`);
            } finally {
              loopTextInterrupting.delete(sessionID);
            }
          }
        } catch (error: any) {
          if (!loopTextAbort.signal.aborted) {
            console.warn(`[Loop detection]: Text stream watcher stopped (${error?.message ?? error}); continuing without it.`);
          }
        }
      })();

      return () => loopTextAbort.abort();
    }
  }
});
