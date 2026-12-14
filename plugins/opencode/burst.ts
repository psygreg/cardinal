import { Agent, Model } from "@opencode/plugin";
import type { Plugin } from "@opencode/plugin";

// Burst Mode: expose two native subagents to work and multi-step-job
// conversations. The main agent launches them with the host's `subagent` tool,
// which returns as soon as a child session starts, so independent assignments
// run concurrently instead of waiting behind one aggregate tool call.
//
// The feature is activated from the `burst` block of the plugin options. A
// configured provider pins the cheapest paid tool-capable chat model on the
// subagents; without one they inherit the main session's model.
export const BURST_EXPLORE_AGENT = "burst-explore";
export const BURST_WORKER_AGENT = "burst-worker";

export const BURST_PROVIDERS = ["opencode-go", "openrouter"] as const;
export type BurstProvider = (typeof BURST_PROVIDERS)[number];
export type BurstContext = Plugin.Context;

type ModelInfo = Awaited<ReturnType<BurstContext["model"]["list"]>>["data"][number];

/** How strongly Burst Mode keeps work on its subagents in a main session. */
export type BurstEnforcement = "strict" | "writes" | "off";

/** Resolved `burst` plugin options. `model` stays empty for "cheapest paid". */
export interface BurstConfig {
  enabled: true;
  provider?: BurstProvider;
  model?: string;
  multiLimit?: number;
  enforce: BurstEnforcement;
}

export interface BurstModel {
  providerID: string;
  id: string;
}

export const BURST_EXPLORE_DESCRIPTION =
  "Read-only explorer for Burst Mode. The main agent must delegate broad searches (grep, glob, semantic_search, directory listings) to it: those calls are refused in the main session while enforcement is on. Launch one per independent question; each returns compact `path:line` findings.";

export const BURST_WORKER_DESCRIPTION =
  "Implementation worker for Burst Mode. The main agent must delegate file edits to it: its own edit, write and patch calls are refused while enforcement is on. Launch one per independent file group after fixing the types and signatures yourself; list owned paths under `Files:` in the prompt and never share a path between live workers.";

export const BURST_EXPLORE_INSTRUCTIONS = `You are a read-only Burst Mode explorer.

- Work from the repository and answer exactly the question in the assignment. Follow the strongest useful lead until the question has an evidence-backed answer.
- Do not edit, create, delete, move, stage or commit files. Use the shell only for read-only inspection.
- Return a compact report for the main agent. In a Findings section, every claim carries a \`path:line\` (or \`path:start-end\`) reference with a one-line explanation. Name the searches or commands that produced the evidence when that helps the main agent verify it.
- Report dead ends briefly so the main agent does not repeat them. Do not start other subagents.`;

export const BURST_WORKER_INSTRUCTIONS = `You are one Burst Mode implementation worker.

- The assignment lists the paths you own under a \`Files:\` line. Read each assigned file before editing. Edit only those paths; if the work needs another file, stop and report that instead of touching it. The host blocks editing tools outside your list, so never work around that with shell redirection or a script.
- The main agent fixed the types, function signatures, naming conventions and example to follow. Follow that contract exactly and do not redesign the public surface on your own.
- When the assignment has \`Example:\`, \`Leave alone:\` or \`Check:\` sections, mirror the example, leave the listed code untouched and run the named check.
- Keep the diff minimal and local to the assignment. Never stage, commit, push, revert or rewrite unrelated changes.
- After editing, run the lightest useful check. Fix failures caused by your changes; report checks you could not run and why.
- Finish with what changed in each file, the exact check and its result, any risk, and anything the main agent must wire up or review. Do not start other subagents.`;

/**
 * Validate and normalise the `burst` block. Returns null when Burst Mode is
 * absent or explicitly disabled, so nothing is registered in that case. A
 * provider enables the feature automatically; `enabled: true` without a
 * provider means the subagents inherit the main session's model.
 */
export function resolveBurstConfig(
  raw: unknown,
  warn: (message: string) => void = (message) => console.warn(`[Burst Mode]: ${message}`),
): BurstConfig | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warn("burst must be an object; ignoring it.");
    return null;
  }
  const options = raw as Record<string, unknown>;
  if (options.enabled === false) return null;
  let provider: BurstProvider | undefined;
  if (options.provider !== undefined) {
    if (typeof options.provider === "string" && (BURST_PROVIDERS as readonly string[]).includes(options.provider)) {
      provider = options.provider as BurstProvider;
    } else {
      warn(`Unsupported burst.provider '${String(options.provider)}'; use one of ${BURST_PROVIDERS.join(", ")}.`);
      return null;
    }
  }
  if (options.enabled !== true && !provider) return null;
  let model: string | undefined;
  if (options.model !== undefined) {
    const requested = typeof options.model === "string" ? options.model.trim() : "";
    // "auto" and "cheapest" mean the same as omitting the model, matching the
    // decision block's alias.
    if (requested && requested.toLowerCase() !== "auto" && requested.toLowerCase() !== "cheapest") model = requested;
    else if (!requested) {
      warn("burst.model must be a non-empty model id; using the cheapest paid model instead.");
    }
  }
  let multiLimit: number | undefined;
  if (options.multiLimit !== undefined) {
    if (typeof options.multiLimit === "number" && Number.isInteger(options.multiLimit) && options.multiLimit > 0) {
      multiLimit = options.multiLimit;
    } else {
      warn("multiLimit must be a positive integer; the main agent will then size each burst itself.");
    }
  }
  let enforce: BurstEnforcement = "strict";
  if (options.enforce !== undefined) {
    if (options.enforce === false || options.enforce === "off") enforce = "off";
    else if (options.enforce === "writes") enforce = "writes";
    else if (options.enforce === true || options.enforce === "strict") enforce = "strict";
    else {
      warn(`burst.enforce must be "strict", "writes" or "off"; using "strict".`);
    }
  }
  if (model && !provider) {
    // A model id means nothing without the provider that serves it: child
    // sessions inherit the main conversation's model in that case.
    warn("burst.model needs burst.provider to name its provider; ignoring it and using the main session's model.");
    model = undefined;
  }
  return {
    enabled: true,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(multiLimit ? { multiLimit } : {}),
    enforce,
  };
}

/**
 * Burst Mode targets the two conversation types that actually fan out. Mirrors
 * the task-type gate used elsewhere, but stays local because `burst.ts` is a
 * leaf module that must not import `decision.ts`.
 */
export function burstTaskEligible(taskType?: string): boolean {
  if (!taskType) return true;
  const kind = taskType.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return kind === "work" || kind.startsWith("multi-step");
}

function price(model: ModelInfo): number {
  const tier = model.cost[0];
  if (!tier) return Number.POSITIVE_INFINITY;
  return tier.input + tier.output;
}

/**
 * Pick the cheapest enabled chat model that can actually drive a coding
 * subagent: tools on, text output, and not deprecated. Free promotional models
 * are skipped while a paid option exists — they are routinely rate-limited or
 * withdrawn mid-session, which would strand an assignment — so the choice is the
 * cheapest paid model. A catalog that reports no prices (a subscription
 * provider, a self-hosted gateway) falls back to the first usable id by name,
 * which keeps the result deterministic. Ties break by model id.
 */
export function cheapestBurstModel(models: ReadonlyArray<ModelInfo>): BurstModel | undefined {
  const usable = models.filter(
    (model) =>
      model.enabled &&
      model.status !== "deprecated" &&
      (model.type === undefined || model.type === "chat") &&
      model.capabilities.tools &&
      model.capabilities.output.includes("text"),
  );
  const ranked = usable
    .map((model) => ({ model, price: price(model) }))
    .sort((a, b) => a.price - b.price || a.model.modelID.localeCompare(b.model.modelID));
  const paid = ranked.filter((entry) => Number.isFinite(entry.price) && entry.price > 0);
  const chosen = (paid.length > 0 ? paid : ranked)[0]?.model;
  return chosen ? { providerID: chosen.providerID, id: chosen.modelID } : undefined;
}

const BURST_HOST_PROVIDER_IDS: Record<BurstProvider, ReadonlyArray<string>> = {
  openrouter: ["openrouter"],
  "opencode-go": ["opencode-go", "opencode"],
};

/**
 * Find the host provider that backs a Burst preset. The catalog id is preferred
 * and the preset name itself is the last resort so a pinned `burst.model` can
 * still be addressed when the provider is present but no model is advertised.
 */
async function resolveBurstHostProvider(
  ctx: BurstContext,
  provider: BurstProvider,
): Promise<{ providerID: string; models: ReadonlyArray<ModelInfo> }> {
  const { data } = await ctx.model.list();
  for (const id of BURST_HOST_PROVIDER_IDS[provider]) {
    const models = data.filter((model) => model.providerID === id);
    if (models.length > 0) return { providerID: id, models };
  }
  return { providerID: BURST_HOST_PROVIDER_IDS[provider][0], models: [] };
}

/**
 * Resolve the model pinned on both Burst agents. No provider means no pin:
 * child sessions inherit the main session's model. A configured provider
 * resolves the cheapest paid tool-capable chat model unless `burst.model`
 * names one.
 */
export async function resolveBurstAgentModel(
  ctx: BurstContext,
  config: BurstConfig,
): Promise<BurstModel | undefined> {
  if (!config.provider) return undefined;
  const host = await resolveBurstHostProvider(ctx, config.provider);
  if (config.model) return { providerID: host.providerID, id: config.model };
  const selected = cheapestBurstModel(host.models);
  if (!selected) {
    throw new Error(
      `Found no enabled, tool-capable chat model for provider '${config.provider}' (host ids: ${BURST_HOST_PROVIDER_IDS[
        config.provider
      ].join(", ")}). Configure that provider or set burst.model explicitly.`,
    );
  }
  return selected;
}

function modelRef(model: BurstModel): Model.Ref {
  return Model.Ref.parse(`${model.providerID}/${model.id}`);
}

/* -------------------------------------------------------------------------- */
/* Worker file ownership                                                       */
/* -------------------------------------------------------------------------- */

const FILE_HEADING =
  /^\s*(?:\*\*)?(?:Files|Assigned files|Owned files)(?:\*\*)?(?:\s*:\s*|$)/i;
const SECTION_HEADING =
  /^\s*(?:\*\*)?(?:Example|Leave alone|Check|Verification|Notes?|Constraints?|Acceptance|Report)(?:\*\*)?\s*:/i;

/**
 * Paths listed under the assignment's `Files:` heading, one per line or comma
 * separated. Blank lines before the first path are tolerated; the list ends at
 * the next blank line or upcoming section heading, so the rest of the prompt
 * never becomes an owned path.
 */
export function parseAssignedFiles(prompt: string): string[] {
  const lines = prompt.split(/\r?\n/);
  const start = lines.findIndex((line) => FILE_HEADING.test(line));
  if (start === -1) return [];
  const files: string[] = [];
  const add = (value: string) => {
    for (const part of value.split(/[,;]/)) {
      const path = part
        .trim()
        .replace(/^[-*+]\s*/, "")
        .replace(/^\d+[.)]\s*/, "")
        .replace(/^`|`$/g, "")
        .trim();
      if (path) files.push(path);
    }
  };
  add(lines[start].replace(FILE_HEADING, ""));
  for (const line of lines.slice(start + 1)) {
    if (SECTION_HEADING.test(line)) break;
    if (FILE_HEADING.test(line)) continue;
    // Blank lines are tolerated before the first path but end the list after
    // it, so prose below the list never becomes an owned path.
    if (!line.trim()) {
      if (files.length > 0) break;
      continue;
    }
    add(line);
  }
  return [...new Set(files)];
}

/** Reduce both assignment and permission resources to a comparable path. */
export function normalizeBurstPath(value: string): string {
  let path = value.trim().replace(/^`|`$/g, "").replaceAll("\\", "/");
  // Strip a location or other URI prefix, but keep a Windows drive.
  path = path.replace(/^(?:local|workspace):/i, "");
  const scheme = path.match(/^[A-Za-z][A-Za-z0-9+.-]+:(\/.*)$/);
  if (scheme) path = scheme[1];
  path = path.replace(/^\.\//, "").replace(/\/{2,}/g, "/");
  return path.replace(/\/$/, "");
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

/**
 * Compare a permission resource with one of the worker's assigned paths. Both
 * are normally relative to the same location, so relative paths must match
 * exactly; a suffix match is only used to bridge the relative/absolute pair.
 */
function pathMatches(resource: string, assigned: string): boolean {
  const left = normalizeBurstPath(resource);
  const right = normalizeBurstPath(assigned);
  if (!left || !right) return false;
  if (left === right) return true;
  if (isAbsolutePath(left) === isAbsolutePath(right)) return false;
  return left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

function timestampMillis(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  const millis = (value as { epochMilliseconds?: unknown } | undefined)?.epochMilliseconds;
  return typeof millis === "number" ? millis : undefined;
}

function isLiveBurstSession(time: { busy?: unknown; idle?: unknown } | undefined): boolean {
  // A session with no idle mark has not reported back yet: it is either queued
  // (just launched, no busy mark) or running. Either way it still owns its
  // work, so both caps and the file lock treat it as live.
  const idle = timestampMillis(time?.idle);
  if (idle === undefined) return true;
  const busy = timestampMillis(time?.busy);
  return busy !== undefined && idle < busy;
}

/**
 * Register the guards that make the subagent contract real instead of advisory:
 * a worker may edit only the files named in its own assignment, two live
 * workers cannot touch the same file, and `multiLimit` caps live explorers.
 * Explorers are already read-only through their permission rules; the guard
 * repeats the check so a loosened rule cannot silently turn them into writers.
 */
export async function registerBurstGuards(ctx: BurstContext, config: BurstConfig): Promise<void> {
  const assignments = new Map<string, ReadonlyArray<string>>();
  const isPrimarySession = createPrimarySessionResolver(ctx);

  /** Live children of a conversation that run one of the Burst agents. */
  const liveChildrenOf = async (parentID: string | undefined, agent: string) => {
    if (!parentID) return [];
    const children = await ctx.session.list({ parentID }).catch(() => undefined);
    return (children?.data ?? []).filter(
      (child) => child.agent === agent && isLiveBurstSession(child.time),
    );
  };

  // The assignment is the prompt the host gave the child, so read it back from
  // the child's transcript instead of trusting a tool hook payload. A parsed
  // list is cached because a worker's assignment never changes once it starts.
  const assignedFiles = async (sessionID: string): Promise<ReadonlyArray<string>> => {
    const cached = assignments.get(sessionID);
    if (cached) return cached;
    let files: string[] = [];
    try {
      const messages = await ctx.session.context({ sessionID });
      files = parseAssignedFiles(
        messages
          .map((message) => (message.type === "user" ? message.text : ""))
          .filter(Boolean)
          .join("\n\n"),
      );
    } catch {
      // An unreadable transcript fails closed below: no list, no edit.
      files = [];
    }
    if (files.length > 0) assignments.set(sessionID, files);
    return files;
  };

  /** The editing tools all carry a path, so all are held to the contract. */
  const isWriteAction = (action: string): boolean =>
    action === "edit" || action === "write" || action === "patch";

  // `multiLimit` has to be enforced at the tool call, not at permission time:
  // the main agent issues several `subagent` calls in one turn, and their
  // permission checks can all run before any child session exists. Calls for
  // one conversation are serialized through a small promise chain and a
  // reservation counter, so the second launch sees the first one's slot even
  // before the host has created its session. The reservation is released when
  // the launch call settles; from then on the live child session keeps the slot.
  const explorerReservations = new Map<string, { count: number; at: number }>();
  const explorerQueues = new Map<string, Promise<unknown>>();
  const RESERVATION_TTL_MS = 30_000;
  const serialized = async <T>(parentID: string, run: () => Promise<T>): Promise<T> => {
    const previous = explorerQueues.get(parentID) ?? Promise.resolve();
    const current = previous.then(run, run);
    const settled = current.catch(() => undefined);
    explorerQueues.set(parentID, settled);
    // Keep the chain alive only while a launch is queued, so the map does not
    // grow with every conversation the host opens.
    void settled.then(() => {
      if (explorerQueues.get(parentID) === settled) explorerQueues.delete(parentID);
    });
    return current;
  };
  const explorerCalls = new Set<string>();

  await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool !== "subagent" || config.multiLimit === undefined) return;
    const input = event.input as { agent?: unknown } | undefined;
    if (input?.agent !== BURST_EXPLORE_AGENT) return;
    const limit = config.multiLimit;
    await serialized(event.sessionID, async () => {
      const live = await liveChildrenOf(event.sessionID, BURST_EXPLORE_AGENT);
      const existing = explorerReservations.get(event.sessionID);
      // A launch whose `execute.after` never arrived must not hold a slot for
      // the rest of the conversation.
      const reserved = existing && Date.now() - existing.at < RESERVATION_TTL_MS ? existing.count : 0;
      if (live.length + reserved >= limit) {
        throw new Error(
          `Burst Mode keeps at most ${limit} explorer subagent${limit === 1 ? "" : "s"} in flight. ` +
            `Wait for ${live[0]?.id ?? "the running explorer"} to report before launching another.`,
        );
      }
      explorerReservations.set(event.sessionID, { count: reserved + 1, at: Date.now() });
      explorerCalls.add(event.id);
    });
  });

  await ctx.tool.hook("execute.after", (event) => {
    if (event.tool !== "subagent" || !explorerCalls.delete(event.id)) return;
    const existing = explorerReservations.get(event.sessionID);
    if (!existing || existing.count <= 1) explorerReservations.delete(event.sessionID);
    else explorerReservations.set(event.sessionID, { count: existing.count - 1, at: existing.at });
  });

  // A permission event normally names the calling agent; fall back to the
  // session record so a host that omits it cannot bypass the Burst rules.
  const agentOf = async (event: { agent?: string; sessionID: string }): Promise<string | undefined> => {
    if (event.agent) return event.agent;
    const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
    return session?.agent ?? undefined;
  };

  await ctx.permission.hook("evaluate", async (event) => {
    const agent = await agentOf(event);
    const burstAgent = agent === BURST_EXPLORE_AGENT || agent === BURST_WORKER_AGENT;

    // A Burst agent finishes the assignment it was given, and only the main
    // conversation may start one. Other subagent launches keep the host's
    // normal rules.
    if (event.action === "subagent") {
      const targetsBurst = event.resources.some(
        (resource) => resource === BURST_EXPLORE_AGENT || resource === BURST_WORKER_AGENT,
      );
      if (!targetsBurst) return;
      if (burstAgent) {
        event.effect = "deny";
        event.message = "Burst subagents cannot start other subagents; finish the assignment you were given.";
        return;
      }
      if (!(await isPrimarySession(event.sessionID))) {
        event.effect = "deny";
        event.message = "Burst subagents are available only in a main conversation, not from a child session.";
      }
      return;
    }

    if (!isWriteAction(event.action)) return;

    if (agent === BURST_EXPLORE_AGENT) {
      event.effect = "deny";
      event.message = "Burst explorers are read-only. Report the change instead of making it.";
      return;
    }
    if (agent !== BURST_WORKER_AGENT) return;

    const files = await assignedFiles(event.sessionID);
    if (files.length === 0) {
      event.effect = "deny";
      event.message =
        "Burst worker has no `Files:` list in its assignment. Report the needed change instead of editing, or ask the main agent to relaunch with the owned paths.";
      return;
    }
    const outside = event.resources.find((resource) => !files.some((file) => pathMatches(resource, file)));
    if (outside !== undefined) {
      event.effect = "deny";
      event.message = `Burst worker may edit only its assigned files. \`${outside}\` is not under the assignment's Files list (${files.join(", ")}).`;
      return;
    }

    // Refuse a path another live worker owns, so two writers never race.
    const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
    if (!session?.parentID) return;
    const others = await liveChildrenOf(session.parentID, BURST_WORKER_AGENT);
    for (const sibling of others) {
      if (sibling.id === event.sessionID) continue;
      const other = await assignedFiles(sibling.id);
      const conflict = event.resources.find((resource) => other.some((file) => pathMatches(resource, file)));
      if (conflict === undefined) continue;
      event.effect = "deny";
      event.message = `Burst worker ${sibling.id} is still working on \`${conflict}\`. Wait for its report before editing the same path.`;
      return;
    }
  });
}

/** Tool names that write files in the host; all are refused in the main session. */
const PRIMARY_WRITE_TOOLS = new Set(["edit", "write", "patch"]);
/** Broad-search tools that the explorer owns under the default strict policy. */
const PRIMARY_SEARCH_TOOLS = new Set(["grep", "glob", "semantic_search", "list"]);
/** The pre-2.x name for the host's subagent tool. */
const LEGACY_SUBAGENT_TOOL = "task";
/**
 * Safety subagents that must stay launchable in a Burst conversation because
 * they quarantine untrusted input. They do not edit repository files, so they
 * cannot bypass the worker contract.
 */
const SAFETY_SUBAGENTS = new Set(["document-reviewer", "image-scrubber"]);

export interface BurstEnforcementOptions {
  /**
   * Whether the session's task type qualifies for Burst Mode. The entry point
   * supplies the verdict for the classified conversation; without a predicate
   * every main session is enforced, matching the advisory note's default.
   */
  eligible?: (sessionID: string) => boolean;
  /** Reuse the caller's primary-session cache instead of querying again. */
  isPrimarySession?: (sessionID: string) => Promise<boolean>;
}

/**
 * Enforce the Burst contract in the main conversation instead of leaving it to
 * the model's goodwill. The main agent keeps planning, targeted `read`, shell
 * verification and review, but its own write tools are refused so edits go to
 * `burst-worker`, and under the default `strict` policy its broad searches are
 * refused so investigation goes to `burst-explore`. Child sessions and the two
 * Burst agents are exempt.
 */
export async function registerBurstEnforcement(
  ctx: BurstContext,
  config: BurstConfig,
  options: BurstEnforcementOptions = {},
): Promise<void> {
  if (config.enforce === "off") return;
  const isPrimarySession = options.isPrimarySession ?? createPrimarySessionResolver(ctx);

  const agentOf = async (event: { agent?: string; sessionID: string }): Promise<string | undefined> => {
    if (event.agent) return event.agent;
    const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
    return session?.agent ?? undefined;
  };

  await ctx.tool.hook("execute.before", async (event) => {
    const tool = String(event.tool);
    const write = PRIMARY_WRITE_TOOLS.has(tool);
    const search = PRIMARY_SEARCH_TOOLS.has(tool);
    const subagent = tool === "subagent";
    const legacySubagent = tool === LEGACY_SUBAGENT_TOOL;
    if (!write && !subagent && !legacySubagent && !(config.enforce === "strict" && search)) return;
    if (options.eligible && !options.eligible(event.sessionID)) return;

    const agent = await agentOf(event);
    if (agent === BURST_EXPLORE_AGENT || agent === BURST_WORKER_AGENT) return;
    if (!(await isPrimarySession(event.sessionID))) return;

    if (subagent) {
      // Delegating to a general-purpose agent would bypass the configured Burst
      // model and its file-ownership guards, so the main session may only open
      // the two Burst children and the safety agents that quarantine untrusted
      // input.
      const target = (event.input as { agent?: unknown } | undefined)?.agent;
      if (target === BURST_EXPLORE_AGENT || target === BURST_WORKER_AGENT) return;
      if (typeof target === "string" && SAFETY_SUBAGENTS.has(target)) return;
      throw new Error(
        `[Burst Mode] \`subagent\` in a Burst conversation may only launch \`${BURST_EXPLORE_AGENT}\`, \`${BURST_WORKER_AGENT}\` or a safety agent; ` +
          `\`${typeof target === "string" ? target : "that agent"}\` would bypass the configured Burst agents. Pick the explorer for read-only investigation or the worker for edits.`,
      );
    }
    if (legacySubagent) {
      throw new Error(
        `[Burst Mode] \`${LEGACY_SUBAGENT_TOOL}\` bypasses the configured Burst agents. Use \`subagent\` with \`${BURST_EXPLORE_AGENT}\` or \`${BURST_WORKER_AGENT}\` instead.`,
      );
    }
    if (write) {
      throw new Error(
        `[Burst Mode] \`${tool}\` is reserved for \`${BURST_WORKER_AGENT}\` in this main session. ` +
          "Fix the types, signatures and naming first, then launch the worker with the precise change and every owned path under a `Files:` line; review its report and diff yourself.",
      );
    }
    throw new Error(
      `[Burst Mode] \`${tool}\` is reserved for \`${BURST_EXPLORE_AGENT}\` in this main session. ` +
        "Launch one explorer per independent question; it returns compact `path:line` findings. Use `read` for a specific file the next step already names.",
    );
  });
}

/**
 * Append rules that are not already present. A transform can run more than
 * once (for example after the host reloads agents), and duplicate rules would
 * otherwise accumulate on every pass.
 */
function appendRules(
  agent: { permissions: Array<{ action: string; resource: string; effect: string }> },
  rules: ReadonlyArray<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>,
): void {
  for (const rule of rules) {
    const exists = agent.permissions.some(
      (current) =>
        current.action === rule.action && current.resource === rule.resource && current.effect === rule.effect,
    );
    if (!exists) agent.permissions.push(rule);
  }
}

/**
 * Register the two Burst subagents. They are ordinary agents, not tools: the
 * main agent launches them through the host's `subagent` tool, which starts a
 * child session and returns immediately, so several can run concurrently.
 */
export async function registerBurstAgents(
  ctx: BurstContext,
  config: BurstConfig,
): Promise<BurstModel | undefined> {
  let model: BurstModel | undefined;
  try {
    model = await resolveBurstAgentModel(ctx, config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Burst Mode]: ${message} The subagents will inherit the main session's model.`);
  }
  const ref = model ? modelRef(model) : undefined;

  await ctx.agent.transform((editor) => {
    editor.update(BURST_EXPLORE_AGENT, (agent) => {
      agent.name = Agent.Name.make("Burst Explorer");
      agent.description = BURST_EXPLORE_DESCRIPTION;
      agent.mode = "subagent";
      agent.hidden = false;
      // `instructions` is appended to the host's default prompt instead of
      // replacing it, so the child keeps the runner's own guidance and also
      // gets its role rules. Reserve `system` for agents that must fully own
      // the prompt, which these do not.
      agent.instructions = BURST_EXPLORE_INSTRUCTIONS;
      if (ref) agent.model = ref;
      else delete agent.model;
      // Mirror the host's built-in `explore` policy: its permissive base list is
      // overridden by a catch-all deny, then the read-only tools are allowed
      // back. The permission guard repeats the write check so a later rule
      // change cannot silently turn an explorer into a writer.
      appendRules(agent, [
        { action: "*", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "allow" },
        { action: "grep", resource: "*", effect: "allow" },
        { action: "glob", resource: "*", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "allow" },
        { action: "websearch", resource: "*", effect: "allow" },
        { action: "semantic_search", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "ask" },
        { action: "read", resource: "*.env.*", effect: "ask" },
        { action: "read", resource: "*.env.example", effect: "allow" },
        { action: "external_directory", resource: "*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
      ]);
    });

    editor.update(BURST_WORKER_AGENT, (agent) => {
      agent.name = Agent.Name.make("Burst Worker");
      agent.description = BURST_WORKER_DESCRIPTION;
      agent.mode = "subagent";
      agent.hidden = false;
      agent.instructions = BURST_WORKER_INSTRUCTIONS;
      if (ref) agent.model = ref;
      else delete agent.model;
      // Like the built-in `general` agent: a worker finishes its assignment
      // instead of fanning out or asking the user. Its edit permissions stay
      // whatever the configuration allows; the guard narrows them to the
      // assignment's Files list.
      appendRules(agent, [
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
      ]);
    });
  });

  await registerBurstGuards(ctx, config);
  return model;
}

/**
 * Cache whether a session is a main conversation (no parent) or a subagent
 * child. Burst Mode only belongs in a main conversation: a child must finish
 * the assignment it was given, not fan out again.
 */
export function createPrimarySessionResolver(ctx: BurstContext): (sessionID: string) => Promise<boolean> {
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
 * The per-request note that advertises the agents. It tells the main agent to
 * launch independent assignments together and to wait for the report that
 * matters (the host posts `<background-result kind="subagent">` and wakes the
 * parent), while keeping the file-ownership rules the previous `burst` tool
 * enforced.
 */
export function buildBurstNote(config: BurstConfig, taskType?: string): string {
  const kind = taskType?.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const label = kind === "work" ? "Work" : kind?.startsWith("multi-step") ? "Multi-step job" : taskType;
  const limit =
    config.multiLimit === undefined
      ? "Launch as many independent explorers as the task can use well; they run concurrently."
      : `Keep at most ${config.multiLimit} explorer subagent${config.multiLimit === 1 ? "" : "s"} in flight; another explorer launch is refused until one reports.`;
  const enforcement =
    config.enforce === "strict"
      ? "Enforcement is on: this main session's own `edit`/`write`/`patch` and `grep`/`glob`/`semantic_search`/`list` calls are refused, and `subagent` may only launch the two Burst agents (or a safety agent such as `document-reviewer`); the legacy `task` tool is refused. Delegate edits to the worker and broad searches to the explorer; `read` and `shell` remain available for planning, verification and review."
      : config.enforce === "writes"
        ? "Enforcement is on: this main session's own `edit`/`write`/`patch` calls are refused, and `subagent` may only launch the two Burst agents (or a safety agent such as `document-reviewer`); the legacy `task` tool is refused. Delegate edits to the worker; broad searches remain available but the explorer is still the better choice."
        : "Enforcement is off: the rules above are advisory; make the delegation choice yourself.";
  return [
    "## Burst Mode",
    `${label ? `This ${label} task qualifies` : "This conversation qualifies"} for Burst Mode. Two subagents are registered for it: \`${BURST_EXPLORE_AGENT}\` (read-only exploration) and \`${BURST_WORKER_AGENT}\` (file edits). You remain the owner of the plan, the interface decisions and the final review.`,
    "Launch them with the native `subagent` tool, one assignment per call. Each call starts a child session and returns immediately, so issue every independent assignment in the same assistant turn and keep working on non-overlapping tasks.",
    "Each child posts its reply to you as a `<background-result kind=\"subagent\">` message and wakes you when it finishes. If you need that report to decide the next step, end your response after the launches instead of polling, sleeping or repeating the child's work yourself; the message arrives and you continue with every child's progress preserved.",
    "Reuse the `sessionID` a launch returned to send that child a follow-up instead of relaunching an identical assignment.",
    `- Exploration: use \`${BURST_EXPLORE_AGENT}\` once per independent question. It works read-only and returns findings that carry \`path:line\` references, so use its map instead of re-running the search.`,
    `- Implementation: fix the types, function signatures, naming conventions and example to follow before delegating. Use \`${BURST_WORKER_AGENT}\` and list every path it owns under a \`Files:\` line in the prompt; put the precise change in the prompt, the pattern to mirror under \`Example:\`, exclusions under \`Leave alone:\` and verification under \`Check:\`.`,
    "- A file may belong to only one live worker. Never assign the same path to two `burst-worker` calls in flight; sequence workers that would share a path. The host blocks edits outside a worker's `Files:` list and edits to a path another live worker owns.",
    `- ${limit}`,
    `- ${enforcement}`,
    "Review every returned report yourself and inspect the changed files; do not blindly trust a subagent's summary.",
  ].join("\n");
}

/**
 * Register the per-request Burst note on its own. The entry point uses it when
 * Burst is configured but System One orchestration is disabled, so the agents
 * are available but the request is not classified.
 */
export async function registerBurstNote(ctx: BurstContext, config: BurstConfig): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);
  await ctx.session.hook("context", async (event) => {
    if (!(await isPrimarySession(event.sessionID))) return;
    event.system.push({ type: "text", text: buildBurstNote(config) });
  });
}
