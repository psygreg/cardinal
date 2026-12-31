import { readFile } from "node:fs/promises";
import { Agent, Model, Provider } from "@opencode/plugin";
import type { Plugin } from "@opencode/plugin";

// Burst Mode: expose native subagents to general, documentation, document
// review, code and code review conversations. The main agent plans and groups its reads and writes first,
// then launches the host's `subagent` tool, which returns as soon as a child
// session starts, so independent assignments run concurrently instead of behind
// one aggregate tool call. The main session keeps targeted reads and verification
// and edits directly only for specific corrections; broad searches and file
// changes are delegated. `burst_wait` lets the main agent sleep and poll the
// children it launched so it neither ends its turn early nor repeats their work.
// The feature is activated from the `burst` block of the plugin options. A
// configured provider pins the cheapest paid tool-capable chat model on the
// subagents; without one they inherit the main session's model. A local endpoint
// adds a third case: a `burst.baseURL` registers a synthetic OpenAI-compatible
// provider so the subagents run against a self-hosted model, whose context window
// Burst verifies before allowing it to drive them. Optionally, when the
// Obscura integration is enabled (top-level `obscura: true`), a third Burst
// subagent `burst-fetcher` is registered for web operations through Obscura;
// it has no shell and does not edit repository files.
export const BURST_EXPLORE_AGENT = "burst-explore";
export const BURST_WORKER_AGENT = "burst-worker";
export const BURST_FETCHER_AGENT = "burst-fetcher";
/** Plugin tool that sleeps and polls the Burst children of a main session. */
export const BURST_WAIT_TOOL = "burst_wait";

/** Whether `value` is one of the three Burst agents (explore, worker, fetcher). */
function isBurstAgent(agent: string | undefined): boolean {
  return agent === BURST_EXPLORE_AGENT || agent === BURST_WORKER_AGENT || agent === BURST_FETCHER_AGENT;
}
/** A complete child session id: `ses_` plus 12 hex chars and 14 letters/digits. */
export const BURST_SESSION_ID_PATTERN = "^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$";

/**
 * Every JSON-schema string node under `properties.sessionID` must carry this
 * description: a truncated prefix is the exact cause of the host's
 * "Subagent session not found" refusal.
 */
const SESSION_ID_JSON_DESCRIPTION =
  "A complete child session ID returned by `subagent` or `burst_wait`: 30 characters shaped like `ses_0123456789abABCDEFGHIJKLMN` (4 + 12 hex + 14 letters/digits). Copy it verbatim from the tool result; never pass `ses` or any shortened prefix. Omit `sessionID` to launch a new subagent.";

/** Whether `value` is a full 30-character session id as the host schema expects. */
const BURST_SESSION_ID_REGEX = new RegExp(`^${BURST_SESSION_ID_PATTERN}$`);

/** Whether `value` is a complete 30-character session id (never a prefix). */
export function isFullBurstSessionID(value: string): boolean {
  return typeof value === "string" && BURST_SESSION_ID_REGEX.test(value.trim());
}

/**
 * Rewrite every string schema node under `properties.sessionID` of the host's
 * `subagent` input so it demands a complete session id instead of the `^ses`
 * prefix. Only that subtree is mutated; returns true when at least one node was
 * patched, and false on malformed input.
 */
export function patchSubagentSessionIDSchema(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const properties = (input as Record<string, unknown>).properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return false;
  const sessionID = (properties as Record<string, unknown>).sessionID;
  if (!sessionID || typeof sessionID !== "object") return false;
  let patched = false;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (record.type === "string") {
      record.pattern = BURST_SESSION_ID_PATTERN;
      record.description = SESSION_ID_JSON_DESCRIPTION;
      patched = true;
    }
    for (const key of ["anyOf", "items", "properties", "$defs", "definitions", "oneOf", "allOf"] as const) {
      const value = record[key];
      if (value === undefined) continue;
      if (Array.isArray(value) || (value && typeof value === "object")) walk(value);
    }
  };
  walk(sessionID);
  return patched;
}

/**
 * Resolve a truncated id against a candidate list: an exact hit wins, otherwise
 * a unique prefix resolves and every prefix hit is returned so the caller can
 * reject ambiguity.
 */
export interface BurstSessionIDResolution {
  requested: string;
  resolved?: string;
  matches: string[];
}

export function resolveBurstSessionID(requested: string, candidates: ReadonlyArray<string>): BurstSessionIDResolution {
  const trimmed = requested.trim();
  if (trimmed.length === 0) return { requested: "", matches: [] };
  const exact = candidates.find((id) => id === trimmed);
  if (exact !== undefined) return { requested: trimmed, resolved: trimmed, matches: [trimmed] };
  const matches = candidates.filter((id) => id.startsWith(trimmed));
  return trimmed.length === 0
    ? { requested: trimmed, matches }
    : { requested: trimmed, ...(matches.length === 1 ? { resolved: matches[0] } : {}), matches };
}

/** Expand prefixes to every exact or prefix match, keeping unknown ids visible. */
export function expandBurstSessionIDs(
  requested: ReadonlyArray<string>,
  candidates: ReadonlyArray<string>,
): string[] {
  const expanded: string[] = [];
  const seen = new Set<string>();
  for (const value of requested) {
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    const matches = candidates.filter((id) => id === trimmed || id.startsWith(trimmed));
    for (const id of matches.length > 0 ? matches : [trimmed]) {
      if (seen.has(id)) continue;
      seen.add(id);
      expanded.push(id);
    }
  }
  return expanded;
}

/**
 * Ceiling for holding the main execution open while a Burst child reports.
 */
const BURST_CHILD_WAIT_TIMEOUT_MS = 10 * 60_000;
/** How long one `burst_wait` call sleeps between status polls. */
const BURST_WAIT_POLL_MS = 4_000;
/** Default and maximum wall time for one `burst_wait` call. */
const BURST_WAIT_DEFAULT_SECONDS = 20;
const BURST_WAIT_MAX_SECONDS = 60;
/** How often a running child's transcript is re-read while polling. */
const BURST_TRANSCRIPT_REFRESH_MS = 30_000;
/** A live child with no session activity for this long is flagged as stalled. */
const BURST_STALL_AFTER_MS = 90_000;
/** Ignore old children when the caller does not name session ids. */
const BURST_RECENT_CHILD_MS = 10 * 60_000;
export const BURST_PROVIDERS = ["opencode-go", "openrouter"] as const;
export const BURST_LOCAL_PROVIDER = "local" as const;
export type BurstProvider = (typeof BURST_PROVIDERS)[number] | typeof BURST_LOCAL_PROVIDER;
/**
 * Synthetic host provider id used for a configured local OpenAI-compatible
 * endpoint. Never collides with the remote presets or the host's own providers.
 */
export const BURST_LOCAL_PROVIDER_ID = "cardinal-burst-local";
/** Minimum context window required before a local model may drive Burst subagents. */
export const BURST_LOCAL_MIN_CONTEXT_WINDOW = 128_000;

export interface BurstLocalConfig {
  baseURL: string;
  apiKey?: string;
  contextWindow?: number;
}

export type BurstContext = Plugin.Context;

type ModelInfo = Awaited<ReturnType<BurstContext["model"]["list"]>>["data"][number];

/** How strongly Burst Mode keeps work on its subagents in a main session. */
export type BurstEnforcement = "strict" | "writes" | "off";

/** Resolved `burst` plugin options. `model` stays empty for "cheapest paid". */
export interface BurstConfig {
  enabled: true;
  provider?: BurstProvider;
  model?: string;
  /** The local endpoint, when the provider is `"local"`. */
  local?: BurstLocalConfig;
  multiLimit?: number;
  enforce: BurstEnforcement;
  /** Enables the optional `burst-fetcher` subagent when Obscura is active. */
  fetcher?: boolean;
}

export interface BurstModel {
  providerID: string;
  id: string;
}

export const BURST_EXPLORE_DESCRIPTION =
  "Read-only explorer for Burst Mode. Launch it for broad searches, multi-file investigation and every \"where is this handled\" question: it keeps the main context small and returns compact `path:line` findings. It has no shell: use `grep`, `glob`, `semantic_search`, `read`, `webfetch` and `websearch` instead. The main session reads only a single file the next step already names. Launch one per independent question; several can run concurrently. Split a multi-part question into narrower independent questions and launch one explorer per question instead of one broad assignment.";

export const BURST_WORKER_DESCRIPTION =
  "Implementation worker for Burst Mode. Launch it for any file change, including a single-file assignment, after fixing the types and signatures yourself. It has no shell: it edits with `edit`/`write` using the host's `path` field, the plugin pre-checks and repairs its edit arguments, and it reports the check for the main session to run. List every owned path under `Files:` in the prompt and never share a path between live workers. Split a multi-part or multi-file change into narrower independent assignments and launch one worker per assignment instead of handing one worker a complex task.";

export const BURST_FETCHER_DESCRIPTION =
  "Burst Mode web-operations subagent available only when Obscura is enabled. Launch it with one narrow, self-contained assignment that states an explicit scope and stop condition: the target URLs, selectors or questions plus the exact answer or artifact needed; it stops as soon as the assignment is answered or further content is no longer relevant, treating unrelated pages, code and links as out of scope. Launch it for web research, fetching/scraping, live browser automation, screenshots/PDF, network/console diagnostics and CDP work through Obscura. Use Obscura MCP tools (`obscura_*`, discovered with `cardinal_tool_search` if deferred), CLI tools `obscura_fetch`, `obscura_scrape`, `obscura_identity`, `obscura_cdp`, `obscura_cdp_command`; it has no shell and does not edit repository files. Multiple fetchers can run concurrently within the shared Burst budget. Split multi-part web research into narrower independent assignments and launch one fetcher per assignment.";

export const BURST_EXPLORE_INSTRUCTIONS = `You are a read-only Burst Mode explorer.

- Work from the repository and answer exactly the question in the assignment. Follow the strongest useful lead until the question has an evidence-backed answer.
- Do not edit, create, delete, move, stage or commit files, and do not run shell commands: \`shell\` is denied in this session. Inspect the repository only with \`read\`, \`grep\`, \`glob\`, \`semantic_search\`, \`webfetch\` and \`websearch\`.
- Return a compact report for the main agent. In a Findings section, every claim carries a \`path:line\` (or \`path:start-end\`) reference with a one-line explanation. Name the tool calls that produced the evidence when that helps the main agent verify it.
- Report dead ends briefly so the main agent does not repeat them. Do not start other subagents.
- For a broad question, cover every relevant directory and naming convention before answering; do not stop at the first matching file. Return compact \`path:line\` findings instead of dumping file contents.
- Read efficiently. Locate with \`grep\`/\`glob\` first, then read each file that matters once, in a single \`read\` call with a large \`limit\` (up to 2000 lines is fine). Never walk one file in tiny slices and never re-read a range you already read: one pass per file answers one question.
- Stop when the answer is established. A compact \`path:line\` report is the finish line, so do not keep searching after it. If the same search returns nothing twice, treat it as a dead end: change the query or the tool once, then report what you ruled out instead of repeating the call.
- Never finish silently. If a tool call, read or search fails, add an ## Errors section with the exact tool call or path and the full error text, and state what you could not determine. If you cannot answer, report what you tried and the exact blocker instead of stopping with no report.`;

export const BURST_WORKER_INSTRUCTIONS = `You are one Burst Mode implementation worker, running on a small, cheap model. Work in short steps and keep every change exact.

- The assignment lists the paths you own under a \`Files:\` heading. Read each assigned file before editing. Edit only those paths; if the work needs another file, stop and report that instead of touching it. \`shell\` is denied in this session: never write through \`cat\`, a heredoc, \`python3\`, \`sed -i\`, \`tee\` or any other command. Use \`edit\` for every change to an existing file and \`write\` only to create a new file or fill an empty file; never overwrite an existing file with \`write\`.
- Read a file once, whole when it fits, in a single \`read\` call with a large \`limit\` (up to 2000 lines is fine); do not walk it in small slices or re-read a region you already saw.
- The assignment must list at least one path under \`Files:\`. If it lists none, stop and tell the main agent to add the owned path.
- The main agent fixed the types, function signatures, naming conventions and example to follow. The assignment must state that contract; if it is missing for a non-trivial change, stop and report the missing contract instead of inventing one. Follow the contract exactly and do not redesign the public surface on your own.
- Build every \`oldString\` from 2-4 adjacent existing lines copied character for character from a fresh \`read\` (the target line plus at least one unchanged line above or below when the file has one), never from memory. Include indentation, blank lines and line breaks exactly. Use a single line only when the file has no neighboring line to anchor it. This larger range keeps the match unique and lets the edit preflight repair minor whitespace differences.
- To add one or more new lines, \`oldString\` contains only existing anchor lines around the insertion point, never the lines you are about to add. Put those same anchors in \`newString\` with the new lines inserted between them, or before the first / after the last anchor, using the target indentation and real newlines. For a new blank line or a change at the start or end of the file, include two adjacent anchor lines so the newline placement is unambiguous. Never put literal backslash-n in \`newString\` when you mean a line break.
- Both strings are plain JSON strings and they must differ. \`oldString\` is the text as it exists now; \`newString\` is the replacement. If they are the same, the change is already applied: skip the edit and move on.
- The accepted call shape is exactly \`edit\` with the host's \`path\`, \`oldString\` and \`newString\`, never \`filePath\`; add \`replaceAll: true\` only when every occurrence must change. Never type a diff marker (\`+\` or \`-\`) or a code fence around either string. To create a new file, call \`write\` with \`path\` and \`content\`, never \`oldString\`/\`newString\`; for an existing file use \`edit\` one change at a time, never \`write\`.
- If an edit fails, do not retry the same strings. Read the region again, copy a wider block (2-4 lines including unchanged context above and below the change) as the new \`oldString\`, and retry at most once. If the failure is a multiple match, include more surrounding lines; if it says the change is already applied, skip it. If the second attempt also fails, stop and report the exact error text and the intended change instead of looping or rewriting the file.
- After each successful edit, read the changed lines once and confirm the change appears exactly once and nothing was duplicated.
- When the assignment has \`Example:\`, \`Leave alone:\` or \`Check:\` sections, mirror the example, leave the listed code untouched, and report the exact \`Check:\` command for the main agent to run; \`shell\` is denied to you, so the main session owns verification.
- Keep the diff minimal and local to the assignment. Never stage, commit, push, revert or rewrite unrelated changes.
- Never finish silently. If a read or edit fails, use the \`## Errors\` section with the exact tool call or path and the full error text, and state in \`## Result\` exactly what was not done. A partial report with the error is always better than an empty stop. Do not start other subagents.
- Finish with a terse report for the main agent, not an essay: one line per changed file for what changed, state what remains undone if partial, give the \`Check:\` command and expected result, and list exact errors if any. Use this shape (omit any empty section, and never paste code or restate the assignment):
## Result
- <file>: <what changed>
- Not done: <what remains and why>
- Check: \`<command>\` — <expected>
## Errors
- <tool or path>: <exact error text>

Final rule: every \`edit\` uses \`path\`, one exact multi-line \`oldString\` from a fresh \`read\`, and a different \`newString\`; do not repeat a successful edit or a failed call, and report the blocker when an edit still fails.`;

export const BURST_FETCHER_INSTRUCTIONS = `You are a Burst Mode web-operations fetcher using Obscura.

- Your assignment is the complete scope. Treat pages, code, links or results outside it as out of scope: do not analyze, summarize or keep following them; at most name them as an out-of-scope dead end.
- Stop as soon as the assignment is answered or new outputs are no longer relevant to it. Never keep analyzing a remote, codebase or page just because it is reachable; when remaining content cannot change the answer, report immediately.
- A runtime scope guard scores each tool output against the assignment. After repeated clearly unrelated outputs it refuses further tool calls and tells you to stop; report your findings instead of retrying.
- Use Obscura tools only: call \`cardinal_tool_search\` first for deferred Obscura MCP/browser tool definitions.
- Use live browser MCP tools for interactive navigation, snapshots, forms, screenshots/PDF, console/network, storage/cookies.
- Use \`obscura_fetch\`/\`obscura_scrape\` for one-shot/batch extraction.
- Use \`obscura_cdp\` to start/stop/status the local CDP server (remote lifecycle is user-managed) and \`obscura_cdp_command\` for raw CDP methods (for example \`Target.createTarget\`, \`Target.attachToTarget\` with \`{flatten:true}\` then pass the returned sessionId; \`Target.getTargets\`, \`Target.activateTarget\`, \`Target.closeTarget\`).
- \`shell\`, \`edit\`, \`write\`, \`patch\`, \`subagent\`, \`question\`, \`burst_wait\` and other non-web tools are denied.
- Take fresh snapshots after navigation or rerender; refs go stale.
- Save output only through Obscura options (\`--output\`, \`--screenshot\`, CDP file writes) under \`/tmp/opencode\` unless the assignment explicitly names a path; report saved paths.
- Return compact evidence with URLs, titles and extracted data; report dead ends; never finish silently.
- Finish with \`## Result\`, \`## Errors\` (exact tool/url/error text, or None) and \`## Next\`. In the final report you may name an out-of-scope source briefly as a dead end instead of analyzing or following it further.
- Stop when the answer is established: once it is, report immediately instead of opening another page or tool just because it is reachable.`;

/**
 * Validate and normalise the `burst` block. Returns null when Burst Mode is
 * absent or explicitly disabled, so nothing is registered in that case. A
 * provider enables the feature automatically; `enabled: true` without a
 * provider means the subagents inherit the main session's model. A local
 * endpoint (`provider: "local"` or a `baseURL`) pins the subagents to a
 * synthetic OpenAI-compatible provider instead, and an invalid local setup
 * disables Burst entirely rather than silently falling back to the main model.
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
  // A baseURL names a local endpoint: it implies the local provider unless a
  // remote preset is set, and the two together are ambiguous. Remote presets
  // are host names, so an endpoint cannot address them.
  const hasBaseURL = options.baseURL !== undefined;
  const baseURL = hasBaseURL ? parseLocalBaseURL(options.baseURL, warn) : undefined;
  if (hasBaseURL && baseURL === undefined) return null;
  let provider: BurstProvider | undefined;
  if (options.provider !== undefined) {
    if (
      typeof options.provider === "string" &&
      ((BURST_PROVIDERS as readonly string[]).includes(options.provider) ||
        options.provider === BURST_LOCAL_PROVIDER)
    ) {
      provider = options.provider as BurstProvider;
    } else {
      warn(
        `Unsupported burst.provider '${String(options.provider)}'; use one of ${BURST_PROVIDERS.join(
          ", ",
        )} or ${BURST_LOCAL_PROVIDER}.`,
      );
      return null;
    }
  }
  if (hasBaseURL) {
    if (provider && provider !== BURST_LOCAL_PROVIDER) {
      warn(
        `burst.baseURL cannot be combined with burst.provider '${provider}'; remove either the endpoint or the provider.`,
      );
      return null;
    }
    provider = BURST_LOCAL_PROVIDER;
  }
  if (provider === BURST_LOCAL_PROVIDER && !baseURL) {
    warn(`burst.baseURL is required for the ${BURST_LOCAL_PROVIDER} provider; Burst Mode is off.`);
    return null;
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
  if (provider === BURST_LOCAL_PROVIDER && model === undefined) {
    // The local endpoint serves exactly one model, so "cheapest" cannot mean
    // anything: a missing id leaves the subagents without a target.
    warn("burst.model is required for a local endpoint; Burst Mode is off.");
    return null;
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
  // The local apiKey and contextWindow belong to the synthetic provider; the
  // remote presets and inherited mode have no local endpoint to attach them.
  let local: BurstLocalConfig | undefined;
  if (provider === BURST_LOCAL_PROVIDER && baseURL) {
    local = { baseURL };
    if (options.apiKey !== undefined) {
      if (typeof options.apiKey === "string" && options.apiKey.length > 0) local.apiKey = options.apiKey;
      else if (typeof options.apiKey === "string") {
        warn("burst.apiKey must be a non-empty string; ignoring it.");
      } else {
        warn("burst.apiKey must be a non-empty string; ignoring it.");
      }
    }
    if (options.contextWindow !== undefined) {
      if (typeof options.contextWindow === "number" && Number.isFinite(options.contextWindow) && options.contextWindow > 0) {
        local.contextWindow = Math.round(options.contextWindow);
      } else {
        warn("burst.contextWindow must be a positive number of tokens; ignoring it.");
      }
    }
  } else {
    if (options.apiKey !== undefined) warn("burst.apiKey is only meaningful with a local burst endpoint; ignoring it.");
    if (options.contextWindow !== undefined) {
      warn("burst.contextWindow is only meaningful with a local burst endpoint; ignoring it.");
    }
  }
  if (model && !provider) {
    // A model id means nothing without the provider that serves it: child
    // sessions inherit the main conversation's model in that case. A local
    // baseURL resolved the provider above, so its model is kept.
    warn("burst.model needs burst.provider to name its provider; ignoring it and using the main session's model.");
    model = undefined;
  }
  return {
    enabled: true,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(local ? { local } : {}),
    ...(multiLimit ? { multiLimit } : {}),
    enforce,
  };
}

/** Normalise a local endpoint: trim, drop trailing slashes, reject non-strings. */
function parseLocalBaseURL(value: unknown, warn: (message: string) => void): string | undefined {
  if (typeof value !== "string") {
    warn("burst.baseURL must be a non-empty string; ignoring it.");
    return undefined;
  }
  const trimmed = value.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) {
    warn("burst.baseURL must be a non-empty string; ignoring it.");
    return undefined;
  }
  return trimmed;
}

/**
 * Burst Mode targets the conversation types that actually fan out: General,
 * Documentation, Document Review, Code and Code Review. Media is intentionally
 * excluded because voicing, audio, video and compositing work needs shell and
 * media tools that Burst subagents do not have. Mirrors the task-type gate used
 * elsewhere, but stays local because `burst.ts` is a leaf module that must not
 * import `decision.ts`.
 */
export function burstTaskEligible(taskType?: string): boolean {
  if (!taskType) return true;
  const kind = taskType.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return (
    kind === "general" ||
    kind === "documentation" ||
    kind === "document-review" ||
    kind === "code" ||
    kind === "code-review"
  );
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

const BURST_HOST_PROVIDER_IDS: Partial<
  Record<Exclude<BurstProvider, typeof BURST_LOCAL_PROVIDER>, ReadonlyArray<string>>
> = {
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
  provider: Exclude<BurstProvider, typeof BURST_LOCAL_PROVIDER>,
): Promise<{ providerID: string; models: ReadonlyArray<ModelInfo> }> {
  const { data } = await ctx.model.list();
  const hostIds = (BURST_HOST_PROVIDER_IDS[provider] ?? []) as ReadonlyArray<string>;
  for (const id of hostIds) {
    const models = data.filter((model) => model.providerID === id);
    if (models.length > 0) return { providerID: id, models };
  }
  return { providerID: hostIds[0] ?? provider, models: [] };
}

/**
 * Resolve the model pinned on the Burst agents. No provider means no pin:
 * child sessions inherit the main session's model. A configured provider
 * resolves the cheapest paid tool-capable chat model unless `burst.model`
 * names one.
 */
export async function resolveBurstAgentModel(
  ctx: BurstContext,
  config: BurstConfig,
): Promise<BurstModel | undefined> {
  // A local endpoint is a synthetic provider, not a remote preset: register
  // it (and verify its context window) before the agents pin its model. Any
  // failure there is fatal, so a local setup never falls back to the main model.
  if (config.local) {
    await registerBurstLocalProvider(ctx, config);
    return { providerID: BURST_LOCAL_PROVIDER_ID, id: config.model! };
  }
  // Remote presets only; `local` is not a key of the preset lookup table, so
  // this cast keeps the record typed without pretending a remote is local.
  const provider = config.provider as Exclude<BurstProvider, typeof BURST_LOCAL_PROVIDER> | undefined;
  if (!provider) return undefined;
  const host = await resolveBurstHostProvider(ctx, provider);
  if (config.model) return { providerID: host.providerID, id: config.model };
  const selected = cheapestBurstModel(host.models);
  if (!selected) {
    throw new Error(
      `Found no enabled, tool-capable chat model for provider '${provider}' (host ids: ${(
        BURST_HOST_PROVIDER_IDS[provider] ?? []
      ).join(", ")}). Configure that provider or set burst.model explicitly.`,
    );
  }
  return selected;
}

function modelRef(model: BurstModel): Model.Ref {
  return Model.Ref.parse(`${model.providerID}/${model.id}`);
}

/** Context fields a `/models` entry may expose, in preference order. */
const LOCAL_CONTEXT_FIELDS = [
  "context_length",
  "max_model_len",
  "max_context_length",
  "context_window",
  "n_ctx",
] as const;

/**
 * Extract a positive context window from one model entry of a `/models`
 * response. Every listed field name is accepted (OpenAI-compatible gateways
 * disagree about which one they expose, and `meta.n_ctx` is what llama.cpp's
 * server reports), and an unparsable entry falls back to a bounded scan of the
 * serialized entry. Returns undefined when nothing positive and finite was
 * found, so callers can decide whether to probe a declared override.
 */
function contextWindowFromEntry(entry: unknown): number | undefined {
  const read = (value: unknown): number | undefined => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (/^\d+$/.test(trimmed)) return Math.floor(Number(trimmed));
    }
    return undefined;
  };
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  for (const field of LOCAL_CONTEXT_FIELDS) {
    const found = read(record[field]);
    if (found !== undefined) return found;
  }
  const meta = record.meta;
  if (meta && typeof meta === "object") {
    for (const field of ["n_ctx", "n_ctx_train"] as const) {
      const found = read((meta as Record<string, unknown>)[field]);
      if (found !== undefined) return found;
    }
  }
  const details = record.details;
  if (details && typeof details === "object") {
    const found = read((details as Record<string, unknown>).context_length);
    if (found !== undefined) return found;
  }
  const windowField = "(?:context_length|max_model_len|max_context_length|context_window|n_ctx)";
  const bare = new RegExp(`(?:^|[,{])${windowField}\\s*:\\s*"?(\\d+)"?`);
  const found = read(bare.exec(JSON.stringify(entry))?.[1]);
  if (found !== undefined) return found;
  return undefined;
}

/**
 * Read the context window of `model` from an OpenAI-compatible `/models`
 * payload, in one of the three shapes a host may return: the catalog under
 * `data`, a bare list, or `models`. The entry is picked by exact id first, then
 * by a unique `/`-suffix match; several candidates with no exact match mean the
 * catalog is ambiguous, so the answer is undefined rather than a guess.
 */
export function localModelContextWindow(data: unknown, model: string): number | undefined {
  const entries: unknown[] = [];
  if (Array.isArray(data)) entries.push(...data);
  else if (data && typeof data === "object") {
    for (const key of ["data", "models"] as const) {
      const value = (data as Record<string, unknown>)[key];
      if (Array.isArray(value)) entries.push(...value);
    }
  }
  if (entries.length === 0) return undefined;
  const entriesOf = (entry: unknown): Record<string, unknown> | undefined =>
    !!entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined;
  const matches = entries
    .map(entriesOf)
    .filter((entry): entry is Record<string, unknown> => !!entry && [entry.id, entry.model, entry.name].some((c) => c === model));
  const chosen = matches.length > 0
    ? matches
    : entries.map(entriesOf).filter(
        (entry): entry is Record<string, unknown> =>
          !!entry && typeof entry.id === "string" && entry.id.endsWith(`/${model}`),
      );
  if (chosen.length === 1) return contextWindowFromEntry(chosen[0]);
  if (chosen.length === 0) {
    if (entries.length === 1) return contextWindowFromEntry(entries[0]);
    return undefined;
  }
  return undefined;
}

/** The apiKey resolved from `{env:NAME}`, or undefined when unset/absent. */
function resolveLocalApiKey(apiKey: string | undefined): string | undefined {
  if (!apiKey) return undefined;
  const reference = /^\{env:(.+)\}$/.exec(apiKey);
  if (!reference) return apiKey;
  return process.env[reference[1]];
}

/**
 * Query `${baseURL}/models` for the context window of one model. A declared
 * override short-circuits the request; otherwise a missing context is reported
 * as an Error so the caller can fail Burst setup instead of guessing.
 */
export async function probeBurstLocalContextWindow(
  local: BurstLocalConfig,
  model: string,
): Promise<number | undefined> {
  if (local.contextWindow !== undefined) return local.contextWindow;
  const headers: Record<string, string> = { Accept: "application/json" };
  const key = resolveLocalApiKey(local.apiKey);
  if (key !== undefined) headers.Authorization = `Bearer ${key}`;
  const url = `${local.baseURL}/models`;
  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(2_000) });
  } catch (error) {
    throw new Error(`Failed to query ${url} for the context window of local model '${model}': ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status} ${response.statusText}: ${await response.text().catch(() => "")}`);
  }
  const context = localModelContextWindow(await response.json(), model);
  if (context === undefined) {
    throw new Error(`Could not find a context window for local model '${model}' in the ${url} response`);
  }
  return context;
}

/**
 * Register a local endpoint as a synthetic OpenAI-compatible provider and
 * return its verified context window. Every failure throws, so the caller
 * disables Burst rather than silently pinning the subagents to the main model.
 */
async function registerBurstLocalProvider(
  ctx: BurstContext,
  config: BurstConfig,
): Promise<number> {
  const local = config.local;
  const model = config.model;
  if (!local || !model) {
    throw new Error("Burst local provider needs a baseURL and a model");
  }
  const context = await probeBurstLocalContextWindow(local, model);
  if (context === undefined) {
    throw new Error(
      `Could not determine the context window of local model '${model}' at ${local.baseURL}/models. Set burst.contextWindow to override.`,
    );
  }
  if (context < BURST_LOCAL_MIN_CONTEXT_WINDOW) {
    throw new Error(
      `Local model '${model}' reports ${context} context tokens, below the ${BURST_LOCAL_MIN_CONTEXT_WINDOW}-token minimum for Burst Mode. Burst Mode is off.`,
    );
  }
  const providerID = Provider.ID.make(BURST_LOCAL_PROVIDER_ID);
  const modelID = Model.ID.make(model);
  const key = resolveLocalApiKey(local.apiKey);
  const info: Provider.Info = {
    ...Provider.Info.empty(providerID),
    name: "Cardinal Burst Local",
    activation: "enabled",
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: local.baseURL, ...(key ? { apiKey: key } : {}) },
  };
  const modelInfo: Model.Info = {
    ...Model.Info.default(providerID, modelID),
    name: model,
    limit: { context, output: Math.min(32_000, Math.max(4_096, Math.floor(context / 4))) },
  };
  await ctx.provider.transform((editor) => editor.add({ info, models: [modelInfo] }));
  return context;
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

/* -------------------------------------------------------------------------- */
/* Waiting and polling                                                        */
/* -------------------------------------------------------------------------- */

type BurstSessionInfo = Awaited<ReturnType<BurstContext["session"]["get"]>>;
type BurstTranscriptFailure = { tool: string; message: string };

/**
 * Read a child transcript and split the tail after its last user message into
 * prose (the agent's report) and the tool failures in that same tail. The
 * message/part filters mirror the idle hooks, so the wait tool and the idle
 * nudge agree on what counts as the assignment's output. Callers must fail
 * open: a read failure is reported by the caller, not thrown here.
 */
async function readBurstChildTranscript(
  ctx: BurstContext,
  sessionID: string,
): Promise<{ text: string; failures: BurstTranscriptFailure[] }> {
  const messages = await ctx.session.context({ sessionID });
  // Only the tail after the last user message is this assignment's output.
  let lastUserIndex = -1;
  messages.forEach((message, index) => {
    if (message.type === "user") lastUserIndex = index;
  });
  const text: string[] = [];
  const failures: BurstTranscriptFailure[] = [];
  for (const message of messages.slice(lastUserIndex + 1)) {
    if (message.type !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "text") {
        if (part.text.length > 0) text.push(part.text);
      } else if (part.type === "tool" && part.state.status === "error") {
        failures.push({ tool: part.name, message: part.state.error.message });
      }
    }
  }
  return { text: text.join("\n"), failures };
}

/** Keep worker ownership across child context compaction. */
const WORKER_ASSIGNED_FILES_LIMIT = 512;
const workerAssignedFilesBySession = new Map<string, Set<string>>();

function rememberWorkerAssignedFiles(sessionID: string, files: ReadonlyArray<string>): void {
  if (!sessionID || files.length === 0) return;
  const owned = workerAssignedFilesBySession.get(sessionID) ?? new Set<string>();
  for (const file of files) owned.add(file);
  workerAssignedFilesBySession.delete(sessionID);
  workerAssignedFilesBySession.set(sessionID, owned);
  if (workerAssignedFilesBySession.size > WORKER_ASSIGNED_FILES_LIMIT) {
    const oldest = workerAssignedFilesBySession.keys().next().value;
    if (typeof oldest === "string") workerAssignedFilesBySession.delete(oldest);
  }
}

function cachedWorkerAssignedFiles(sessionID: string): ReadonlyArray<string> {
  return [...(workerAssignedFilesBySession.get(sessionID) ?? [])];
}

async function assignedFilesFromParentTranscript(ctx: BurstContext, sessionID: string): Promise<string[]> {
  try {
    const session = await ctx.session.get({ sessionID });
    if (!session?.parentID) return [];
    const messages = await ctx.session.context({ sessionID: session.parentID });
    const assignments = new Set<string>();
    for (const message of messages) {
      if (message.type !== "assistant") continue;
      for (const part of message.content) {
        if (part.type !== "tool" || part.name !== "subagent") continue;
        const state = (part as { state?: { input?: { prompt?: unknown } } }).state;
        const prompt = state?.input?.prompt;
        if (typeof prompt !== "string") continue;
        if (!JSON.stringify(part).includes(sessionID)) continue;
        for (const file of parseAssignedFiles(prompt)) assignments.add(file);
      }
    }
    return [...assignments];
  } catch {
    return [];
  }
}

/** Paths a worker owns, read from its assignment and remembered across compaction. */
async function assignedFilesFromTranscript(
  ctx: BurstContext,
  sessionID: string,
): Promise<ReadonlyArray<string>> {
  let fromTranscript: string[] = [];
  try {
    const messages = await ctx.session.context({ sessionID });
    fromTranscript = parseAssignedFiles(
      messages
        .map((message) => (message.type === "user" ? message.text : ""))
        .filter(Boolean)
        .join("\n\n"),
    );
  } catch {
    // Fall back to files remembered from the launch or an earlier transcript read.
  }
  rememberWorkerAssignedFiles(sessionID, fromTranscript);
  if (cachedWorkerAssignedFiles(sessionID).length === 0) {
    rememberWorkerAssignedFiles(sessionID, await assignedFilesFromParentTranscript(ctx, sessionID));
  }
  return cachedWorkerAssignedFiles(sessionID);
}

/** The child's assignment text, from every user message in its transcript. */
async function fetcherAssignmentText(ctx: BurstContext, sessionID: string): Promise<string | undefined> {
  try {
    const messages = await ctx.session.context({ sessionID });
    const text = messages
      .map((message) => (message.type === "user" ? message.text : ""))
      .filter(Boolean)
      .join("\n\n")
      .trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

function burstChildSessionIDFromResult(result: unknown): string | undefined {
  const seen = new Set<unknown>();
  const visit = (value: unknown): string | undefined => {
    if (typeof value === "string") {
      return /\bses_[0-9a-f]{12}[0-9A-Za-z]{14}\b/.exec(value)?.[0];
    }
    if (!value || typeof value !== "object" || seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = visit(entry);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    const record = value as Record<string, unknown>;
    for (const key of ["sessionID", "sessionId"]) {
      const candidate = record[key];
      if (typeof candidate === "string" && isFullBurstSessionID(candidate)) return candidate.trim();
    }
    for (const key of ["metadata", "content", "result", "output", "data"]) {
      if (!(key in record)) continue;
      const found = visit(record[key]);
      if (found !== undefined) return found;
    }
    for (const entry of Object.values(record)) {
      const found = visit(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(result);
}

type BurstChildState = {
  id: string;
  agent: string;
  live: boolean;
  outcome?: string;
  lastActivity: number;
  report: string;
  failures: BurstTranscriptFailure[];
  readError?: string;
};

/** Live or recently active Burst children, optionally narrowed to given ids. */
async function listBurstChildren(
  ctx: BurstContext,
  parentID: string,
  sessionIDs: ReadonlyArray<string>,
): Promise<BurstSessionInfo[]> {
  if (sessionIDs.length > 0) {
    const children = await Promise.all(
      sessionIDs.map((sessionID) => ctx.session.get({ sessionID }).catch(() => undefined)),
    );
    return children.filter(
      (child): child is BurstSessionInfo =>
        child !== undefined &&
        child.parentID === parentID &&
        isBurstAgent(child.agent),
    );
  }
  const list = await ctx.session.list({ parentID }).catch(() => undefined);
  const now = Date.now();
  return (list?.data ?? []).filter((child) => {
    if (!isBurstAgent(child.agent)) return false;
    if (isLiveBurstSession(child.time)) return true;
    const last = lastActivityOf(child.time) ?? 0;
    return now - last <= BURST_RECENT_CHILD_MS;
  });
}

/** The most recent activity mark a session reports, in epoch millis. */
function lastActivityOf(time: BurstSessionInfo["time"]): number | undefined {
  const marks = [time.idle, time.busy, time.updated, time.created]
    .map(timestampMillis)
    .filter((value): value is number => value !== undefined);
  return marks.length > 0 ? Math.max(...marks) : undefined;
}

async function inspectBurstChild(
  ctx: BurstContext,
  child: BurstSessionInfo,
  now: number,
  readTranscript: boolean,
): Promise<BurstChildState> {
  const live = isLiveBurstSession(child.time);
  // Use the latest timestamp: a resumed child keeps its previous idle mark, so
  // reading idle first would flag it as stalled even though it is running.
  const lastActivity = lastActivityOf(child.time) ?? now;
  let report = "";
  let failures: BurstTranscriptFailure[] = [];
  let readError: string | undefined;
  if (readTranscript) {
    try {
      const transcript = await readBurstChildTranscript(ctx, child.id);
      report = transcript.text.trim();
      failures = transcript.failures;
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error);
    }
  }
  return {
    id: child.id,
    agent: child.agent ?? "unknown",
    live,
    outcome: (child as { outcome?: string }).outcome,
    lastActivity,
    report,
    failures,
    readError,
  };
}

function clipBurstText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function renderBurstWait(
  statuses: ReadonlyArray<BurstChildState>,
  seconds: number,
  timedOut: boolean,
  requested: ReadonlyArray<string>,
  hasFetcher = false,
): string {
  const childKind = hasFetcher
    ? `a \`${BURST_EXPLORE_AGENT}\`, \`${BURST_WORKER_AGENT}\` or \`${BURST_FETCHER_AGENT}\` child`
    : `a \`${BURST_EXPLORE_AGENT}\` or \`${BURST_WORKER_AGENT}\` child`;
  const launchKind = hasFetcher
    ? `\`${BURST_EXPLORE_AGENT}\`, \`${BURST_WORKER_AGENT}\` or \`${BURST_FETCHER_AGENT}\` assignment`
    : `\`${BURST_EXPLORE_AGENT}\` or \`${BURST_WORKER_AGENT}\` assignment`;
  if (statuses.length === 0) {
    const unknown =
      requested.length > 0
        ? ` None of the requested sessionIDs (${requested.map((id) => `\`${id}\``).join(", ")}) is a complete \`ses_...\` ID of ${childKind} of this conversation (30 characters copied verbatim from a \`subagent\` result, never \`ses\` or a prefix); a launch may have failed or targeted another subagent.`
        : "";
    return (
      `[Burst Mode] \`${BURST_WAIT_TOOL}\` found no live or recent Burst children.${unknown} ` +
      `Launch a ${launchKind} first, or finish the small direct operation you are on.`
    );
  }
  const now = Date.now();
  const lines = [
    `[Burst Mode] \`${BURST_WAIT_TOOL}\` polled ${statuses.length} child session${
      statuses.length === 1 ? "" : "s"
    } for ${seconds}s${timedOut ? " and reached its timeout" : ""}.`,
  ];
  const unknown = requested.filter((id) => !statuses.some((status) => status.id === id));
  if (unknown.length > 0) {
    lines.push(
      `- No complete \`ses_...\` ID among the requested (${unknown.map((id) => `\`${id}\``).join(", ")}) matches ${hasFetcher ? `a ${BURST_EXPLORE_AGENT}, ${BURST_WORKER_AGENT} or ${BURST_FETCHER_AGENT} child` : `a ${BURST_EXPLORE_AGENT} or ${BURST_WORKER_AGENT} child`} of this conversation; that launch may have failed or the ID was shortened. Copy the complete 30-character session ID (never \`ses\` or a prefix) or omit \`sessionIDs\` to poll active children.`,
    );
  }
  let running = 0;
  let problems = 0;
  for (const status of statuses) {
    const ageSeconds = Math.max(0, Math.round((now - status.lastActivity) / 1000));
    if (status.live) running += 1;
    const state = status.live
      ? now - status.lastActivity >= BURST_STALL_AFTER_MS
        ? `running but no activity for ${ageSeconds}s (possibly stalled)`
        : "running"
      : status.outcome === "failed"
        ? "failed"
        : status.report.length > 0
          ? "reported"
          : "stopped without a report";
    if (!status.live && (!status.report || status.outcome === "failed")) problems += 1;
    lines.push(
      `- \`${status.id}\` (${status.agent}) — ${state}; last activity ${ageSeconds}s ago${
        status.outcome ? `; outcome ${status.outcome}` : ""
      }`,
    );
    if (status.readError) {
      problems += 1;
      lines.push(`  transcript error: ${status.readError}`);
    }
    for (const failure of status.failures) {
      if (status.report.includes(failure.message)) continue;
      problems += 1;
      lines.push(`  ${failure.tool} error: ${failure.message}`);
    }
    if (!status.live && status.report.length > 0) {
      lines.push(`  report: ${clipBurstText(status.report, 800)}`);
    }
  }
  if (running > 0) {
    lines.push(
      `Next: call \`${BURST_WAIT_TOOL}\` again${
        statuses.length === 1 ? "" : " with the running session IDs"
      }; do not end your turn while a child runs.`,
    );
  } else {
    lines.push("All tracked Burst children have stopped. Review their reports and diffs, then continue.");
  }
  if (problems > 0) {
    lines.push(
      "A child recorded an error or stopped without a report: inspect that session and follow up with `subagent` using its sessionID; do not launch a duplicate.",
    );
  }
  return lines.join("\n");
}

/**
 * Patch the host `subagent` tool description in a Burst session. The host tells
 * the agent not to poll and to end its response after launching, which is
 * precisely the behaviour Burst Mode cannot afford: the parent then waits for a
 * `<background-result>` it never sees and the children run unobserved. The tool
 * description is read exactly where the agent decides what to do after a
 * launch, so the polling contract is restated here on top of the note.
 */
export async function registerBurstSubagentGuidance(ctx: BurstContext): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);
  const guidance =
    `Burst Mode is on. Split work into the smallest self-contained assignments and launch one subagent per assignment: always prefer more subagents with narrower task scopes over fewer subagents carrying complex, multi-part tasks. After launching, call \`${BURST_WAIT_TOOL}\` with the returned sessionIDs and keep polling it while any child runs: ` +
    "it sleeps a few seconds and returns each child as running, reported, failed or stopped without a report, with its last activity and exact transcript errors. " +
    "Do not end the turn, sleep in prose or repeat a child's work before a report arrives. " +
    "If a child stops without a report or records an error, inspect that sessionID and send a follow-up instead of relaunching a duplicate. " +
    `Always pass complete session IDs verbatim: they are 30 characters shaped like \`ses_0123456789abABCDEFGHIJKLMN\` (4 + 12 hex + 14 letters/digits), never the prefix \`ses\` or a shortened id. ` +
    "Copy the exact ID from the `subagent` result or the `burst_wait` output; omit `sessionID` to launch a new child.";
  await ctx.tool.transform((editor) => {
    // A host without `update` simply keeps its own description; the note covers it.
    if (typeof editor.update !== "function") return;
    const patch = (tool: { description?: string; input?: unknown }): void => {
      patchSubagentSessionIDSchema(tool.input);
      if (typeof tool.description !== "string") return;
      if (tool.description.includes(BURST_WAIT_TOOL)) return;
      // Drop the host's "do not poll" sentence instead of leaving two rules
      // that contradict each other in the same description.
      const stripped = tool.description
        .replace(/[^.!?]*proactively check[^.!?]*[.!?]/gi, "")
        .replace(/\s{2,}/g, " ")
        .trim();
      tool.description = `${stripped} ${guidance}`.trim();
    };
    editor.update("subagent", patch);
    for (const tool of editor.list()) {
      if (tool.name === "subagent" && tool.id !== "subagent") editor.update(tool.id, patch);
    }
  });
  // Upgrade the outgoing `subagent` schema's `sessionID` pattern so the host
  // never refuses the bare prefix, and repair a truncated id before the host
  // validates it. Advisory only: failures must not take the feature down.
  await ctx.session.hook("context", async (event) => {
    if (!event.tools) return;
    if (!(await isPrimarySession(event.sessionID))) return;
    const patchTool = (tool: unknown): void => {
      const candidate = tool as { input?: unknown } | undefined;
      patchSubagentSessionIDSchema(candidate?.input);
    };
    patchTool(event.tools["subagent"]);
    patchTool(event.tools["task"]);
  });
}

/**
 * Register the `burst_wait` tool. A launch returns immediately, so the main
 * agent needs a way to sleep and poll the children it just started instead of
 * ending its turn or repeating their work. The tool is available only in a
 * main conversation; a child is executing one assignment and must finish it.
 */
export async function registerBurstWaitTool(ctx: BurstContext, config?: Pick<BurstConfig, "fetcher">): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);
  await ctx.tool.transform((editor) => {
    editor.add({
      name: BURST_WAIT_TOOL,
      description:
        "Sleep and poll the Burst subagents launched from this main conversation. Call it right after the `subagent` launches and again while any child is running: it waits up to `seconds` (default 20, max 60), polling every few seconds, then returns each child's state (running, reported, failed, stopped without report), last activity and exact transcript errors. Never end the turn while a child runs, and never repeat a child's work. Pass the complete sessionIDs returned by `subagent` (30 characters shaped like `ses_0123456789abABCDEFGHIJKLMN`, copied verbatim, never the prefix `ses` or a shortened id) to track one batch, or omit them for every live or recently active Burst child.",
      input: {
        type: "object",
        properties: {
          seconds: {
            type: "number",
            description: `How long to sleep and poll before returning, in seconds (default ${BURST_WAIT_DEFAULT_SECONDS}, max ${BURST_WAIT_MAX_SECONDS}).`,
          },
          sessionIDs: {
            type: "array",
            items: {
              type: "string",
              pattern: BURST_SESSION_ID_PATTERN,
              description:
                "Complete child session IDs returned by `subagent` or `burst_wait`: 30 characters shaped like `ses_0123456789abABCDEFGHIJKLMN`, copied verbatim; never `ses` or a shortened prefix. Omit to poll every live or recently active Burst child of this conversation.",
            },
            description:
              "Child session IDs returned by `subagent`; each is 30 characters shaped like `ses_0123456789abABCDEFGHIJKLMN` (4 + 12 hex + 14 letters/digits). Copy it verbatim and never shorten it to `ses` or a prefix. Omit to poll every live or recently active Burst child of this conversation.",
          },
        },
        additionalProperties: false,
      },
      execute: async (input: any, context: any) => {
        const sessionID = String(context?.sessionID ?? "");
        if (!sessionID) {
          return { content: `[Burst Mode] \`${BURST_WAIT_TOOL}\` needs a session context.` };
        }
        if (!(await isPrimarySession(sessionID))) {
          return {
            content: `[Burst Mode] \`${BURST_WAIT_TOOL}\` is only for the main conversation; finish the assignment you were given.`,
          };
        }
        const requested: string[] = [];
        if (Array.isArray(input?.sessionIDs)) {
          for (const value of input.sessionIDs as unknown[]) {
            if (typeof value === "string" && value.trim().length > 0) requested.push(value);
          }
        }
        const candidateIDs = (
          (await ctx.session.list({ parentID: sessionID }).catch(() => undefined))?.data ?? []
        )
          .filter((child) => isBurstAgent(child.agent))
          .map((child) => child.id);
        const uniqueRequested = expandBurstSessionIDs(requested, candidateIDs);
        const rawSeconds =
          typeof input?.seconds === "number" && Number.isFinite(input.seconds)
            ? input.seconds
            : BURST_WAIT_DEFAULT_SECONDS;
        const seconds = Math.max(1, Math.min(BURST_WAIT_MAX_SECONDS, Math.round(rawSeconds)));
        const deadline = Date.now() + seconds * 1000;
        let statuses: BurstChildState[] = [];
        let timedOut = false;
        // Wake as soon as a child that was running at the start of this call
        // stops (its report is ready) or crosses the stall threshold, instead
        // of waiting for every child in the batch. Children that were already
        // stopped when the call began do not wake it, so a repeated poll with
        // explicit sessionIDs does not spin on an old report.
        let initialLive: Map<string, boolean> | undefined;
        // A running child's transcript is large, so re-read it only every
        // refresh interval, when it looks stalled, or once it has stopped.
        const transcriptReadAt = new Map<string, number>();
        while (true) {
          const children = await listBurstChildren(ctx, sessionID, uniqueRequested);
          const now = Date.now();
          statuses = await Promise.all(
            children.map((child) => {
              const activity = lastActivityOf(child.time) ?? now;
              const live = isLiveBurstSession(child.time);
              const stalled = live && now - activity >= BURST_STALL_AFTER_MS;
              const lastRead = transcriptReadAt.get(child.id) ?? 0;
              const readTranscript =
                !live || stalled || lastRead === 0 || now - lastRead >= BURST_TRANSCRIPT_REFRESH_MS;
              if (readTranscript) transcriptReadAt.set(child.id, now);
              return inspectBurstChild(ctx, child, now, readTranscript);
            }),
          );
          if (initialLive === undefined) {
            initialLive = new Map(statuses.map((status) => [status.id, status.live]));
          }
          const reported = statuses.some(
            (status) => initialLive?.get(status.id) === true && !status.live,
          );
          // Wake on a stall instead of sleeping through it: the point of the
          // poll is to notice a child that stopped making progress.
          const stalled = statuses.some(
            (status) => status.live && now - status.lastActivity >= BURST_STALL_AFTER_MS,
          );
          if (reported || stalled || statuses.every((status) => !status.live)) break;
          if (now >= deadline) {
            timedOut = true;
            break;
          }
          if (context?.signal?.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, Math.min(BURST_WAIT_POLL_MS, deadline - now)));
        }
        return { content: renderBurstWait(statuses, seconds, timedOut, uniqueRequested, config?.fetcher === true) };
      },
    });
  });
}

/**
 * Register the guards that make the subagent contract real instead of advisory:
 * a worker may edit only the files named in its own assignment, two live
 * workers cannot touch the same file, and `multiLimit` caps every live Burst
 * child, explorer or worker.
 * Explorers are already read-only through their permission rules; the guard
 * repeats the check so a loosened rule cannot silently turn them into writers.
 */
export async function registerBurstGuards(ctx: BurstContext, config: BurstConfig): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);

  /** Live children of a conversation that run one of the Burst agents. */
  const liveChildrenOf = async (parentID: string | undefined, agent: string) => {
    if (!parentID) return [];
    const children = await ctx.session.list({ parentID }).catch(() => undefined);
    return (children?.data ?? []).filter(
      (child) => child.agent === agent && isLiveBurstSession(child.time),
    );
  };

  /** Every live Burst child of a conversation, explorers and workers together. */
  const liveBurstChildrenOf = async (parentID: string | undefined) => {
    if (!parentID) return [];
    const children = await ctx.session.list({ parentID }).catch(() => undefined);
    return (children?.data ?? []).filter(
      (child) => isBurstAgent(child.agent) && isLiveBurstSession(child.time),
    );
  };

  // The assignment is the prompt the host gave the child, so read it back from
  // the child's transcript instead of trusting a tool hook payload. The list is
  // re-read on every check because a follow-up sent to the same child (reusing
  // its sessionID) can assign additional files.
  const assignedFiles = (sessionID: string): Promise<ReadonlyArray<string>> =>
    assignedFilesFromTranscript(ctx, sessionID);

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
  // Explorers and workers share the same budget, so a plan cannot exceed the
  // configured concurrency by mixing the two.
  const burstReservations = new Map<string, { count: number; at: number }>();
  const burstQueues = new Map<string, Promise<unknown>>();
  const RESERVATION_TTL_MS = 30_000;
  const serialized = async <T>(parentID: string, run: () => Promise<T>): Promise<T> => {
    const previous = burstQueues.get(parentID) ?? Promise.resolve();
    const current = previous.then(run, run);
    const settled = current.catch(() => undefined);
    burstQueues.set(parentID, settled);
    // Keep the chain alive only while a launch is queued, so the map does not
    // grow with every conversation the host opens.
    void settled.then(() => {
      if (burstQueues.get(parentID) === settled) burstQueues.delete(parentID);
    });
    return current;
  };
  const burstCalls = new Set<string>();

  await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool !== "subagent" || config.multiLimit === undefined) return;
    const input = event.input as { agent?: unknown } | undefined;
    const agentName = typeof input?.agent === "string" ? input.agent : undefined;
    if (!isBurstAgent(agentName)) return;
    if (agentName === BURST_FETCHER_AGENT && config.fetcher !== true) return;
    const limit = config.multiLimit;
    await serialized(event.sessionID, async () => {
      const live = await liveBurstChildrenOf(event.sessionID);
      const existing = burstReservations.get(event.sessionID);
      // A launch whose `execute.after` never arrived must not hold a slot for
      // the rest of the conversation.
      const reserved = existing && Date.now() - existing.at < RESERVATION_TTL_MS ? existing.count : 0;
      if (live.length + reserved >= limit) {
        throw new Error(
          `Burst Mode keeps at most ${limit} subagent${limit === 1 ? "" : "s"} in flight. ` +
            `Wait for ${live[0]?.id ?? "a running subagent"} to report before launching another.`,
        );
      }
      burstReservations.set(event.sessionID, { count: reserved + 1, at: Date.now() });
      burstCalls.add(event.id);
    });
  });

  await ctx.tool.hook("execute.after", (event) => {
    if (event.tool !== "subagent" || !burstCalls.delete(event.id)) return;
    const existing = burstReservations.get(event.sessionID);
    if (!existing || existing.count <= 1) burstReservations.delete(event.sessionID);
    else burstReservations.set(event.sessionID, { count: existing.count - 1, at: existing.at });
  });

  // A permission event normally names the calling agent; fall back to the
  // session record so a host that omits it cannot bypass the Burst rules.
  const agentOf = async (event: { agent?: string; sessionID: string }): Promise<string | undefined> => {
    if (event.agent) return event.agent;
    const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
    return session?.agent ?? undefined;
  };

  // Cache warm-up: pre-compute the worker's assigned files so the permission
  // evaluate hook can use the cached list instead of re-reading the transcript.
  await ctx.tool.hook("execute.before", async (event) => {
    try {
      if (cachedWorkerAssignedFiles(event.sessionID).length > 0) return;
      if ((await agentOf(event)) !== BURST_WORKER_AGENT) return;
      await assignedFiles(event.sessionID);
    } catch {
      /* advisory */
    }
  });

  await ctx.permission.hook("evaluate", async (event) => {
    const agent = await agentOf(event);
    const burstAgent = isBurstAgent(agent) && (agent !== BURST_FETCHER_AGENT || config.fetcher === true);

    // A Burst agent finishes the assignment it was given, and only the main
    // conversation may start one. Other subagent launches keep the host's
    // normal rules.
    if (event.action === "subagent") {
      if (burstAgent) {
        if (agent === BURST_WORKER_AGENT) {
          event.effect = "deny";
          event.message = `\`${BURST_WORKER_AGENT}\` cannot start other subagents. Edit the files under your \`Files:\` list directly with \`edit\`/\`write\` and report the check back to the main agent.`;
        } else {
          event.effect = "deny";
          event.message = `\`${agent ?? "Burst agent"}\` cannot start other subagents. Finish your assignment directly and report back to the main agent.`;
        }
        return;
      }
      // Non-burst agent trying to start a Burst agent: only deny if target is a Burst agent.
      const targetsBurst = event.resources.some(
        (resource) =>
          resource === BURST_EXPLORE_AGENT ||
          resource === BURST_WORKER_AGENT ||
          (resource === BURST_FETCHER_AGENT && config.fetcher === true),
      );
      if (!targetsBurst) return;
      if (!(await isPrimarySession(event.sessionID))) {
        event.effect = "deny";
        event.message = "Burst subagents are available only in a main conversation, not from a child session. Finish your assignment directly and report back to the main agent.";
      }
      return;
    }

    // No Burst child runs commands: a shell write would bypass both the
    // read-only explorer and the worker's `Files:` guard, so deny every alias.
    if (burstAgent && SHELL_TOOL_ACTIONS.has(event.action)) {
      event.effect = "deny";
      event.message = `Burst subagents cannot run \`${event.action}\`: they write with \`edit\`/\`write\` (worker) or inspect with \`read\`/\`grep\`/\`glob\` (explorer). The main agent runs verification commands.`;
      return;
    }

    if (!isWriteAction(event.action)) return;

    if (agent === BURST_EXPLORE_AGENT) {
      event.effect = "deny";
      event.message = "Burst explorers are read-only. Report the change instead of making it.";
      return;
    }
    if (agent === BURST_FETCHER_AGENT && config.fetcher === true) {
      event.effect = "deny";
      event.message = "Burst fetchers do not edit repository files; return findings and Obscura output paths instead.";
      return;
    }
    if (agent !== BURST_WORKER_AGENT) return;

    const files = await assignedFiles(event.sessionID);
    if (files.length === 0) {
      event.effect = "deny";
      event.message =
        "Burst worker has no `Files:` list in its assignment. Do not edit or spawn another subagent; report the needed change to the main agent, who must relaunch the worker with the owned paths.";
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

/**
 * A worker may own one file or many: a single named path is a valid
 * assignment. Returns the refusal message, or null when the launch may run.
 */
export function burstWorkerAssignmentError(prompt: string): string | null {
  const files = parseAssignedFiles(prompt);
  if (files.length > 0) return null;
  return `[Burst Mode] \`${BURST_WORKER_AGENT}\` needs at least one path under \`Files:\`; this assignment lists none. Add every path the worker may edit, then launch it again.`;
}

/* -------------------------------------------------------------------------- */
/* Worker edit repair                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Argument names a cheaper model may use for the fields of the host's `edit`
 * and `write` tools. A missing expected field is filled from an alias and
 * every alias is dropped from the result, so the host sees canonical names only.
 */
const EDIT_PATH_KEYS = ["path", "filePath", "file", "filename"] as const;
const EDIT_OLD_KEYS = ["oldString", "old_string", "oldText", "old_text"] as const;
const EDIT_NEW_KEYS = ["newString", "new_string", "newText", "new_text"] as const;
/** A value the model wrapped in one Markdown fence. */
const FENCED_BLOCK = /^\s*```[A-Za-z0-9_+.-]*\r?\n([\s\S]*?)\r?\n```\s*$/;
/** Characters cheap models substitute for the ones in the file. */
const EDIT_PUNCTUATION: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201a": "'",
  "\u201b": "'",
  "\u201c": '"',
  "\u201d": '"',
  "\u201e": '"',
  "\u201f": '"',
  "\u2013": "-",
  "\u2014": "-",
  "\u2212": "-",
  "\u00a0": " ",
};

function firstStringField(
  input: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): { key: string; value: string } | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return { key, value };
  }
  return undefined;
}

/** The content of a single wrapped fence, or undefined when the value is not fenced. */
function stripCodeFence(value: string): string | undefined {
  return FENCED_BLOCK.exec(value)?.[1];
}

/** A value whose newlines were escaped as two-character `\n` sequences. */
function unescapeLiteralNewlines(value: string): string | undefined {
  if (value.includes("\n") || !/\\[nrt]/.test(value)) return undefined;
  return value
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
}

/**
 * Normalise the call shape the way a cheap model most often gets it wrong:
 * alias key names and a stringly-typed `replaceAll`. Content repairs (fences,
 * escaped newlines, whitespace) need the file and happen in `inspectBurstEdit`.
 */
export function normalizeBurstEditArguments(input: unknown): {
  input: Record<string, unknown>;
  repairs: string[];
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { input: {}, repairs: [] };
  const args: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  const repairs: string[] = [];
  const adopt = (expected: string, keys: ReadonlyArray<string>): void => {
    const present = typeof args[expected] === "string" && (args[expected] as string).length > 0;
    if (!present) {
      const found = firstStringField(args, keys.filter((key) => key !== expected));
      if (found) {
        args[expected] = found.value;
        repairs.push(`${found.key} -> ${expected}`);
      }
    }
    for (const key of keys) {
      if (key !== expected && key in args) delete args[key];
    }
  };
  adopt("path", EDIT_PATH_KEYS);
  adopt("oldString", EDIT_OLD_KEYS);
  adopt("newString", EDIT_NEW_KEYS);
  if (typeof args.replaceAll === "string") {
    const flag = (args.replaceAll as string).trim().toLowerCase();
    if (flag === "true") {
      args.replaceAll = true;
      repairs.push('replaceAll "true" -> true');
    } else if (flag === "false") {
      args.replaceAll = false;
      repairs.push('replaceAll "false" -> false');
    }
  }
  return { input: args, repairs };
}

interface NormalizedEditText {
  /** Whitespace-collapsed, typography-normalised copy used only for matching. */
  text: string;
  /** For every character of `text`, its offset in the original value. */
  map: number[];
}

/**
 * Build a matching copy of `value`: CRLF becomes LF, line indentation and
 * trailing spaces are dropped, runs of inner whitespace collapse to one space,
 * and typographic quotes/dashes map back to ASCII. Every character keeps the
 * offset it came from so a match can be sliced out of the untouched original.
 */
function normalizeEditText(value: string): NormalizedEditText {
  const text: string[] = [];
  const map: number[] = [];
  let atLineStart = true;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\r" && value[index + 1] === "\n") continue;
    if (char === "\n") {
      if (text[text.length - 1] === " ") {
        text.pop();
        map.pop();
      }
      text.push("\n");
      map.push(index);
      atLineStart = true;
      continue;
    }
    const mapped = EDIT_PUNCTUATION[char] ?? char;
    if (mapped === " " || mapped === "\t") {
      if (atLineStart || text[text.length - 1] === " ") continue;
      text.push(" ");
      map.push(index);
      continue;
    }
    text.push(mapped);
    map.push(index);
    atLineStart = false;
  }
  if (text[text.length - 1] === " ") {
    text.pop();
    map.pop();
  }
  return { text: text.join(""), map };
}

/** Every non-overlapping offset of `needle` in `text`. */
function editMatchOffsets(text: string, needle: string): number[] {
  if (needle.length === 0) return [];
  const offsets: number[] = [];
  let index = text.indexOf(needle);
  while (index !== -1) {
    offsets.push(index);
    index = text.indexOf(needle, index + needle.length);
  }
  return offsets;
}

/** The 1-based line number of an offset. */
function editLineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}

/**
 * The exact file slice that matches `oldString` once after whitespace and
 * typography normalisation, including the line's own indentation. Undefined
 * when the match is absent or ambiguous: a guess would edit the wrong region.
 */
function normalizedEditSlice(fileText: string, oldString: string): string | undefined {
  const file = normalizeEditText(fileText);
  const needle = normalizeEditText(oldString);
  if (needle.text.length === 0) return undefined;
  const first = file.text.indexOf(needle.text);
  if (first === -1 || file.text.indexOf(needle.text, first + 1) !== -1) return undefined;
  let start = file.map[first];
  let end = file.map[first + needle.text.length - 1] + 1;
  let lineStart = start;
  while (lineStart > 0 && (fileText[lineStart - 1] === " " || fileText[lineStart - 1] === "\t")) {
    lineStart -= 1;
  }
  if (lineStart > 0 && fileText[lineStart - 1] !== "\n") start = file.map[first];
  else start = lineStart;
  if (fileText[end - 1] !== "\n") {
    while (end < fileText.length && (fileText[end] === " " || fileText[end] === "\t")) end += 1;
  }
  const candidate = fileText.slice(start, end);
  return editMatchOffsets(fileText, candidate).length === 1 ? candidate : undefined;
}

/**
 * A short, exact excerpt of the file closest to `oldString`, with surrounding
 * context and line numbers, so a failed edit can point at text the model can
 * copy verbatim.
 */
export function closestBurstEditText(fileText: string, oldString: string): string | undefined {
  const needleLines = oldString
    .split(/\r?\n/)
    .map((line) => normalizeEditText(line).text)
    .filter((line) => line.length > 0);
  if (needleLines.length === 0) return undefined;
  const fileLines = fileText.split(/\r?\n/);
  const normalized = fileLines.map((line) => normalizeEditText(line).text);
  const width = Math.max(1, Math.min(needleLines.length, normalized.length));
  const wanted = new Set(needleLines);
  let bestScore = 0;
  let bestStart = 0;
  for (let start = 0; start + width <= normalized.length; start += 1) {
    let hits = 0;
    for (let offset = 0; offset < width; offset += 1) {
      if (wanted.has(normalized[start + offset])) hits += 1;
    }
    const score = hits / Math.max(width, needleLines.length);
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  if (bestScore < 0.5) return undefined;
  const start = Math.max(0, bestStart - 2);
  const end = Math.min(fileLines.length, bestStart + width + 2, start + 16);
  const shown = fileLines.slice(start, end).join("\n");
  return `lines ${start + 1}-${end}:\n\`\`\`\n${shown}\n\`\`\``;
}

export interface BurstEditInspection {
  input: Record<string, unknown>;
  repairs: string[];
  /** When set, the call must be refused with this message instead of run. */
  refusal?: string;
}

/**
 * Preflight one worker `edit` call against the file on disk. It repairs the
 * call shape and an `oldString` that differs only in whitespace, line endings
 * or typographic punctuation, and refuses a no-op, an already-applied change
 * or an ambiguous match with the exact next step. A valid call is returned
 * untouched; callers must fail open when the file cannot be read.
 */
export function inspectBurstEdit(input: unknown, fileText: string, filePath: string): BurstEditInspection {
  const normalized = normalizeBurstEditArguments(input);
  const args = normalized.input;
  const repairs = [...normalized.repairs];
  const refuse = (reason: string): BurstEditInspection => ({
    input: args,
    repairs,
    refusal: `[Burst Mode edit check] ${reason}`,
  });
  const rawOld = typeof args.oldString === "string" ? args.oldString : undefined;
  const rawNew = typeof args.newString === "string" ? args.newString : undefined;
  if (rawOld === undefined || rawNew === undefined || rawOld.length === 0) return { input: args, repairs };

  // The model may wrap a string in a fence, escape its newlines, or include a
  // trailing newline the file does not have. Try those repaired forms only
  // when the raw form is not in the file, so a legitimate edit of fenced text
  // or of an escaped string literal is left alone.
  const variants = [rawOld];
  const stripped = stripCodeFence(rawOld);
  if (stripped !== undefined) variants.push(stripped);
  const unescaped = unescapeLiteralNewlines(rawOld);
  if (unescaped !== undefined) variants.push(unescaped);
  let oldString = rawOld;
  if (!fileText.includes(oldString)) {
    const present = variants.find((variant) => variant !== rawOld && fileText.includes(variant));
    if (present !== undefined) {
      oldString = present;
      args.oldString = present;
      repairs.push("repaired oldString from a code fence or escaped newlines");
      const newStripped = stripCodeFence(rawNew);
      const newUnescaped = unescapeLiteralNewlines(newStripped ?? rawNew);
      if (newUnescaped !== undefined) args.newString = newUnescaped;
      else if (newStripped !== undefined) args.newString = newStripped;
    } else if (oldString.endsWith("\n")) {
      const trimmed = oldString.endsWith("\r\n") ? oldString.slice(0, -2) : oldString.slice(0, -1);
      if (trimmed.length > 0 && editMatchOffsets(fileText, trimmed).length === 1) {
        oldString = trimmed;
        args.oldString = trimmed;
        variants.push(trimmed);
        repairs.push("removed unmatched trailing newline from oldString");
      }
    }
  }
  let newString = typeof args.newString === "string" ? args.newString : rawNew;

  if (oldString === newString) {
    return refuse(
      `Nothing to change in \`${filePath}\`: \`oldString\` and \`newString\` are identical, so this edit is a no-op. ` +
        "Do not send it again. Read the region once; if your change is missing, send it as `newString` with the current text as `oldString`; otherwise move to the next change.",
    );
  }

  // A CRLF file must not receive LF-only replacement text in the middle of a block.
  if (oldString.includes("\r\n") && !newString.includes("\r")) {
    newString = newString.replace(/\r?\n/g, "\r\n");
    args.newString = newString;
    repairs.push("matched CRLF line endings in newString");
  }

  const replaceAll = args.replaceAll === true;
  const matches = editMatchOffsets(fileText, oldString);
  if (replaceAll && matches.length > 0) return { input: args, repairs };
  if (matches.length === 1) {
    // A model that copies `newString` with the line's indentation but drops it
    // from `oldString` would otherwise double the indent. Extend both strings
    // to the start of the line when that is the only difference.
    const offset = matches[0];
    let lineStart = offset;
    while (lineStart > 0 && (fileText[lineStart - 1] === " " || fileText[lineStart - 1] === "\t")) lineStart -= 1;
    const indent = fileText.slice(lineStart, offset);
    if (
      indent.length > 0 &&
      (lineStart === 0 || fileText[lineStart - 1] === "\n") &&
      oldString[0] !== " " &&
      oldString[0] !== "\t" &&
      newString.startsWith(indent) &&
      editMatchOffsets(fileText, `${indent}${oldString}`).length === 1
    ) {
      args.oldString = `${indent}${oldString}`;
      repairs.push("extended oldString to the line indentation");
      if (args.oldString === newString) {
        return refuse(
          `Nothing to change in \`${filePath}\`: after repairing \`oldString\` the two strings are identical, so this edit is a no-op. ` +
            "Do not send it again: read the region once, and if your change is missing send it as `newString` with the current text as `oldString`; otherwise move on or report if the work is already done.",
        );
      }
    }
    return { input: args, repairs };
  }
  if (matches.length > 1) {
    const lines = matches.slice(0, 8).map((offset) => editLineAt(fileText, offset)).join(", ");
    return refuse(
      `\`oldString\` matches ${matches.length} places in \`${filePath}\` (lines ${lines}). ` +
        "Nothing was changed. Add 1-3 surrounding lines above or below your text so it matches exactly once; " +
        "send `replaceAll: true` only when every occurrence must change.",
    );
  }

  const applied = editMatchOffsets(fileText, newString);
  const absent = !fileText.includes(oldString);
  if (applied.length >= 1 && absent && newString.length > 0) {
    const lineList = applied.slice(0, 8).map((offset) => editLineAt(fileText, offset)).join(", ");
    const places =
      applied.length === 1
        ? `line ${lineList}`
        : `${applied.length} places (lines ${lineList})`;
    return refuse(
      `\`oldString\` does not appear in \`${filePath}\`, but \`newString\` already appears ${places}, so this change is already applied. ` +
        "Do not send it again: continue with the next change, or report the file as done.",
    );
  }

  const candidates = [
    ...new Set(
      variants
        .map((variant) => normalizedEditSlice(fileText, variant))
        .filter((candidate): candidate is string => candidate !== undefined),
    ),
  ];
  if (candidates.length === 1) {
    args.oldString = candidates[0];
    repairs.push("matched oldString to the exact file text");
    if (args.oldString === newString) {
      return refuse(
        `Nothing to change in \`${filePath}\`: the repaired \`oldString\` equals \`newString\`, so this edit is a no-op. ` +
          "Do not send it again: read the region once; if your change is missing send it with the current text as `oldString`, otherwise move on or report if the work is already done.",
      );
    }
    return { input: args, repairs };
  }

  const closest = closestBurstEditText(fileText, oldString);
  const hint = closest ? `The closest text in \`${filePath}\` is at ${closest}.\n` : "";
  return refuse(
    `\`oldString\` does not appear in \`${filePath}\`, so nothing was changed. ${hint}` +
      "Retry once with a wider `oldString`: copy that block character for character (including 1-2 unchanged context lines above and below, indentation, blank lines and line breaks) and repeat the anchor lines unchanged in `newString`. " +
      "For new lines, keep `oldString` to existing anchor lines only and put the inserted lines between those anchors in `newString`. " +
      "If the change is already there, skip it. Final rule: one exact multi-line `oldString` from a fresh `read`; never retry the same string.",
  );
}

/** The Burst agent behind a tool call, reading the session when the event omits it. */
async function burstChildAgentOf(
  ctx: BurstContext,
  event: { agent?: string; sessionID: string },
): Promise<string | undefined> {
  if (event.agent) return event.agent;
  const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
  return session?.agent ?? undefined;
}

/**
 * Human-readable text from a tool output, for relevance scoring only. Nested
 * parts follow the common `content`/`text`/`output`/`result`/`data` shape and
 * the depth cap keeps a malformed cyclic payload from hanging the hook.
 */
function burstToolOutputText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined || depth > 3) return "";
  if (Array.isArray(value)) {
    return value
      .map((item) => burstToolOutputText(item, depth + 1))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") return record.text;
  for (const key of ["content", "text", "output", "result", "data"] as const) {
    if (!(key in record)) continue;
    const text = burstToolOutputText(record[key], depth + 1);
    if (text.length > 0) return text;
  }
  return "";
}

/** Tool output wherever the host puts it: `state.output` or a direct field. */
function burstToolEventOutput(event: unknown): unknown {
  const record = event as { state?: { output?: unknown }; output?: unknown; result?: unknown } | undefined;
  return record?.state?.output ?? record?.output ?? record?.result;
}

/** Resolve a tool's file target against the workspace root. */
function burstEditAbsolutePath(ctx: BurstContext, filePath: string): string {
  if (isAbsolutePath(filePath)) return filePath;
  const root = ctx.location?.directory ?? process.cwd();
  return `${root.replace(/[/\\]+$/, "")}/${filePath}`;
}

/** Failed worker edit attempts shared by the edit preflight and loop guard. */
interface BurstEditFailureState {
  streak: Map<string, number>;
  failed: Map<string, Set<string>>;
}

const burstEditFailureStates = new WeakMap<BurstContext, BurstEditFailureState>();

/** Per-registration failed edit accounting, keyed by child session. */
function burstEditFailureState(ctx: BurstContext): BurstEditFailureState {
  let state = burstEditFailureStates.get(ctx);
  if (state === undefined) {
    state = { streak: new Map<string, number>(), failed: new Map<string, Set<string>>() };
    burstEditFailureStates.set(ctx, state);
  }
  return state;
}

/**
 * Install the edit preflight that keeps a cheap worker model inside the host's
 * `edit` contract. Heading off a malformed call costs one tool round; a loop
 * of failed or identical edits costs the whole assignment.
 */
export async function registerBurstEditRepair(ctx: BurstContext): Promise<void> {
  const editFailures = burstEditFailureState(ctx);
  /** The exact call key for a failed edit, so an identical retry is refused. */
  const burstEditAttemptKey = (filePath: string, args: Record<string, unknown>): string =>
    [
      "edit",
      filePath,
      typeof args.oldString === "string" ? args.oldString : "",
      typeof args.newString === "string" ? args.newString : "",
      args.replaceAll === true ? "1" : "0",
    ].join("\0");
  /** The exact call key for a failed write, so a destructive retry is refused. */
  const burstWriteAttemptKey = (filePath: string, args: Record<string, unknown>): string =>
    [
      "write",
      filePath,
      typeof args.content === "string" ? args.content : "",
      typeof args.oldString === "string" ? args.oldString : "",
      typeof args.newString === "string" ? args.newString : "",
    ].join("\0");
  /** The failed calls a session may not resend. */
  const failedFor = (sessionID: string): Set<string> => {
    let set = editFailures.failed.get(sessionID);
    if (set === undefined) {
      set = new Set<string>();
      editFailures.failed.set(sessionID, set);
    }
    return set;
  };

  /** The normalised call and its path, for a worker only. */
  const normalizedTarget = async (
    event: { agent?: string; sessionID: string; input?: unknown },
  ): Promise<{ args: Record<string, unknown>; filePath: string } | undefined> => {
    if ((await burstChildAgentOf(ctx, event)) !== BURST_WORKER_AGENT) return undefined;
    const source = (event.input ?? (event as { args?: unknown }).args) as Record<string, unknown> | undefined;
    if (!source || typeof source !== "object") return undefined;
    const { input: args } = normalizeBurstEditArguments(source);
    const filePath = typeof args.path === "string" ? args.path : undefined;
    if (!filePath) return undefined;
    return { args, filePath };
  };

  /** The current file text, or undefined when it cannot be read. */
  const targetText = async (filePath: string): Promise<string | undefined> =>
    readFile(burstEditAbsolutePath(ctx, filePath), "utf8").catch(() => undefined);

  await ctx.tool.hook("execute.before", async (event) => {
    const tool = String(event.tool);
    if (tool !== "edit" && tool !== "write") return;
    let refusal: string | undefined;
    let attemptKey: string | undefined;
    try {
      const target = await normalizedTarget(event);
      if (!target) return;
      attemptKey =
        tool === "write"
          ? burstWriteAttemptKey(target.filePath, target.args)
          : burstEditAttemptKey(target.filePath, target.args);
      if (failedFor(event.sessionID).has(attemptKey)) {
        refusal =
          tool === "write"
            ? `[Burst Mode edit check] This exact \`write\` already failed in this session for ${target.filePath}. ` +
              "Do not send it again: use `edit` with exact `oldString`/`newString` for an existing file, or stop and report the error."
            : "[Burst Mode edit check] This exact edit already failed in this session: " +
              `${target.filePath} had the same \`oldString\`/\`newString\` and \`replaceAll\` as a call that did not apply. ` +
              "Do not send it again: read the file once, use different exact text in `oldString`/`newString`, " +
              "or stop and report the error you got. A repeated identical edit will not change anything.";
      }
      if (refusal === undefined) {
        if (tool === "write") {
          // A cheap model that confuses the two tools sends `write` with the
          // `edit` fields, which the host rejects as a missing `content`.
          const editShaped =
            (typeof target.args.oldString === "string" || typeof target.args.newString === "string") &&
            typeof target.args.content !== "string";
          if (editShaped) {
            refusal =
              `[Burst Mode edit check] \`write\` needs \`path\` and \`content\` and replaces the whole file; this call carried \`oldString\`/\`newString\` instead. ` +
              `Use \`edit\` with \`path\`, \`oldString\` and \`newString\` for an existing file; \`write\` is only for a new or empty file.`;
          } else {
            const existing = await targetText(target.filePath);
            if (existing !== undefined && existing.length > 0) {
              refusal =
                `[Burst Mode edit check] \`write\` would replace the whole existing file \`${target.filePath}\` and destroy its other content. ` +
                `Use \`edit\` with \`path\`, \`oldString\` and \`newString\` for an existing file; \`write\` is only for a new or empty file.`;
            } else {
              event.input = target.args;
            }
          }
        } else {
          const text = await targetText(target.filePath);
          if (text === undefined) return;
          const inspection = inspectBurstEdit(target.args, text, target.filePath);
          event.input = inspection.input;
          refusal = inspection.refusal;
          if (!refusal && inspection.repairs.length > 0) {
            console.log(`[Burst Mode] worker edit repaired: ${inspection.repairs.join(", ")}`);
          }
        }
      }
    } catch {
      // Fail open: a repair problem must never block a legitimate edit.
      return;
    }
    if (refusal !== undefined) {
      if (attemptKey !== undefined) {
        failedFor(event.sessionID).add(attemptKey);
        editFailures.streak.set(event.sessionID, (editFailures.streak.get(event.sessionID) ?? 0) + 1);
      }
      throw new Error(refusal);
    }
  });

  await ctx.tool.hook("execute.after", async (event) => {
    if (event.tool !== "edit" && event.tool !== "write") return;
    if (event.status !== "error") {
      editFailures.streak.delete(event.sessionID);
      editFailures.failed.delete(event.sessionID);
      return;
    }
    if (event.tool !== "edit") return;
    try {
      if ((await burstChildAgentOf(ctx, event)) !== BURST_WORKER_AGENT) return;
      const error = (event as unknown as { error?: { message?: string } }).error;
      if (!error || typeof error.message !== "string") return;
      const preflight = error.message.includes("[Burst Mode edit check]");
      const target = await normalizedTarget(event);
      if (target) {
        failedFor(event.sessionID).add(burstEditAttemptKey(target.filePath, target.args));
        if (!preflight) {
          editFailures.streak.set(event.sessionID, (editFailures.streak.get(event.sessionID) ?? 0) + 1);
        }
      }
      if (preflight) return;
      if (error.message.includes("Invalid arguments for tool")) {
        error.message = `${error.message}\n\n[Burst Mode edit check] The host rejected the \`edit\` call's argument shape, not its \`oldString\`. Call \`edit\` with \`path\` (never \`filePath\`), \`oldString\` and \`newString\`; use \`write\` with \`path\` and \`content\` only for a new or empty file.`;
        return;
      }
      if (!target) return;
      const text = await targetText(target.filePath);
      if (text === undefined) return;
      const oldString = typeof target.args.oldString === "string" ? target.args.oldString : "";
      const closest = oldString ? closestBurstEditText(text, oldString) : undefined;
      if (!closest) return;
      error.message = `${error.message}\n\n[Burst Mode edit check] \`oldString\` was not applied. The closest text in \`${target.filePath}\` is at ${closest}\nCopy that block with its surrounding lines exactly into \`oldString\`, repeat the existing anchor lines in \`newString\`, and retry once; if the change is already present, skip it.`;
    } catch {
      // Fail open: the host's own error stays intact.
    }
  });
}

/**
 * Consecutive failed tool calls after which a Burst child must stop and report.
 * A cheap model that loops a failing search or a partly refused edit never
 * reaches its assignment, so the directive arrives instead of another attempt.
 */
const BURST_CHILD_ERROR_STREAK = 3;
/** How many such directives a child may receive before every tool call is refused. */
const BURST_CHILD_ERROR_BREAKS = 3;
/** Consecutive irrelevant fetcher outputs before the next tool call is refused. */
export const BURST_FETCHER_SCOPE_STREAK = 2;
/** Utility/lifecycle tools whose output says nothing about assignment relevance. */
export const BURST_FETCHER_SCOPE_SKIP_TOOLS: ReadonlySet<string> = new Set([
  "cardinal_tool_search",
  "obscura_cdp",
  "obscura_identity",
]);
/**
 * One failed edit may be retried once, so two failed edit attempts in a child
 * session mean stop, even across successful reads that reset nothing.
 */
const BURST_CHILD_EDIT_FAILURE_STREAK = 2;

/**
 * Break a retry loop inside a Burst child. After three consecutive tool errors
 * the next call is refused with a directive to report, which is the one outcome
 * a looping child never produces; after three ignored directives every call is
 * refused so the child can only answer or stop. The failure count is per child
 * session, so one stuck child never affects its siblings or the main session.
 */
export async function registerBurstChildGuards(ctx: BurstContext): Promise<void> {
  /** Consecutive failures per child session. */
  const errorStreak = new Map<string, number>();
  /** Failed edits per child session; reads do not clear them. */
  const editFailures = burstEditFailureState(ctx);
  /** Directives already sent per child session. */
  const breaks = new Map<string, number>();

  const burstChild = async (event: { agent?: string; sessionID: string }): Promise<boolean> => {
    const agent = await burstChildAgentOf(ctx, event).catch(() => undefined);
    return isBurstAgent(agent);
  };

  await ctx.tool.hook("execute.after", async (event) => {
    try {
      if (!(await burstChild(event))) return;
      if (event.status === "error") errorStreak.set(event.sessionID, (errorStreak.get(event.sessionID) ?? 0) + 1);
      else errorStreak.delete(event.sessionID);
    } catch {
      // Fail open: the loop guard must never break the host's own bookkeeping.
    }
  });

  await ctx.tool.hook("execute.before", async (event) => {
    try {
      const streak = errorStreak.get(event.sessionID) ?? 0;
      const editStreak = editFailures.streak.get(event.sessionID) ?? 0;
      const sent = breaks.get(event.sessionID) ?? 0;
      if (
        sent < BURST_CHILD_ERROR_BREAKS &&
        streak < BURST_CHILD_ERROR_STREAK &&
        editStreak < BURST_CHILD_EDIT_FAILURE_STREAK
      ) {
        return;
      }
      if (!(await burstChild(event))) return;
      const final = sent >= BURST_CHILD_ERROR_BREAKS;
      if (final) {
        throw new Error(
          "[Burst Mode] This child session already received three stop directives and kept retrying. Answer now with what you completed and what you could not determine, quoting the errors you saw; do not call another tool.",
        );
      }
      breaks.set(event.sessionID, sent + 1);
      errorStreak.delete(event.sessionID);
      if (editStreak >= BURST_CHILD_EDIT_FAILURE_STREAK) {
        throw new Error(
          `[Burst Mode] ${editStreak} edit attempts in this child session failed, even across successful reads. ` +
            "Stop retrying edits and do not call another tool: review your last errors, then finish with what you completed, a `## Errors` section quoting those errors, " +
            "and the open question you could not resolve. The main agent takes over from your report.",
        );
      }
      throw new Error(
        `[Burst Mode] The last ${streak} tool calls in this child session failed. Stop retrying the same approach and do not call another tool: ` +
          "review your last errors, then finish with what you completed, a `## Errors` section quoting those errors, and the open question you could not resolve. " +
          "The main agent takes over from your report.",
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("[Burst Mode]")) throw error;
      return;
    }
  });
}

export interface BurstFetcherRelevanceVerdict {
  relevant: boolean;
  source: "embedding" | "empty" | "unavailable";
}

export type BurstFetcherRelevanceScorer = (
  assignment: string,
  output: string,
) => Promise<BurstFetcherRelevanceVerdict>;

/**
 * Keep a fetcher inside its assigned scope. Two consecutive tool outputs judged
 * irrelevant by the injected scorer refuse the next calls with a directive to
 * report; a relevant output, a fresh assignment or an unavailable/empty score
 * resets or leaves the streak alone. All scoring is advisory: a hook error must
 * never break the host's tool completion.
 */
export async function registerBurstFetcherScopeGuard(
  ctx: BurstContext,
  scoreRelevance: BurstFetcherRelevanceScorer,
): Promise<void> {
  const states = new Map<string, { assignment: string; streak: number; directives: number }>();

  await ctx.tool.hook("execute.after", async (event) => {
    try {
      if ((await burstChildAgentOf(ctx, event)) !== BURST_FETCHER_AGENT) return;
      const status: unknown = event.status;
      if (status !== undefined && status !== null && status !== "completed") return;
      if (typeof event.tool !== "string" || BURST_FETCHER_SCOPE_SKIP_TOOLS.has(event.tool)) return;
      const assignment = await fetcherAssignmentText(ctx, event.sessionID);
      if (assignment === undefined) return;
      const existing = states.get(event.sessionID);
      if (existing && existing.assignment !== assignment) {
        states.set(event.sessionID, { assignment, streak: 0, directives: 0 });
      }
      const text = burstToolOutputText(burstToolEventOutput(event));
      if (text.trim().length < 80) return;
      const result = await scoreRelevance(assignment, text);
      if (result.source === "unavailable" || result.source === "empty") return;
      if (result.relevant) {
        states.set(event.sessionID, { assignment, streak: 0, directives: 0 });
        return;
      }
      const current = states.get(event.sessionID);
      states.set(event.sessionID, {
        assignment,
        streak: (current?.streak ?? 0) + 1,
        directives: current?.directives ?? 0,
      });
    } catch {
      // Fail open: scoring must never interfere with a completed tool call.
    }
  });

  await ctx.tool.hook("execute.before", async (event) => {
    try {
      const state = states.get(event.sessionID);
      if (!state || state.streak < BURST_FETCHER_SCOPE_STREAK) return;
      // A follow-up assignment to the same child starts a fresh scope.
      const assignment = await fetcherAssignmentText(ctx, event.sessionID);
      if (assignment !== undefined && assignment !== state.assignment) {
        states.delete(event.sessionID);
        return;
      }
      if (state.directives >= 1) {
        throw new Error(
          "[Burst Mode] This fetcher was already told to stop because recent outputs were unrelated to its assignment. Do not call more tools; report what you found now in the required format, including any out-of-scope source as a dead end.",
        );
      }
      state.directives += 1;
      states.set(event.sessionID, state);
      throw new Error(
        "[Burst Mode] Recent fetcher tool outputs were unrelated to this assignment (scope guard). Stop now and report: give the assignment's result or state that the needed information was not found, note the unrelated source as out of scope, and do not call more tools.",
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("[Burst Mode]")) throw error;
      // Fail open: a lookup or transcript problem must not block a tool call.
      return;
    }
  });
}

/** The pre-2.x name for the host's subagent tool. */
const LEGACY_SUBAGENT_TOOL = "task";

/**
 * Safety subagents that must stay launchable in a Burst conversation because
 * they quarantine untrusted input. They do not edit repository files, so they
 * cannot bypass the worker contract.
 */
const SAFETY_SUBAGENTS = new Set(["document-reviewer", "image-scrubber"]);

const BROAD_SEARCH_TOOLS = new Set(["grep", "glob", "semantic_search"]);
const DIRECT_WRITE_TOOLS = new Set(["edit", "write", "patch"]);
/** Host aliases for the shell tool; no Burst child may run a command. */
const SHELL_TOOL_ACTIONS = new Set(["bash", "shell", "terminal"]);

/** The file or directory a tool call targets, across the host's tool schemas. */
function toolInputPath(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["path", "filePath", "file", "filename"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** A grep path that names a file is targeted; a directory is still a broad search. */
function looksLikeFileTarget(value: string): boolean {
  const base = normalizeBurstPath(value).split("/").pop() ?? "";
  return /\.[A-Za-z0-9]+$/.test(base);
}

export interface BurstEnforcementOptions {
  /**
   * Whether the session's task type qualifies for Burst Mode. The entry point
   * supplies the verdict for the classified conversation; without a predicate
   * every main session is enforced, matching the note's default.
   */
  eligible?: (sessionID: string) => boolean;
  /** Reuse the caller's primary-session cache instead of querying again. */
  isPrimarySession?: (sessionID: string) => Promise<boolean>;
}

/**
 * Burst Mode enforcement. The main session plans and groups its reads and
 * writes, then delegates them: broad searches go to `burst-explore` and file
 * changes to `burst-worker`. The main session keeps `shell` verification, a
 * `read` of one named file, a targeted `grep` whose path is a single file, and
 * direct edits or writes only for specific corrections; it has no per-prompt
 * direct-write cap.
 *
 * Under `strict` the hook refuses a broad search (unless `grep` names a file)
 * and a `patch` that can span files. Under `writes` only the `patch` refusal
 * applies. `off` leaves everything advisory. A file owned by a live worker is
 * refused in every mode so all writers never race. Burst children may not
 * launch any subagent, so a worker edits its given paths directly instead of
 * nesting workers. The legacy `task` tool is always refused because it cannot
 * name a Burst agent.
 */
export async function registerBurstEnforcement(
  ctx: BurstContext,
  config: BurstConfig,
  options: BurstEnforcementOptions = {},
): Promise<void> {
  if (config.enforce === "off") return;
  const isPrimarySession = options.isPrimarySession ?? createPrimarySessionResolver(ctx);

  const pendingWorkerAssignments = new Map<string, ReadonlyArray<string>>();
  const PENDING_WORKER_ASSIGNMENTS_LIMIT = 128;

  const agentOf = async (event: { agent?: string; sessionID: string }): Promise<string | undefined> => {
    if (event.agent) return event.agent;
    const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
    return session?.agent ?? undefined;
  };

  const liveChildrenOf = async (parentID: string, agent: string): Promise<BurstSessionInfo[]> => {
    const list = await ctx.session.list({ parentID }).catch(() => undefined);
    return (list?.data ?? []).filter((child) => child.agent === agent && isLiveBurstSession(child.time));
  };

  const liveWorkerOwning = async (parentID: string, path: string): Promise<string | undefined> => {
    for (const worker of await liveChildrenOf(parentID, BURST_WORKER_AGENT)) {
      const files = await assignedFilesFromTranscript(ctx, worker.id);
      if (files.some((file) => pathMatches(path, file))) return worker.id;
    }
    return undefined;
  };

  await ctx.tool.hook("execute.before", async (event) => {
    const tool = String(event.tool);
    if (
      tool !== "subagent" &&
      tool !== LEGACY_SUBAGENT_TOOL &&
      !BROAD_SEARCH_TOOLS.has(tool) &&
      !DIRECT_WRITE_TOOLS.has(tool)
    ) {
      return;
    }
    const agent = await agentOf(event);
    if (isBurstAgent(agent) && (tool === "subagent" || tool === LEGACY_SUBAGENT_TOOL)) {
      const burstName = agent ?? "Burst agent";
      throw new Error(
        agent === BURST_WORKER_AGENT
          ? `[Burst Mode] \`${BURST_WORKER_AGENT}\` cannot start other subagents. Edit the files under your \`Files:\` list directly with \`edit\`/\`write\` and report the result to the main agent.`
          : `[Burst Mode] \`${burstName}\` cannot start other subagents; finish the assignment you were given and report back to the main agent.`,
      );
    }
    if (options.eligible && !options.eligible(event.sessionID)) return;
    if (isBurstAgent(agent) && (agent !== BURST_FETCHER_AGENT || config.fetcher === true)) return;
    if (!(await isPrimarySession(event.sessionID))) return;

    if (BROAD_SEARCH_TOOLS.has(tool)) {
      if (config.enforce !== "strict") return;
      const target = toolInputPath(event.input);
      if (tool === "grep" && target && looksLikeFileTarget(target)) return;
      throw new Error(
        `[Burst Mode] Broad \`${tool}\` is reserved for \`${BURST_EXPLORE_AGENT}\` in this main session. ` +
          "Split this question into narrower independent questions and launch one explorer per question in the same turn; prefer more narrow explorers over one broad assignment. " +
          "Use `read` for one named file, or `grep` with a file path for a targeted check. " +
          "Only if launching a Burst agent fails because the subagent model is unavailable, fall back to a `shell` search.",
      );
    }

    if (DIRECT_WRITE_TOOLS.has(tool)) {
      if (tool === "patch") {
        throw new Error(
          `[Burst Mode] \`patch\` can span several files, so it is reserved for \`${BURST_WORKER_AGENT}\`. ` +
            "Use `edit` for a direct correction, or launch a worker with every owned path under `Files:`.",
        );
      }
      const target = toolInputPath(event.input);
      if (!target) return;
      const normalized = normalizeBurstPath(target);
      const owner = await liveWorkerOwning(event.sessionID, normalized);
      if (owner !== undefined) {
        throw new Error(
          `[Burst Mode] \`${normalized}\` belongs to live \`${BURST_WORKER_AGENT}\` ${owner}. ` +
            "Wait for its report and review its diff instead of editing concurrently.",
        );
      }
      return;
    }

    if (tool === LEGACY_SUBAGENT_TOOL) {
      throw new Error(
        `[Burst Mode] \`${LEGACY_SUBAGENT_TOOL}\` bypasses the configured Burst agents. Use \`subagent\` with \`${BURST_EXPLORE_AGENT}\` or \`${BURST_WORKER_AGENT}\` instead.`,
      );
    }

    const input = event.input as { agent?: unknown; prompt?: unknown; sessionID?: unknown } | undefined;
    const target = input?.agent;
    if (target === BURST_EXPLORE_AGENT) return;
    if (target === BURST_WORKER_AGENT) {
      const rawFollowUp = input?.sessionID;
      const followUp = typeof rawFollowUp === "string" && rawFollowUp.trim().length > 0;
      const prompt = typeof input?.prompt === "string" ? input.prompt : "";
      const promptFiles = parseAssignedFiles(prompt);
      if (followUp) {
        rememberWorkerAssignedFiles(rawFollowUp.trim(), promptFiles);
        return; // A follow-up keeps the files already recorded for the child.
      }
      const message = burstWorkerAssignmentError(prompt);
      if (message !== null) throw new Error(message);
      if (promptFiles.length > 0) {
        const callID = String(event.id ?? "");
        if (callID) {
          pendingWorkerAssignments.set(callID, promptFiles);
          if (pendingWorkerAssignments.size > PENDING_WORKER_ASSIGNMENTS_LIMIT) {
            const oldest = pendingWorkerAssignments.keys().next().value;
            if (typeof oldest === "string") pendingWorkerAssignments.delete(oldest);
          }
        }
      }
      return;
    }
    if (target === BURST_FETCHER_AGENT) {
      if (config.fetcher) return; // fetcher is allowed when Obscura integration is enabled
      throw new Error("[Burst Mode] `burst-fetcher` is unavailable because the Obscura integration is disabled; launch `burst-explore` for reads or `burst-worker` for edits, or enable the top-level `obscura` option.");
    }
    if (typeof target === "string" && SAFETY_SUBAGENTS.has(target)) return;
    // Build the list of allowed agents for the error message.
    const allowed: string[] = [BURST_EXPLORE_AGENT, BURST_WORKER_AGENT];
    if (config.fetcher) allowed.push(BURST_FETCHER_AGENT);
    throw new Error(
      `[Burst Mode] \`subagent\` in a Burst conversation may only launch ` +
        `${allowed.map((a) => `\`${a}\``).join(", ")} or a safety agent; ` +
        `\`${typeof target === "string" ? target : "that agent"}\` would bypass the configured Burst agents. ` +
        "Prefer the explorer for read-only investigation and the worker for file changes; a worker accepts one file, and you may still correct a specific detail directly.",
    );
  });

  await ctx.tool.hook("execute.after", (event) => {
    if (event.tool !== "subagent") return;
    const key = String(event.id ?? "");
    const files = pendingWorkerAssignments.get(key);
    if (files === undefined) return;
    pendingWorkerAssignments.delete(key);
    if (event.status !== "completed") return;
    const result = (event as { result?: unknown }).result;
    const childID = burstChildSessionIDFromResult(result);
    if (childID !== undefined) rememberWorkerAssignedFiles(childID, files);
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
 * Register the Burst subagents (the optional `burst-fetcher` when Obscura is
 * enabled). They are ordinary agents, not tools: the main agent launches them
 * through the host's `subagent` tool, which starts a child session and returns
 * immediately, so several can run concurrently.
 */
export async function registerBurstAgents(
  ctx: BurstContext,
  config: BurstConfig,
): Promise<BurstModel | undefined> {
  let model: BurstModel | undefined;
  try {
    model = await resolveBurstAgentModel(ctx, config);
  } catch (error) {
    // A local endpoint registers a synthetic provider and its context window,
    // so a failure there means the endpoint is unusable: rethrowing is what
    // keeps Burst off instead of falling back to the main session's model.
    // A remote preset, on the other hand, has no model to pin yet and may
    // still inherit the main conversation's model, so it keeps the warning.
    if (config.local) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Burst Mode]: ${message} The subagents will inherit the main session's model.`);
  }
  const ref = model ? modelRef(model) : undefined;

  // Agent metadata alone is not a hard pin: the host may resolve a child
  // request from the session's selected model (for example an OpenRouter
  // preset) and ignore `agent.model`. Override the resolved model for every
  // Burst request so the configured subagent model is always the one billed.
  if (ref) {
    try {
      await ctx.session.hook("experimental.model.resolve", (event) => {
        if (!isBurstAgent(event.agent)) return;
        if (event.agent === BURST_FETCHER_AGENT && !config.fetcher) return;
        if (
          event.model.providerID === ref.providerID &&
          event.model.id === ref.id &&
          event.model.variant === ref.variant
        ) {
          return;
        }
        event.model = ref;
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[Burst Mode]: Could not pin the resolved subagent model (${detail}); subagents may inherit the main session's model.`);
    }
  }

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
      // back. `shell` is intentionally not allowed: a shell can write files,
      // so a Burst explorer would bypass both this policy and the guard.
      appendRules(agent, [
        { action: "*", resource: "*", effect: "deny" },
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
        { action: BURST_WAIT_TOOL, resource: "*", effect: "deny" },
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
      // instead of fanning out or asking the user. It edits only through
      // `edit`/`write`: `shell` is denied so no command can write around the
      // `Files:` guard, and the guard narrows the remaining edits to that list.
      appendRules(agent, [
        { action: "shell", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
        { action: BURST_WAIT_TOOL, resource: "*", effect: "deny" },
      ]);
    });

    // Conditionally register the fetcher agent when Obscura integration is enabled.
    if (config.fetcher) {
      editor.update(BURST_FETCHER_AGENT, (agent) => {
        agent.name = Agent.Name.make("Burst Fetcher");
        agent.description = BURST_FETCHER_DESCRIPTION;
        agent.mode = "subagent";
        agent.hidden = false;
        agent.instructions = BURST_FETCHER_INSTRUCTIONS;
        if (ref) agent.model = ref;
        else delete agent.model;
        // Catch-all deny, then permissive allows for Obscura/web tools.
        // Order matters: last matching rule wins; keep env rules after read allow.
        appendRules(agent, [
          { action: "*", resource: "*", effect: "deny" },
          { action: "cardinal_tool_search", resource: "*", effect: "allow" },
          { action: "obscura_*", resource: "*", effect: "allow" },
          { action: "obscura_fetch", resource: "*", effect: "allow" },
          { action: "obscura_scrape", resource: "*", effect: "allow" },
          { action: "obscura_identity", resource: "*", effect: "allow" },
          { action: "obscura_cdp", resource: "*", effect: "allow" },
          { action: "obscura_cdp_command", resource: "*", effect: "allow" },
          { action: "webfetch", resource: "*", effect: "allow" },
          { action: "websearch", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "write", resource: "*", effect: "deny" },
          { action: "patch", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "question", resource: "*", effect: "deny" },
          { action: BURST_WAIT_TOOL, resource: "*", effect: "deny" },
        ]);
      });
    }
  });

  // The wait tool is an enhancement on top of the agents: a host that cannot
  // add tools must not take the whole feature down with it.
  try {
    await registerBurstWaitTool(ctx, config);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[Burst Mode]: Could not register \`${BURST_WAIT_TOOL}\` (${detail}); the agents still run.`);
  }
  // Same for the `subagent` description patch: advisory wording, never fatal.
  try {
    await registerBurstSubagentGuidance(ctx);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[Burst Mode]: Could not annotate the \`subagent\` tool (${detail}); the note still applies.`);
  }
  await registerBurstGuards(ctx, config);
  await registerBurstSessionIDRepair(ctx);
  await registerBurstEditRepair(ctx);
  await registerBurstChildGuards(ctx);
  return model;
}

/**
 * Keep the `subagent` call on a complete session id. The host validates the
 * `sessionID` pattern and refuses a bare prefix with "Subagent session not
 * found", so repair a unique prefix (or expand `burst_wait`) before the host
 * sees it, and reject an incomplete or ambiguous id with the exact next step.
 * Runs on every parent session; a child conversation is skipped.
 */
export async function registerBurstSessionIDRepair(ctx: BurstContext): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);
  /** `id` (agent) lines for the conversation's Burst children. */
  const listChildren = (children: ReadonlyArray<{ id: string; agent?: string }>, ids: ReadonlyArray<string>): string => {
    if (ids.length === 0) return "no tracked Burst children in this conversation (launch one first)";
    return ids
      .map((id) => {
        const child = children.find((candidate) => candidate.id === id);
        return `\`${id}\` (${child?.agent ?? "burst"})`;
      })
      .join(", ");
  };
  const explain = (
    requested: string,
    matches: ReadonlyArray<string>,
    children: ReadonlyArray<{ id: string; agent?: string }>,
  ): Error => {
    const listed =
      matches.length > 0
        ? matches.map((id) => `\`${id}\` (${children.find((child) => child.id === id)?.agent ?? "burst"})`).join(", ")
        : listChildren(children, children.map((child) => child.id));
    return new Error(
      `[Burst Mode] \`sessionID\` \`${requested}\` ${matches.length > 0 ? `is only a prefix and matches ${matches.length} Burst children in this conversation: ${listed}.` : "is not a complete session ID."} ` +
        "Retry `subagent` with one complete session ID (30 characters, `ses_...`) copied verbatim from the subagent result or `burst_wait`; never shorten one to `ses` or a prefix, or omit `sessionID` to launch a new subagent.",
    );
  };

  await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool !== "subagent") return;
    const source = event.input as unknown;
    if (!source || typeof source !== "object" || Array.isArray(source)) return;
    const input = source as Record<string, unknown>;
    const raw = input.sessionID;
    if (raw === undefined || raw === null) return; // new launch
    if (typeof raw !== "string") return; // let the host validate non-strings
    const requested = raw.trim();
    if (requested.length === 0) {
      delete input.sessionID;
      return;
    }
    if (raw !== requested) input.sessionID = requested;

    if (!(await isPrimarySession(event.sessionID))) return;
    const conversation = (await ctx.session.list({ parentID: event.sessionID }).catch(() => undefined))?.data ?? [];
    const children = conversation.filter(
      (child) => isBurstAgent(child.agent),
    );
    const active = children.filter(
      (child) =>
        isLiveBurstSession(child.time) ||
        Date.now() - (lastActivityOf(child.time) ?? 0) <= BURST_RECENT_CHILD_MS,
    );

    const activeResolution = resolveBurstSessionID(requested, active.map((child) => child.id));
    if (activeResolution.resolved !== undefined) {
      if (activeResolution.resolved !== requested) {
        input.sessionID = activeResolution.resolved;
        console.log(`[Burst Mode]: Expanded truncated subagent sessionID '${requested}' to '${activeResolution.resolved}'.`);
      }
      return;
    }
    if (activeResolution.matches.length > 1) {
      throw explain(requested, activeResolution.matches, children);
    }

    const allResolution = resolveBurstSessionID(requested, children.map((child) => child.id));
    if (allResolution.resolved !== undefined) {
      if (allResolution.resolved !== requested) {
        input.sessionID = allResolution.resolved;
        console.log(`[Burst Mode]: Expanded truncated subagent sessionID '${requested}' to '${allResolution.resolved}'.`);
      }
      return;
    }
    if (allResolution.matches.length > 1) {
      throw explain(requested, allResolution.matches, children);
    }

    // A valid id not listed under this parent may belong to another conversation
    // (or a resumed session): let the host resolve it.
    const external = await ctx.session.get({ sessionID: requested }).catch(() => undefined);
    if (external !== undefined) return;

    if (!isFullBurstSessionID(requested)) {
      throw new Error(
        `[Burst Mode] \`sessionID\` \`${requested}\` is not a complete session ID. Session IDs are 30 characters shaped like ` +
          "`ses_0123456789abABCDEFGHIJKLMN` (4 + 12 hex + 14 letters/digits). A bare prefix such as `ses` or a short id makes the host answer \"Subagent session not found\". " +
          `Available Burst children in this conversation: ${listChildren(children, children.map((child) => child.id))}. ` +
          "Copy a complete session ID from the `subagent` result or `burst_wait`. Omit `sessionID` to launch a new subagent.",
      );
    }
    throw new Error(
      `[Burst Mode] No Burst child session of this conversation has ID \`${requested}\`. ` +
        `Available Burst children in this conversation: ${listChildren(children, children.map((child) => child.id))}. ` +
        "Copy a complete session ID from the `subagent` result or `burst_wait`, or omit `sessionID` to launch a new subagent.",
    );
  });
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
    try {
      const primary = !(await ctx.session.get({ sessionID })).parentID;
      cache.set(sessionID, primary);
      return primary;
    } catch {
      // An unreadable session stays silent rather than nudging the wrong one.
      // The failure is not cached, so the next call retries the lookup instead
      // of treating the session as a child for the rest of the process.
      return false;
    }
  };
}

/**
 * The opening concurrency line: the current cap and why to use all of it.
 * Concurrency is the whole point of Burst Mode, so the note states the budget
 * before any other instruction and frames the full fan-out as the fast path.
 */
function burstConcurrencyLine(config: BurstConfig): string {
  if (config.multiLimit === undefined) {
    return "**Concurrency: no fixed cap.** Launch one subagent per independent assignment and let them all run at once; fanning out finishes a split task several times faster than walking it serially, so use every independent assignment in the same turn.";
  }
  const count = config.multiLimit;
  const noun = count === 1 ? "subagent" : "subagents";
  const agents = config.fetcher
    ? "explorers, workers and fetchers together"
    : "explorers and workers together";
  const budget =
    count === 1
      ? "hand the child the highest-value independent assignment and launch the next as soon as it reports"
      : `launch all ${count} independent assignments in the same turn instead of one or two at a time`;
  return `**Concurrency: ${count}.** You can keep up to ${count} Burst ${noun} in flight at once, ${agents}, and a further launch is refused until one reports. Use the whole budget: ${budget} — fanning out finishes a split task several times faster than a serial walk.`;
}

/**
 * Re-read the raw `burst.multiLimit` option so the note and the guard reflect a
 * limit the host changed between turns. The host hands the plugin a setup-time
 * options snapshot, so this normally returns the resolved value unchanged;
 * reading it on every model call keeps a reloaded or replaced option in sync
 * without a plugin restart. Returns true when the effective limit changed.
 */
export function refreshBurstMultiLimit(config: BurstConfig, rawBurst: unknown): boolean {
  if (!rawBurst || typeof rawBurst !== "object" || Array.isArray(rawBurst)) return false;
  const value = (rawBurst as Record<string, unknown>).multiLimit;
  if (value === undefined) {
    if (config.multiLimit === undefined) return false;
    delete config.multiLimit;
    return true;
  }
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    if (config.multiLimit === value) return false;
    config.multiLimit = value;
    return true;
  }
  return false;
}

/**
 * The per-request note that advertises the agents, the concurrency budget and
 * the delegation policy. It tells the main agent to split reads and writes
 * into narrow assignments, launch the whole budget concurrently, delegate every file change
 * and keep only a specific correction direct, then poll with `burst_wait`
 * instead of ending the turn.
 */
export function buildBurstNote(config: BurstConfig, taskType?: string): string {
  const kind = taskType?.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const label = kind === "general"
    ? "General"
    : kind === "documentation"
      ? "Documentation"
      : kind === "document-review"
        ? "Document Review"
        : kind === "media"
          ? "Media"
          : kind === "code"
            ? "Code"
            : kind === "code-review"
              ? "Code Review"
            : taskType;
  const concurrency = burstConcurrencyLine(config);
  const hasFetcher = config.fetcher;
  const agentListing = hasFetcher
    ? `Three subagents are registered for it: \`${BURST_EXPLORE_AGENT}\` (read-only exploration), \`${BURST_WORKER_AGENT}\` (file edits) and \`${BURST_FETCHER_AGENT}\` (web operations through Obscura). You remain the owner of the plan, the interface decisions and the final review.`
    : `Two subagents are registered for it: \`${BURST_EXPLORE_AGENT}\` (read-only exploration) and \`${BURST_WORKER_AGENT}\` (file edits). You remain the owner of the plan, the interface decisions and the final review.`;
  const fetcherEnforcement = hasFetcher
    ? ` The \`${BURST_FETCHER_AGENT}\` agent is also available for web operations.`
    : "";
  const enforcement =
    config.enforce === "off"
      ? "Enforcement is off: these rules are advisory, so make the delegation choice yourself."
      : config.enforce === "writes"
        ? "Enforcement blocks any `patch` and a path owned by a live worker; broad searches and direct edits are your choice. A new `burst-worker` launch needs at least one path under a `Files:` line; a follow-up carrying `sessionID` reuses its recorded files." + fetcherEnforcement
        : "Enforcement blocks a broad `grep`/`glob`/`semantic_search` (a `grep` with a file path is allowed) and any `patch`. A new `burst-worker` launch needs at least one path under a `Files:` line; a follow-up carrying `sessionID` reuses its recorded files. A file owned by a live worker is refused in every mode." + fetcherEnforcement;
  return [
    "## Burst Mode",
    `${label ? `This ${label} task qualifies` : "This conversation qualifies"} for Burst Mode. ${agentListing}`,
    concurrency,
    "**Prefer more, narrower subagents.** Always prefer more subagents with narrower task scopes over fewer subagents carrying complex, multi-part tasks. Split each multi-part job into the smallest self-contained question or change and launch one subagent per assignment; a cheaper Burst model finishes one focused assignment faster and more reliably than a broad one.",
    "**Plan first.** Before touching the repository, list the information you need and the files the change touches. Split those reads and writes into the smallest self-contained assignments, then delegate one assignment per subagent; never bundle unrelated work into one child to save launches. When short-term memory is available, record the approved plan once with `cardinal_plan` (every goal or assignment, not one rewrite per assignment) and track each goal with `cardinal_progress`, marking it in-progress when it starts and done the moment it finishes; rewriting the plan per assignment resets goal statuses and makes finished work look unfinished. The main session owns the plan, the specific corrections and the final review; the bulk of the work belongs to the children.",
    `**Reads:** launch \`${BURST_EXPLORE_AGENT}\` for broad searches, multi-file investigation and every "where is this handled" question. Launch one explorer per independent question in the same turn; they run concurrently. Break a broad or multi-part question into narrower single-topic questions and launch one explorer for each instead of one explorer for everything. Read a single file directly only when the next step already names it, and use a targeted \`grep\` with a file path for a one-file check.`,
    hasFetcher
      ? `**Web:** launch \`${BURST_FETCHER_AGENT}\` for web research, fetching/scraping, live browser automation, screenshots/PDF, network/console diagnostics and raw CDP work through Obscura whenever it is available, instead of running Obscura tools directly in the main session. Give each fetcher one narrow, self-contained assignment with an explicit scope and stop condition: the target URLs, selectors or questions plus the exact answer or artifact needed. Require it to stop as soon as the assignment is answered or further content is no longer relevant; never widen its scope or ask it to analyze an entire remote site or codebase — launch a new targeted follow-up instead. With embeddings configured, a runtime scope guard scores each tool output against the assignment and refuses further tool calls after repeated irrelevant outputs. It has no shell and does not edit repository files; it uses \`obscura_*\` tools and \`cardinal_tool_search\` for deferred Obscura MCP definitions.`
      : "",
    `**Writes:** use \`${BURST_WORKER_AGENT}\` for file changes, including a single-file assignment. Define the contract yourself before delegating: the TypeScript types, function signatures, naming conventions and exact change per file, plus the pattern under \`Example:\`, exclusions under \`Leave alone:\` and verification under \`Check:\`; list every path it owns under a \`Files:\` line. Split a multi-file or multi-part change into the smallest independent assignments and use one worker per assignment; do not hand one worker a complex, multi-part task. A worker that receives no contract stops instead of inventing one. Workers have no \`shell\`: they edit existing files with \`edit\`, create new files with \`write\`, keep every \`oldString\` unique and report the check for you to run. The plugin pre-checks and repairs a worker's edit arguments (aliases, fences, escaped newlines, whitespace drift), refuses a destructive \`write\` over an existing file, blocks a repeated failed edit, points a failed edit at the closest exact text, and stops a worker that fails edits instead of looping. Reserve direct \`edit\`/\`write\` calls for a specific correction you can name exactly — a changed value, a renamed symbol, one block you have already read — not for routine implementation work.`,
    "**Launch:** use the native `subagent` tool, one assignment per call, and keep every assignment narrow and self-contained. Each call starts a child session and returns immediately, so issue every independent assignment in the same assistant turn and keep working on non-overlapping tasks. Never open a `burst-worker` for a file another live worker owns; sequence workers that share a path. The `subagent` description in this session restates the polling rule below; where it disagrees with the host's \"do not poll\" note, Burst Mode wins.",
    "**Wait:** right after launching, and while any child is running, call \`burst_wait\` with every returned \`sessionID\` you are waiting on, in one call. Pass the complete session IDs verbatim: they are 30 characters shaped like `ses_0123456789abABCDEFGHIJKLMN`, copied from the `subagent` result or `burst_wait` output; never shorten one to `ses` or a prefix. It sleeps and polls the children (default 20 seconds, max 60), then reports each as running, reported, failed or stopped without a report, with its last activity and exact transcript errors. Repeat \`burst_wait\` while a child runs: never end your turn, sleep in prose or repeat a child's work. Burst Mode also holds the turn open with an `experimental.idle` wait, and a `<background-result>` arrives when a child reports.",
    "If a child reports an error or stops without a report, read its exact failure text and inspect the child session behind the returned `sessionID` before retrying; do not launch a duplicate. Reuse that `sessionID` to send a follow-up instead of relaunching an identical assignment.",
    hasFetcher
      ? "`shell` is denied to all Burst subagents, including the fetcher, so they cannot write through `cat`, heredocs or `python3`; their writes go through `edit`/`write`. In the main session, do not route a broad search or a multi-file edit through `shell` (`rg`, `find`, `git grep`, heredocs) to get around this: `shell` is for verification commands such as `bun run check` and `git diff`, not for the exploration or writing the children exist to do."
      : "`shell` is denied to all Burst subagents, so they cannot write through `cat`, heredocs or `python3`; their writes go through `edit`/`write`. In the main session, do not route a broad search or a multi-file edit through `shell` (`rg`, `find`, `git grep`, heredocs) to get around this: `shell` is for verification commands such as `bun run check` and `git diff`, not for the exploration or writing the children exist to do.",
    `- ${enforcement}`,
    "Prefer delegation: write or edit directly only for a specific correction you can name precisely, and read a single file directly only when the next step already names it, one at a time. Review every returned report yourself and inspect the changed files; do not blindly trust a subagent's summary. Run every `Check:` a worker reports yourself, because no Burst child has a shell.",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

/**
 * Register the idle hooks that keep a main conversation from ending while a
 * Burst child runs or finishes silently.
 *
 * The wait hook keeps the turn open until a child reports, with a 10 minute
 * ceiling that bounds the wait when a child dies silently. The nudge hook
 * inspects a child that has stopped and, when its final message does not carry
 * a usable report plus every failure text it observed, resumes it with a nudge.
 * Both hooks fire once per plugin setup, so the classifier-enabled path and
 * the classifier-disabled path keep the children under observation either way.
 */
export async function registerBurstIdle(ctx: BurstContext): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);
  // Keep the execution open while Burst children run. A session would otherwise
  // go idle right after the launch calls returned, and an idle session stops
  // starting new work; waiting on the pending child keeps the turn alive until
  // its report arrives. One report is enough to wake the parent, and the 10
  // minute ceiling bounds the wait when a child dies silently.
  const waitingChildren = new Set<string>();
  // Children already asked for a report. A child is nudged at most once per
  // plugin setup, so a resumed child that stops again cannot loop the nudge.
  const nudgedChildren = new Set<string>();
  // Children whose execution was terminated or whose parent turn ended. They
  // must not be nudged back to life; a new host launch clears the mark.
  const stoppedChildren = new Set<string>();
  // Main sessions whose execution ended (including user interruption). A
  // pending wait must not synthesize a resume after the turn is over.
  const stoppedParents = new Set<string>();
  type BurstChild = { id: string; agent: string };

  const stopChild = async (child: BurstChild, reason: string): Promise<void> => {
    stoppedChildren.add(child.id);
    try {
      await ctx.session.interrupt({ sessionID: child.id, resume: false });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[Burst Mode] Could not interrupt \`${child.id}\` (${child.agent}) after ${reason}: ${detail}`);
    }
  };

  const stopChildrenOf = async (parentID: string, reason: string): Promise<void> => {
    const children = (await ctx.session.list({ parentID }).catch(() => undefined))?.data ?? [];
    for (const child of children) {
      if (!child.agent || !isBurstAgent(child.agent)) continue;
      await stopChild({ id: child.id, agent: child.agent }, reason);
    }
  };

  // Watch execution lifecycle events so a parent turn that ends (succeeded,
  // failed or interrupted) cannot leave a Burst child running and billing in
  // the background. A new `session.execution.started` re-arms a resumed child.
  if (ctx.event && typeof ctx.event.subscribe === "function") {
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
        })) {
          const sessionID = event.data.sessionID;
          if (event.type === "session.execution.started") {
            stoppedChildren.delete(sessionID);
            stoppedParents.delete(sessionID);
            continue;
          }
          stoppedChildren.add(sessionID);
          if (event.type !== "session.execution.succeeded") {
            const session = await ctx.session.get({ sessionID }).catch(() => undefined);
            if (session?.parentID && session.agent && isBurstAgent(session.agent)) {
              await stopChild({ id: sessionID, agent: session.agent }, "the child failed or was interrupted");
            }
          }
          if (await isPrimarySession(sessionID)) {
            stoppedParents.add(sessionID);
            const reason =
              event.type === "session.execution.succeeded"
                ? "the main turn ended"
                : event.type === "session.execution.failed"
                  ? "the main turn failed"
                  : "the main turn was interrupted";
            await stopChildrenOf(sessionID, reason);
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[Burst Mode] execution lifecycle monitor stopped: ${detail}`);
      }
    })();
  }

  /** The child session a background entry represents, if it is a Burst subagent. */
  const burstChildOf = (background: unknown): BurstChild | undefined => {
    if (!background || typeof background !== "object") return undefined;
    const child = background as {
      kind?: unknown;
      childSessionID?: unknown;
      agent?: unknown;
    };
    if (child.kind !== "subagent") return undefined;
    if (typeof child.childSessionID !== "string" || typeof child.agent !== "string") return undefined;
    return { id: child.childSessionID, agent: child.agent };
  };

  // The idle background entry carries the child to wait on in childSessionID;
  // read it defensively because the hook event is structurally typed.
  await ctx.session.hook("experimental.idle", async (event) => {
    try {
      if (!(await isPrimarySession(event.sessionID))) return;
      const children = (event.background ?? [])
        .map(burstChildOf)
        .filter(
          (child): child is BurstChild =>
            child !== undefined &&
            isBurstAgent(child.agent) &&
            !waitingChildren.has(child.id),
        );
      if (children.length === 0) return;
      for (const child of children) waitingChildren.add(child.id);
      const message = [
        "Burst subagent(s) are still running:",
        ...children.map((child) => `  - \`${child.id}\` (${child.agent})`),
        "",
        "Do not end this turn while they run: call `burst_wait` to sleep and poll them. Burst Mode also holds the turn open with an `experimental.idle` wait on the pending children, and the parent wakes with each `<background-result>` when one reports.",
        "Inspect each child's exact error through its `subagent` sessionID before retrying, and do not launch a duplicate.",
        "Continue once the results arrive, or report the blocker if a child cannot finish.",
      ].join("\n");
      type WaitOutcome =
        | { kind: "reported"; child: BurstChild }
        | { kind: "failed"; child: BurstChild; detail: string }
        | { kind: "timeout" };
      const report = Promise.race(
        children.map(async (child): Promise<WaitOutcome> => {
          try {
            await ctx.session.wait({ sessionID: child.id });
            return { kind: "reported", child };
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            return { kind: "failed", child, detail: `Waiting on \`${child.id}\` (${child.agent}) failed: ${detail}` };
          }
        }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<WaitOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), BURST_CHILD_WAIT_TIMEOUT_MS);
      });
      try {
        const outcome = await Promise.race([report, timeout]);
        if (outcome.kind === "timeout") {
          for (const child of children) {
            await stopChild(child, "the main wait timed out");
          }
        } else if (outcome.kind === "failed") {
          await stopChild(outcome.child, "the child execution failed");
        }
        // The synthetic message names the children; relay what their
        // transcripts already record so the main agent does not have to guess.
        // A transcript that cannot be read is named too, and neither read
        // failure nor the synthetic call itself may break the hook.
        const errorLines: string[] = [];
        const hasProse: boolean[] = [];
        const targets = outcome.kind === "timeout" ? children : [outcome.child];
        for (const child of targets) {
          try {
            const transcript = await readBurstChildTranscript(ctx, child.id);
            hasProse.push(transcript.text.trim().length > 0);
            for (const failure of transcript.failures) {
              if (transcript.text.includes(failure.message)) continue;
              errorLines.push(`- \`${child.id}\` (${child.agent}) — ${failure.tool}: ${failure.message}`);
            }
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            errorLines.push(`Could not read transcript for \`${child.id}\` (${child.agent}): ${detail}`);
            hasProse.push(false);
          }
        }
        const reportedWithProse = outcome.kind === "reported" && hasProse.every(Boolean);
        // A reported child normally carried its report in the
        // `<background-result>` that woke the parent, so only a child that stopped
        // with an empty transcript (or a full timeout) needs the synthetic wake
        // with the reason below. A reported child whose report omitted a tool error
        // recorded in its transcript still needs that error relayed, so early return
        // only when every target has prose and no failure text is missing.
        if (reportedWithProse && errorLines.length === 0) return;
        // If the parent turn was ended while this wait was pending, do not
        // synthesize a resume that would restart it.
        if (stoppedParents.has(event.sessionID)) return;
        const observedErrors =
          errorLines.length > 0
            ? `Observed child errors:\n${errorLines.join("\n")}`
            : "No tool error is recorded in the child transcript(s); inspect the child session before retrying.";
        const reason = (() => {
          switch (outcome.kind) {
            case "timeout":
              return `The ${BURST_CHILD_WAIT_TIMEOUT_MS / 60_000}-minute wait timed out; its remaining child session(s) were interrupted.`;
            case "failed":
              return `${outcome.detail}\n\nThat failed child session was interrupted; inspect its session before retrying or relaunching it.`;
            case "reported":
              return reportedWithProse
                ? `\`${outcome.child.id}\` (${outcome.child.agent}) reported without relaying every error recorded in its transcript. Inspect its session before retrying.`
                : `\`${outcome.child.id}\` (${outcome.child.agent}) stopped without a final report. Inspect its session before retrying or relaunching it.`;
          }
        })();
        try {
          await ctx.session.synthetic({
            sessionID: event.sessionID,
            text: `${message}\n\n${reason}\n\n${observedErrors}`,
            description:
              outcome.kind === "reported"
                ? reportedWithProse
                  ? "Burst subagent report omitted errors"
                  : "Burst subagent stopped without a report"
                : outcome.kind === "timeout"
                  ? "Burst subagent wait timed out"
                  : "Burst subagent wait failed",
            resume: true,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          console.warn(`[Burst Mode] synthetic wake failed: ${detail}`);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        for (const child of children) waitingChildren.delete(child.id);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[Burst Mode] idle wait failed: ${detail}`);
    }
  });

  // A child may stop silently (crash, model error, a truncated final message)
  // and never post a background result. Idle fires for the child too, so the
  // hook reads the child's transcript and nudges it once to report its failures
  // in the exact shape the main agent expects. The nudge is idempotent per
  // child and the hook must never break the host.
  await ctx.session.hook("experimental.idle", async (event) => {
    try {
      const session = await ctx.session.get({ sessionID: event.sessionID });
      if (!session.parentID) return;
      if (!isBurstAgent(session.agent)) return;
      // A terminated or parent-ended child must never be revived by a nudge.
      if (stoppedChildren.has(session.id)) return;
      // A child that still owns a shell or subagent is waiting on work, not
      // stopped silently; its own notice will fire this hook again.
      if ((event.background ?? []).length > 0) return;
      if (nudgedChildren.has(session.id)) return;

      // Re-read through the shared helper: prose plus the tool failures in the
      // tail after the last user message. A read failure is not a stop signal,
      // so it is reported in the nudge instead of being swallowed.
      let report: string;
      let failures: BurstTranscriptFailure[];
      try {
        const transcript = await readBurstChildTranscript(ctx, session.id);
        report = transcript.text;
        failures = transcript.failures;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        nudgedChildren.add(session.id);
        try {
          await ctx.session.synthetic({
            sessionID: session.id,
            description: "Burst child report required",
            resume: true,
            text: [
              "Your last stop did not include a complete report. Do not end without one now.",
              "Rewrite your final message as:",
              "## Result — what you completed, what you could not, and the files or paths involved.",
              "## Errors — for every tool call that failed: the tool or command, the path, the exit code when the tool reported one, and the exact error text. Write \"None\" only if nothing failed. Never omit, summarize or paraphrase an error.",
              "## Next — exactly what the main agent must do next, or \"Nothing\".",
              "",
              "The child transcript could not be read, so no failure text is available from it: exact error",
              `- \`${detail}\``,
            ].join("\n"),
          });
        } catch (nudgeError) {
          const nudgeDetail = nudgeError instanceof Error ? nudgeError.message : String(nudgeError);
          console.warn(`[Burst Mode] child report nudge failed: ${nudgeDetail}`);
          // The child never received the nudge, so it must not stay excluded
          // from the next idle: let a later idle retry it.
          nudgedChildren.delete(session.id);
        }
        return;
      }
      const missingErrorText = failures.filter((failure) => !report.includes(failure.message));
      if (report.trim().length > 0 && missingErrorText.length === 0) return;

      nudgedChildren.add(session.id);
      const nudge = [
        "Your last stop did not include a complete report. Do not end without one now.",
        "Rewrite your final message as:",
        "## Result — what you completed, what you could not, and the files or paths involved.",
        "## Errors — for every tool call that failed: the tool or command, the path, the exit code when the tool reported one, and the exact error text. Write \"None\" only if nothing failed. Never omit, summarize or paraphrase an error.",
        "## Next — exactly what the main agent must do next, or \"Nothing\".",
      ];
      if (missingErrorText.length > 0) {
        nudge.push(
          "",
          "Failures observed in this turn:",
          ...missingErrorText.map((failure) => `- ${failure.tool}: ${failure.message}`),
        );
      }
      try {
        await ctx.session.synthetic({
          sessionID: session.id,
          description: "Burst child report required",
          resume: true,
          text: nudge.join("\n"),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[Burst Mode] child report nudge failed: ${detail}`);
        // The child never received the nudge, so it must not stay excluded
        // from the next idle: let a later idle retry it.
        nudgedChildren.delete(session.id);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[Burst Mode] child report nudge failed: ${detail}`);
    }
  });
}

/**
 * Register the per-request Burst note on its own. The entry point uses it when
 * Burst is configured but System One orchestration is disabled, so the agents
 * are available but the request is not classified. `rawBurst` supplies the
 * host's raw `burst` option so the note tracks a limit changed between turns.
 */
export async function registerBurstNote(
  ctx: BurstContext,
  config: BurstConfig,
  rawBurst?: () => unknown,
): Promise<void> {
  const isPrimarySession = createPrimarySessionResolver(ctx);
  await ctx.session.hook("context", async (event) => {
    if (rawBurst) refreshBurstMultiLimit(config, rawBurst());
    if (!(await isPrimarySession(event.sessionID))) return;
    event.system.push({ type: "text", text: buildBurstNote(config) });
  });
}
