import type { Plugin } from "@opencode/plugin";

// Burst Mode: fan a work or multi-step job out to cheaper subagent sessions.
//
// The main agent keeps ownership of the plan, the type/interface decisions and
// the final review. Explorer subagents only read the repository and report
// file:line findings; worker subagents edit the files they were assigned, with
// at most one live worker per file, so two workers can never race on a path.
//
// The feature is activated from the `burst` block of the plugin options. A
// configured provider enables it automatically; `enabled: true` without a
// provider falls back to the main session's model. Without either, the module
// registers nothing and the main agent keeps working alone.

export const BURST_TOOL = "burst";
export const BURST_PROVIDERS = ["opencode-go", "openrouter"] as const;

export type BurstProvider = (typeof BURST_PROVIDERS)[number];
export type BurstKind = "explore" | "work";
export type BurstContext = Plugin.Context;

type AgentInfo = Awaited<ReturnType<BurstContext["agent"]["list"]>>["data"][number];
type ModelInfo = Awaited<ReturnType<BurstContext["model"]["list"]>>["data"][number];
type SessionMessage = Awaited<ReturnType<BurstContext["session"]["context"]>>[number];

/** Resolved `burst` plugin options. `model` stays empty for "cheapest advertised". */
export interface BurstConfig {
  enabled: true;
  provider?: BurstProvider;
  model: string;
  multiLimit?: number;
}

export interface BurstItem {
  kind: BurstKind;
  prompt: string;
  description?: string;
  agent?: string;
  files: string[];
  /** Work items: the example to mirror, the code to leave alone, the check to run. */
  example?: string;
  leaveAlone?: string;
  check?: string;
}

export interface BurstAgentSpec {
  /** Position in the burst, so the report keeps the caller's input order. */
  index: number;
  kind: BurstKind;
  /** Unset when the host gave no usable agent catalog; the host default is used. */
  agent?: string;
  description: string;
  prompt: string;
  files: string[];
}

export interface BurstAgentResult {
  index: number;
  kind: BurstKind;
  agent: string;
  description: string;
  sessionID: string;
  status: "completed" | "failed";
  summary: string;
  files: string[];
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^\.?\/+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
}

/**
 * Validate and normalise the `burst` block. Returns null when Burst Mode is
 * absent or explicitly disabled. A provider enables the feature automatically;
 * an explicit `enabled: true` without a provider means "use the main model".
 */
export function resolveBurstConfig(
  raw: unknown,
  warn: (message: string) => void = () => {},
): BurstConfig | null {
  if (!isRecord(raw)) return null;
  if (raw.enabled === false) return null;
  const provider = asText(raw.provider);
  if (raw.enabled !== true && !provider) return null;
  if (provider && !(BURST_PROVIDERS as readonly string[]).includes(provider)) {
    warn(`Provider '${provider}' is not supported yet; use one of ${BURST_PROVIDERS.join(", ")}.`);
    return null;
  }
  const requestedLimit = typeof raw.multiLimit === "number" ? raw.multiLimit : Number.NaN;
  const multiLimit = Number.isInteger(requestedLimit) && requestedLimit >= 1 ? requestedLimit : undefined;
  if (raw.multiLimit !== undefined && multiLimit === undefined) {
    warn("multiLimit must be a positive integer; the main agent will then size each burst itself.");
  }
  const model = asText(raw.model).toLowerCase();
  return {
    enabled: true,
    ...(provider ? { provider: provider as BurstProvider } : {}),
    // "auto" and "cheapest" mean the same as omitting the model, matching the
    // decision block's alias.
    model: model === "auto" || model === "cheapest" ? "" : asText(raw.model),
    ...(multiLimit === undefined ? {} : { multiLimit }),
  };
}

/**
 * Burst Mode targets the two conversation types that actually fan out. The
 * verdict comes from the System One task-type tool; an unclassified
 * conversation keeps the tool available.
 */
export function burstTaskEligible(type: string | undefined): boolean {
  return type === "work" || type === "multi-step";
}

/**
 * Cheapest model that can actually drive a coding subagent: a chat model whose
 * catalog entry enables tools and emits text. Ties break by model id so the
 * same catalog always resolves to the same choice. When no catalog entry carries
 * a price, the first usable model by id is taken so Burst still works on a host
 * that reports no cost data.
 */
export function cheapestBurstModel(models: ReadonlyArray<ModelInfo>): { providerID: string; id: string } | undefined {
  const usable = models.filter(
    (model) =>
      model.enabled &&
      model.status !== "deprecated" &&
      (model.type === undefined || model.type === "chat") &&
      model.capabilities.tools &&
      model.capabilities.output.includes("text"),
  );
  const priced = usable
    .filter((model) => model.cost.length > 0)
    .map((model) => ({
      model,
      price: model.cost.reduce((sum, cost) => sum + cost.input + cost.output, 0),
    }))
    .sort((a, b) => a.price - b.price || a.model.modelID.localeCompare(b.model.modelID));
  const chosen =
    priced[0]?.model ??
    [...usable].sort((a, b) => a.modelID.localeCompare(b.modelID))[0];
  return chosen ? { providerID: chosen.providerID, id: chosen.modelID } : undefined;
}

const BURST_HOST_PROVIDER_IDS: Record<BurstProvider, ReadonlyArray<string>> = {
  // The Go subscription is delivered through the signed-in OpenCode account,
  // whose provider id is "opencode" in some hosts and "opencode-go" in others;
  // the preset name is tried first and the account provider is the fallback.
  "opencode-go": ["opencode-go", "opencode"],
  openrouter: ["openrouter"],
};

/**
 * Map the configured preset to the host provider id that actually carries the
 * models. The host catalog decides: the first candidate with chat models wins,
 * and the preset name itself is the last resort so a pinned `burst.model` can
 * still be attempted when the catalog is unavailable.
 */
async function resolveBurstHostProvider(
  ctx: BurstContext,
  provider: BurstProvider,
): Promise<{ providerID: string; models: ReadonlyArray<ModelInfo> }> {
  const candidates = BURST_HOST_PROVIDER_IDS[provider];
  const catalog = await ctx.model
    .list({ location: { directory: ctx.location.directory }, types: ["chat"] })
    .catch(() => undefined);
  const models = catalog?.data ?? [];
  for (const id of candidates) {
    const forProvider = models.filter((model) => model.providerID === id);
    if (forProvider.length > 0) return { providerID: id, models: forProvider };
  }
  return { providerID: candidates[0], models: [] };
}

/**
 * Resolve the subagent model once per burst tool call. A configured provider
 * uses its explicit model, or the cheapest model that provider advertises in
 * the host catalog. Without a provider the main session's own model is reused.
 */
export async function resolveBurstModel(
  ctx: BurstContext,
  config: BurstConfig,
  mainSessionID: string,
): Promise<{ providerID: string; id: string; variant?: string }> {
  if (!config.provider) {
    const session = await ctx.session.get({ sessionID: mainSessionID });
    if (!session.model) {
      throw new Error("Could not read the main session's model; set burst.provider explicitly.");
    }
    return {
      providerID: session.model.providerID,
      id: session.model.id,
      ...(session.model.variant ? { variant: session.model.variant } : {}),
    };
  }
  const host = await resolveBurstHostProvider(ctx, config.provider);
  if (config.model) return { providerID: host.providerID, id: config.model };
  const selected = cheapestBurstModel(host.models);
  if (!selected) {
    throw new Error(
      `Found no enabled, tool-capable chat model for provider '${config.provider}' (host ids: ${BURST_HOST_PROVIDER_IDS[config.provider].join(", ")}). Configure that provider or set burst.model explicitly.`,
    );
  }
  return selected;
}

function availableSubagents(agents: ReadonlyArray<AgentInfo>): ReadonlyArray<AgentInfo> {
  return agents.filter((agent) => agent.mode !== "primary" && !agent.hidden);
}

function pickAgent(agents: ReadonlyArray<AgentInfo>, requested: string | undefined, kind: BurstKind): string | undefined {
  const available = availableSubagents(agents);
  if (requested) {
    const match = available.find((agent) => agent.id === requested || agent.name === requested);
    if (match) return match.id;
    throw new Error(`Requested agent '${requested}', but no such subagent is available.`);
  }
  // An empty catalog means the host did not answer: let it pick its own default
  // subagent instead of refusing to deploy at all.
  if (available.length === 0) return undefined;
  const byID = (id: string) => available.find((agent) => agent.id === id);
  const preferred = kind === "explore" ? ["explore", "general"] : ["general", "build"];
  for (const id of preferred) if (byID(id)) return id;
  return available[0].id;
}

function messageText(message: SessionMessage): string {
  if (message.type !== "assistant") return "";
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

/** Read the final assistant text of a child session. */
export function burstResultText(messages: ReadonlyArray<SessionMessage>): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = messageText(messages[index]);
    if (text) return text;
  }
  return "";
}

/** First provider error recorded in a child session, if any. */
export function burstSessionError(messages: ReadonlyArray<SessionMessage>): string | undefined {
  for (const message of messages) {
    if (message.type !== "assistant" || !message.error) continue;
    const text = asText(message.error.message);
    if (text) return text;
  }
  return undefined;
}

/** Whether a report carries at least one `path:line` style reference. */
export function hasLocationReferences(text: string): boolean {
  return /(?:[\w.@/-]+\/)?[\w.@-]+\.[A-Za-z0-9]+:\d+/.test(text);
}

// One file, one worker: every path a work item lists is reserved, so a second
// item cannot overlap it. A path belongs to at most one live worker across all
// concurrent bursts in this process, keyed by repository root.
const activeFileClaims = new Map<string, string>();

// Files a worker actually writes, captured from edit/write tool calls in its
// child session. Tracked only while that burst owns the session, so the map
// never grows with finished bursts.
const trackedWrites = new Map<string, Set<string>>();
const EDIT_TOOL = /^(edit|write|multiedit|patch|apply_?patch|create_?file|str_?replace)/i;

function writtenPath(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  for (const key of ["filePath", "file_path", "path", "file"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function recordWrite(sessionID: string, tool: string, input: unknown, completed: boolean): void {
  const files = trackedWrites.get(sessionID);
  if (!files || !completed || !EDIT_TOOL.test(tool)) return;
  const path = writtenPath(input);
  if (path) files.add(normalizePath(path));
}

function startTracking(sessionID: string): void {
  trackedWrites.set(sessionID, new Set());
}

/** What a worker actually wrote, relative to the repository root. */
function collectWrites(sessionID: string, root: string): string[] {
  const files = trackedWrites.get(sessionID);
  trackedWrites.delete(sessionID);
  if (!files) return [];
  const prefix = `${normalizePath(root)}/`;
  return [...files].map((file) => (file.startsWith(prefix) ? file.slice(prefix.length) : file)).sort();
}

export function burstFileClaims(item: { kind: BurstKind; files?: ReadonlyArray<string> }): string[] {
  if (item.kind === "explore") return [];
  return [...new Set((item.files ?? []).map(normalizePath).filter(Boolean))];
}

function parseItem(raw: unknown, index: number): BurstItem {
  if (!isRecord(raw)) throw new Error(`Item ${index + 1} must be an object.`);
  const kind = asText(raw.kind);
  if (kind !== "explore" && kind !== "work") {
    throw new Error(`Item ${index + 1} needs kind 'explore' or 'work'.`);
  }
  const prompt = asText(raw.prompt);
  if (!prompt) throw new Error(`Item ${index + 1} needs a non-empty prompt.`);
  const files = Array.isArray(raw.files)
    ? raw.files.filter((file): file is string => typeof file === "string").map(normalizePath).filter(Boolean)
    : [];
  if (kind === "work" && files.length === 0) {
    throw new Error(`Item ${index + 1} is a work item; assign at least one file.`);
  }
  const description = asText(raw.description);
  const agent = asText(raw.agent);
  const example = asText(raw.example);
  const leaveAlone = asText(raw.leaveAlone);
  const check = asText(raw.check);
  return {
    kind,
    prompt,
    files,
    ...(description ? { description } : {}),
    ...(agent ? { agent } : {}),
    ...(example ? { example } : {}),
    ...(leaveAlone ? { leaveAlone } : {}),
    ...(check ? { check } : {}),
  };
}

function explorationPrompt(item: BurstItem, index: number, total: number): string {
  return [
    `[burst exploration ${index + 1}/${total}] You are an explorer subagent. Work read-only: do not edit files and do not run commands that change the repository.`,
    `Task: ${item.prompt}`,
    "Think independently of the other explorers: follow the strongest lead until the question is answered with evidence.",
    "Return a compact summary for the main agent. In a Findings section, every claim carries `path:line` (or a tight `path:start-end` range) and a one-line explanation. Name the commands or searches that established the result and anything you could not verify.",
  ].join("\n\n");
}

function workPrompt(item: BurstItem, index: number, total: number, root: string): string {
  return [
    `[burst work ${index + 1}/${total}] You are one worker subagent. You are the only agent allowed to touch the files assigned to you; do not edit any other path.`,
    `Repository root: ${root}`,
    `Assigned files: ${item.files.join(", ")}`,
    "The main agent already fixed the types, function signatures, names and overall shape of this change. Follow that contract exactly. Do not redesign the public surface.",
    `Changes expected:\n${item.prompt}`,
    item.example ? `Follow this example:\n${item.example}` : "",
    item.leaveAlone ? `Leave alone:\n${item.leaveAlone}` : "",
    item.check
      ? `Basic check to run:\n${item.check}`
      : "After editing, run the lightest useful check on these files: the repository's `bun run check` when package.json defines it, otherwise `bunx tsc --noEmit` when a tsconfig exists, otherwise a syntax or import check.",
    "Read every assigned file before editing. Keep diffs minimal and local; leave unrelated code, formatting and comments alone. Never commit, push, stage or revert work.",
    "Fix failures that your own edits caused and report checks that cannot run.",
    "Finish with: what changed in each file, the exact check command and its result, remaining risks, and anything the main agent must verify or wire up.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildBurstSpec(
  item: BurstItem,
  index: number,
  total: number,
  agent: string | undefined,
  root: string,
): BurstAgentSpec {
  return {
    index,
    kind: item.kind,
    ...(agent ? { agent } : {}),
    description:
      item.description ??
      (item.kind === "explore"
        ? `Explore: ${item.prompt.slice(0, 60)}`
        : `Edit: ${item.files[0] ?? "assigned files"}`),
    files: item.files,
    prompt: item.kind === "explore" ? explorationPrompt(item, index, total) : workPrompt(item, index, total, root),
  };
}

export function buildBurstNote(config: BurstConfig, taskType?: string): string {
  const limit =
    config.multiLimit === undefined
      ? "There is no configured multiLimit: deploy as many independent explorers as the task can use well."
      : `At most ${config.multiLimit} explorer subagent(s) run at once; further explorers are queued behind them. File workers run in parallel under the one-worker-per-file rule.`;
  return [
    "## Burst Mode",
    `${taskType ? `This ${taskType} task qualifies` : "This conversation qualifies"} for Burst Mode. Use the \`${BURST_TOOL}\` tool whenever independent exploration or multi-file work can run in parallel. You remain the owner of the plan and the final review.`,
    `- Exploration: call \`${BURST_TOOL}\` with one \`kind: "explore"\` item per independent question. Each explorer returns a summary whose findings carry \`path:line\` references; use those findings yourself instead of repeating the search.`,
    `- Implementation: before delegating, fix the types, function signatures, naming conventions and the example to follow, and put what must be left alone in the item's \`prompt\`. Then call \`${BURST_TOOL}\` with \`kind: "work"\` items, listing in \`files\` every path that worker owns. In each item give the precise edits or writes expected, pass any example under \`example\`, pass exclusions under \`leaveAlone\`, and name the verification under \`check\`. Split by file when the changes are independent.`,
    "- Never give the same file to two work items in one burst; the tool rejects the later overlapping assignment.",
    `- ${limit}`,
    "Review every returned summary yourself and inspect the changed files; do not blindly trust a subagent's report.",
  ].join("\n");
}

const BURST_START_TIMEOUT_MS = 60_000;
const BURST_START_POLL_MS = 150;
// A busy child that produces no new transcript entry for this long is treated
// as stalled, so a host wake-up loop cannot hang the tool forever.
const BURST_STALL_TIMEOUT_MS = 15 * 60_000;

async function waitForSession(ctx: BurstContext, sessionID: string, signal: AbortSignal): Promise<void> {
  // The wait is raced against the abort signal: interrupting the child does not
  // necessarily settle the host's completion wait, and a cancelled tool call
  // must not hang the session. On abort the child is interrupted so an
  // abandoned burst does not leave subagents burning tokens.
  if (signal.aborted) {
    await Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => undefined);
    throw new Error("Burst cancelled.");
  }
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void Promise.resolve(ctx.session.interrupt({ sessionID })).catch(() => undefined);
      reject(new Error("Burst cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([Promise.resolve(ctx.session.wait({ sessionID })), aborted]);
  } catch (error: unknown) {
    if (signal.aborted) throw new Error("Burst cancelled.");
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (signal.aborted) throw new Error("Burst cancelled.");
}

/**
 * Wait for a child session to finish and return its transcript. A prompt is
 * queued, so the session can still look idle right after `prompt`: poll until
 * the child is busy, has answered, or has already finished, then wait for
 * completion. A child that never starts — or whose completion wake-up brings no
 * new turn — is reported instead of waiting forever.
 */
async function settleSession(
  ctx: BurstContext,
  sessionID: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<SessionMessage>> {
  const started = Date.now();
  let lastCount = -1;
  let lastProgress = started;
  for (;;) {
    if (signal.aborted) throw new Error("Burst cancelled.");
    const info = await ctx.session.get({ sessionID });
    const messages = await ctx.session.context({ sessionID });
    const busy = Boolean(info.time.busy);
    const answered = messages.some((message) => message.type === "assistant" && messageText(message) !== "");
    // A run is over when the child is idle and has ended with an outcome or
    // produced a text answer. Reading while it is still busy would truncate a
    // worker that is between tool calls, and a queued prompt briefly leaves the
    // session idle with its user message already recorded, so message presence
    // alone does not mean the run ended.
    if (!busy && (info.outcome || answered)) return messages;
    if (messages.length !== lastCount) {
      lastCount = messages.length;
      lastProgress = Date.now();
    }
    if (busy) {
      // The prompt is running; completion wakes the wait. Re-read the transcript
      // afterwards, because a wait can also return while the queued prompt has
      // not produced a turn yet. A pause between wake-ups avoids a hot loop on a
      // host whose wait returns immediately.
      if (Date.now() - lastProgress >= BURST_STALL_TIMEOUT_MS) {
        throw new Error(
          `The subagent produced no progress for ${Math.round(BURST_STALL_TIMEOUT_MS / 60_000)} minutes; it was left running in ${sessionID}.`,
        );
      }
      await waitForSession(ctx, sessionID, signal);
      await new Promise((resolve) => setTimeout(resolve, BURST_START_POLL_MS));
      continue;
    }
    if (Date.now() - started >= BURST_START_TIMEOUT_MS) {
      // Idle without an outcome and without an answer: the prompt never ran.
      return messages;
    }
    await new Promise((resolve) => setTimeout(resolve, BURST_START_POLL_MS));
  }
}

function failedResult(spec: BurstAgentSpec, error: string, sessionID = ""): BurstAgentResult {
  return {
    index: spec.index,
    kind: spec.kind,
    agent: spec.agent ?? "default",
    description: spec.description,
    sessionID,
    status: "failed",
    summary: "",
    files: [],
    error,
  };
}

async function deployOne(
  ctx: BurstContext,
  model: { providerID: string; id: string; variant?: string },
  spec: BurstAgentSpec,
  parentSessionID: string,
  root: string,
  signal: AbortSignal,
): Promise<BurstAgentResult> {
  let sessionID = "";
  try {
    if (signal.aborted) throw new Error("Burst cancelled before deployment.");
    const child = await ctx.session.create({
      parentID: parentSessionID,
      title: `Burst ${spec.kind}: ${spec.description}`.slice(0, 120),
      ...(spec.agent ? { agent: spec.agent } : {}),
      model,
      location: { directory: root },
    });
    sessionID = child.id;
    startTracking(sessionID);
    await ctx.session.prompt({ sessionID, text: spec.prompt });
    const messages = await settleSession(ctx, sessionID, signal);
    const error = burstSessionError(messages);
    if (error) return failedResult(spec, error, sessionID);
    if (!messages.some((message) => message.type === "assistant")) {
      const outcome = await ctx.session.get({ sessionID }).then(
        (info) => info.outcome,
        () => undefined,
      );
      const reason =
        outcome === "failed"
          ? "The subagent run failed before producing an answer."
          : outcome === "interrupted"
            ? "The subagent run was interrupted before producing an answer."
            : "The subagent stopped without a completed assistant turn.";
      return failedResult(spec, `${reason} Open session ${sessionID} to see what happened.`, sessionID);
    }
    const summary = burstResultText(messages);
    if (spec.kind === "explore") {
      const warning =
        summary && !hasLocationReferences(summary)
          ? "⚠ This report carries no `path:line` reference; verify its claims before relying on them.\n\n"
          : "";
      return {
        index: spec.index,
        kind: spec.kind,
        agent: spec.agent ?? "default",
        description: spec.description,
        sessionID,
        status: "completed",
        summary: `${warning}${summary || "(the subagent's final turn had no text; inspect the session)"}`,
        files: [],
      };
    }
    // A worker's report names the files it owns; the writes recorded through the
    // tool hook show what it actually changed, and a path outside the assignment
    // is called out so the main agent checks for collateral damage.
    const written = collectWrites(sessionID, root);
    const assigned = new Set(spec.files);
    const outside = written.filter((file) => !assigned.has(file));
    const files = written.length > 0 ? written : spec.files;
    const strayed =
      outside.length > 0
        ? `\n\n⚠ Wrote outside the assignment: ${outside.join(", ")}`
        : "";
    return {
      index: spec.index,
      kind: spec.kind,
      agent: spec.agent ?? "default",
      description: spec.description,
      sessionID,
      status: "completed",
      summary: `${summary || "(the subagent's final turn had no text; inspect the session)"}${strayed}`,
      files,
    };
  } catch (error: unknown) {
    if (sessionID) trackedWrites.delete(sessionID);
    return failedResult(spec, error instanceof Error ? error.message : String(error), sessionID);
  }
}

/** Run every spec, keeping at most `multiLimit` explorers in flight at once. */
export async function runBurst(
  ctx: BurstContext,
  model: { providerID: string; id: string; variant?: string },
  specs: ReadonlyArray<BurstAgentSpec>,
  multiLimit: number | undefined,
  parentSessionID: string,
  root: string,
  signal: AbortSignal,
): Promise<BurstAgentResult[]> {
  const results = new Map<number, BurstAgentResult>();
  const queue = specs.filter((spec) => spec.kind === "explore");
  const workers = specs.filter((spec) => spec.kind === "work");
  const lanes = Math.min(Math.max(1, multiLimit ?? queue.length), queue.length);
  const runExplorer = async (): Promise<void> => {
    for (;;) {
      const spec = queue.shift();
      if (!spec || signal.aborted) return;
      results.set(spec.index, await deployOne(ctx, model, spec, parentSessionID, root, signal));
    }
  };
  const tasks: Array<Promise<unknown>> = [];
  for (let lane = 0; lane < lanes; lane += 1) tasks.push(runExplorer());
  for (const spec of workers) {
    tasks.push(
      deployOne(ctx, model, spec, parentSessionID, root, signal).then((result) => {
        results.set(spec.index, result);
      }),
    );
  }
  await Promise.all(tasks);
  // An aborted burst leaves queued explorers unrun; report them as failed so
  // the main agent knows which assignments still need doing.
  return specs.map(
    (spec) =>
      results.get(spec.index) ??
      failedResult(spec, signal.aborted ? "Burst cancelled before this item ran." : "Subagent produced no result."),
  );
}

function formatResults(results: readonly BurstAgentResult[], config: BurstConfig): string {
  const done = results.filter((result) => result.status === "completed").length;
  const limit = config.multiLimit === undefined ? "unlimited" : String(config.multiLimit);
  const blocks = results.map((result) => {
    const header = `${result.index + 1}. ${result.kind} · ${result.agent} · ${result.description}`;
    if (result.status === "failed") {
      const session = result.sessionID ? `\nSession: ${result.sessionID}` : "";
      return `### ${header}\n**Failed:** ${result.error ?? "unknown error"}${session}`;
    }
    const session = result.sessionID ? `\nSession: ${result.sessionID}` : "";
    const files = result.files.length > 0 ? `\nFiles: ${result.files.join(", ")}` : "";
    return `### ${header}${files}${session}\n\n${result.summary}`;
  });
  return [
    `[${BURST_TOOL}] ${done}/${results.length} subagent(s) completed (multiLimit: ${limit}).`,
    "Review these reports before continuing: the summaries are the subagents' own claims, so inspect their changed files yourself.",
    ...blocks,
  ].join("\n\n");
}

/**
 * Cache whether a session is a main conversation (no parent) or a subagent
 * child. Burst Mode only belongs in a main conversation: a child must finish
 * the assignment it was given, not fan out again.
 */
export function createPrimarySessionResolver(
  ctx: BurstContext,
): (sessionID: string) => Promise<boolean> {
  const cache = new Map<string, boolean>();
  return async (sessionID: string) => {
    const cached = cache.get(sessionID);
    if (cached !== undefined) return cached;
    let primary = false;
    try {
      primary = !(await ctx.session.get({ sessionID })).parentID;
    } catch {
      // An unreadable session stays silent rather than nudging the wrong one.
      primary = false;
    }
    cache.set(sessionID, primary);
    return primary;
  };
}

/**
 * Register the per-request Burst note on its own. The entry point uses it when
 * Burst is configured but System One orchestration is disabled, so the tool
 * still advertises itself in a main conversation.
 */
export async function registerBurstNote(ctx: BurstContext, config: BurstConfig): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);
  await ctx.session.hook("context", async (event) => {
    if (!(await isPrimarySession(event.sessionID))) return;
    event.system.push({ type: "text", text: buildBurstNote(config) });
  });
}

export async function registerBurstTool(ctx: BurstContext, config: BurstConfig): Promise<void> {
  // One process-wide hook records which files each tracked child writes. It
  // ignores every session Burst is not tracking, so unrelated conversations and
  // their own edits are untouched.
  try {
    await ctx.tool.hook("execute.after", (event) => {
      recordWrite(event.sessionID, event.tool, event.input, event.status === "completed");
    });
  } catch {
    // Write tracking is best-effort: without the hook the report falls back to
    // the assigned files instead of failing the burst.
  }
  await ctx.tool.transform((editor) => {
    editor.add({
      name: BURST_TOOL,
      description:
        "Burst Mode: deploy independent subagents in parallel. Use `explore` items to map code (each returns path:line findings) and `work` items to edit files after the main agent has fixed the types, signatures and conventions. Work items take `files` (owned paths), the precise changes in `prompt`, plus optional `example`, `leaveAlone` and `check`. A file may belong to only one work item; overlapping assignments are rejected. Every item runs in its own child session and the tool waits for all of them.",
      input: {
        type: "object",
        properties: {
          items: {
            type: "array",
            minItems: 1,
            description: "Independent subagent assignments; work items must claim distinct files.",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["explore", "work"] },
                prompt: {
                  type: "string",
                  description:
                    "Complete, self-contained assignment. For work items: the precise edits/writes, the contract to follow, the example to follow, what to leave alone, and the check to run.",
                },
                description: { type: "string", description: "Short label shown in the burst report." },
                files: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Repository-relative paths owned by this worker. Required for work items; no path may appear in two items.",
                },
                agent: {
                  type: "string",
                  description: "Optional subagent id override; defaults to explore/general.",
                },
                example: {
                  type: "string",
                  description:
                    "Work items: the existing code or pattern to mirror, as a path plus the excerpt, when consistency matters.",
                },
                leaveAlone: {
                  type: "string",
                  description:
                    "Work items: files, exports, comments or behaviors that must not be touched by this edit.",
                },
                check: {
                  type: "string",
                  description:
                    "Work items: the exact basic check to run after editing (for example `bun run check`); omit to let the worker pick the lightest useful one.",
                },
              },
              required: ["kind", "prompt"],
              additionalProperties: false,
            },
          },
        },
        required: ["items"],
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const sessionID = String(context?.sessionID ?? "");
        if (!sessionID) return { content: `[${BURST_TOOL}] Cannot identify the calling session.` };
        try {
          if ((await ctx.session.get({ sessionID })).parentID) {
            return {
              content: `[${BURST_TOOL}] Burst Mode runs from the main session only; finish this assignment yourself and report back.`,
            };
          }
        } catch {
          // The parent check is advisory: a failed read must not break the call.
        }

        const rawItems = Array.isArray(input?.items) ? (input.items as unknown[]) : [];
        if (rawItems.length === 0) {
          return {
            content: `[${BURST_TOOL}] Pass at least one item, each with kind 'explore' or 'work' and a prompt.`,
          };
        }
        let items: BurstItem[];
        try {
          items = rawItems.map(parseItem);
        } catch (error: unknown) {
          return { content: `[${BURST_TOOL}] ${error instanceof Error ? error.message : String(error)}` };
        }

        const root = ctx.location.directory;
        // Every assigned file is reserved for exactly one worker. Claims are
        // taken in input order, so the first item owns a path and any later
        // item that lists it is rejected whole (no partial overlap).
        const claimKey = (file: string) => `${root}\u0000${file}`;
        const claims = new Map<string, number>();
        const accepted: BurstItem[] = [];
        const rejected: string[] = [];
        items.forEach((item, index) => {
          const files = burstFileClaims(item);
          if (files.length === 0) {
            accepted.push(item);
            return;
          }
          const localOwner = files.find((file) => claims.has(claimKey(file)));
          const liveOwner = files.find((file) => activeFileClaims.has(claimKey(file)));
          const label = item.description ?? item.prompt.slice(0, 60);
          if (localOwner) {
            rejected.push(`- ${label} → ${localOwner} is already assigned to item ${claims.get(claimKey(localOwner))! + 1}; it was not deployed.`);
            return;
          }
          if (liveOwner) {
            rejected.push(`- ${label} → ${liveOwner} belongs to another running burst; it was not deployed.`);
            return;
          }
          for (const file of files) claims.set(claimKey(file), index);
          accepted.push(item);
        });
        if (accepted.length === 0) {
          return {
            content: `[${BURST_TOOL}] Nothing was deployed; every item overlaps a file another worker already owns.\n\n${rejected.join("\n")}`,
          };
        }

        // Reserve the paths only while this burst runs; the finally block below
        // releases them after every worker settles, even on an early error.
        const reserved = accepted.flatMap((item) => burstFileClaims(item).map(claimKey));
        for (const key of reserved) activeFileClaims.set(key, sessionID);

        try {
          let model: { providerID: string; id: string; variant?: string };
          try {
            model = await resolveBurstModel(ctx, config, sessionID);
          } catch (error: unknown) {
            return { content: `[${BURST_TOOL}] ${error instanceof Error ? error.message : String(error)}` };
          }
          let agents: ReadonlyArray<AgentInfo> = [];
          try {
            agents = (await ctx.agent.list()).data;
          } catch {
            // A catalog read failure only removes agent-name preference; the
            // tool still deploys with the host's default subagent.
          }
          // An item whose requested agent does not exist is dropped instead of
          // failing the whole burst, and its file claims are released at once.
          const specs: BurstAgentSpec[] = [];
          const skipped: string[] = [];
          for (const item of accepted) {
            try {
              specs.push(
                buildBurstSpec(item, specs.length, accepted.length, pickAgent(agents, item.agent, item.kind), root),
              );
            } catch (error: unknown) {
              const label = item.description ?? item.prompt.slice(0, 60);
              skipped.push(`- ${label} was not deployed: ${error instanceof Error ? error.message : String(error)}`);
              for (const file of burstFileClaims(item)) activeFileClaims.delete(claimKey(file));
            }
          }
          const notes = [...rejected, ...skipped];
          if (specs.length === 0) {
            return { content: `[${BURST_TOOL}] Nothing was deployed.\n\n${notes.join("\n")}` };
          }

          // A V2 tool context may not expose an abort signal; when it does, a
          // cancelled burst interrupts its children instead of leaving them
          // running. Otherwise the host's own tool interruption ends the call.
          const signal: AbortSignal = context?.signal ?? new AbortController().signal;
          const results = await runBurst(ctx, model, specs, config.multiLimit, sessionID, root, signal);
          console.log(
            `[Burst Mode]: ${specs.length} subagent(s) deployed on ${model.providerID}/${model.id}` +
              `${config.multiLimit ? ` (multiLimit ${config.multiLimit})` : ""}.`,
          );
          return {
            content: `${formatResults(results, config)}${notes.length > 0 ? `\n\n**Rejected**\n${notes.join("\n")}` : ""}`,
          };
        } finally {
          for (const key of reserved) activeFileClaims.delete(key);
        }
      },
    });
  });
}
