import {
  CONFIDENCE_TOOL,
  HUMANIZE_TOOL,
  MEMORY_FORGET_TOOL,
  MEMORY_TOOL,
  SEMANTIC_SEARCH_TOOL,
  SHORT_TERM_PLAN_TOOL,
  SHORT_TERM_PROGRESS_TOOL,
  SHORT_TERM_REMINDER_TOOL,
  SKILL_TOOL,
  TASK_TYPE_TOOL,
  USER_MEMORY_FORGET_TOOL,
  USER_MEMORY_TOOL,
} from "./decision";

// `burst_wait` is the Burst Mode polling tool registered by burst.ts. It stays
// in the always-visible core so the poll loop never pays for a tool-search round
// trip; keep this literal in sync with `BURST_WAIT_TOOL` there.

// Obscura CLI/CDP tool names are registered by obscura.ts and must stay in
// sync with `OBSCURA_TOOL_NAMES`; kept in the always-visible core so they are
// always visible (MCP tools remain deferred automatically).

// Tool search replaces schema filtering with on-demand discovery. Every tool
// that is not part of the small always-visible core keeps its name but carries
// a one-token description stub and a deliberately non-empty placeholder input
// schema. The model asks `cardinal_tool_search` for a capability in natural
// language, receives the full description and JSON schema in the tool result,
// and the full definition is restored for the following model turns.
//
// The placeholder schema is not cosmetic. Some providers (notably the OpenAI
// Responses API) reject a function whose input schema has no properties, and a
// call with an empty argument object can arrive as undefined. Keeping one
// harmless property makes the definition valid while the tool is deferred; the
// execution guard in index.ts redirects any premature call back to the search
// tool.

export const TOOL_SEARCH_TOOL = "cardinal_tool_search";
export const TOOL_STUB_DESCRIPTION = "[d]";
export const TOOL_SEARCH_DEFAULT_LIMIT = 5;
export const TOOL_SEARCH_MAX_LIMIT = 20;
// Cap on the deferred tool names echoed for discovery. A large MCP catalog can
// hold hundreds of names; a preview keeps the help from dominating the tokens.
export const TOOL_SEARCH_NAME_PREVIEW = 20;

export interface ToolDefinition {
  description: string;
  input: Record<string, unknown>;
}

// The always-visible surface: the basic host tools the agent cannot work
// without, the cardinal workflow and memory tools that are referenced by the
// plugin's own notes, and the search tool itself. Everything else is deferred.
export const TOOL_SEARCH_CORE = new Set<string>([
  "read",
  "grep",
  "glob",
  "list",
  "edit",
  "write",
  "bash",
  "shell",
  "webfetch",
  "websearch",
  "todowrite",
  "todoread",
  "patch",
  "lsp",
  "execute",
  "search",
  "task",
  "subagent",
  "burst_wait",
  SKILL_TOOL,
  "question",
  CONFIDENCE_TOOL,
  TASK_TYPE_TOOL,
  TOOL_SEARCH_TOOL,
  SEMANTIC_SEARCH_TOOL,
  MEMORY_TOOL,
  MEMORY_FORGET_TOOL,
  USER_MEMORY_TOOL,
  USER_MEMORY_FORGET_TOOL,
  SHORT_TERM_REMINDER_TOOL,
  SHORT_TERM_PLAN_TOOL,
  SHORT_TERM_PROGRESS_TOOL,
  HUMANIZE_TOOL,
  "obscura_fetch",
  "obscura_scrape",
  "obscura_identity",
  "obscura_cdp",
  "obscura_cdp_command",
]);

interface CatalogEntry {
  name: string;
  description: string;
  input: Record<string, unknown>;
  nameLower: string;
  nameCompact: string;
  nameWords: Set<string>;
  descriptionWords: Set<string>;
  searchText: string;
}

interface SessionToolState {
  catalog: Map<string, CatalogEntry>;
  revealed: Set<string>;
}

export interface ToolSearchMatch {
  name: string;
  description: string;
  input: Record<string, unknown>;
  score: number;
  alreadyVisible: boolean;
}

export interface ToolSearchOutcome {
  query: string;
  total: number;
  deferred: number;
  matches: ToolSearchMatch[];
  availableNames: string[];
}

export interface ToolStubOutcome {
  total: number;
  stubbed: number;
  visible: number;
}

export function isCoreTool(name: string): boolean {
  return TOOL_SEARCH_CORE.has(name);
}

// A schema that is valid, non-empty, and obviously provisional. The optional
// property guarantees the provider receives a concrete parameter schema if the
// model ignores the stub; the execution guard then points it at the search tool
// instead of running it with placeholder arguments. It is optional on purpose:
// a required field would let the provider reject a call that omitted it before
// the guard can explain the real problem.
export function deferredInputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      _: { type: "string" },
    },
    additionalProperties: true,
  };
}

function asToolDefinition(value: unknown): ToolDefinition {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const description = typeof record.description === "string" ? record.description : "";
    const input =
      record.input && typeof record.input === "object"
        ? (record.input as Record<string, unknown>)
        : deferredInputSchema();
    return { description, input };
  }
  return { description: "", input: deferredInputSchema() };
}

function isStubDescription(description: string): boolean {
  return description.trim() === TOOL_STUB_DESCRIPTION;
}

const QUERY_STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "has",
  "have",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "me",
  "my",
  "no",
  "not",
  "of",
  "on",
  "or",
  "our",
  "so",
  "that",
  "the",
  "their",
  "then",
  "there",
  "these",
  "this",
  "to",
  "up",
  "us",
  "was",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "you",
  "your",
]);

function splitWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2 && !QUERY_STOPWORDS.has(word));
}

function normalizeQuery(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function stem(word: string): string {
  if (word.length <= 3) return word;
  let stemmed = word;
  if (stemmed.endsWith("ies") && stemmed.length >= 5) {
    stemmed = `${stemmed.slice(0, -3)}y`;
  } else {
    for (const suffix of ["ing", "ed", "es", "s"]) {
      if (stemmed.endsWith(suffix) && !stemmed.endsWith("ss") && stemmed.length - suffix.length >= 3) {
        stemmed = stemmed.slice(0, -suffix.length);
        break;
      }
    }
  }
  // Normalize the silent trailing `e` so create/created/creating and
  // file/files all meet on the same term.
  if (stemmed.length > 4 && stemmed.endsWith("e")) stemmed = stemmed.slice(0, -1);
  return stemmed;
}

function queryWords(text: string): string[] {
  return [...new Set(splitWords(text).map(stem))].slice(0, 24);
}

function wordSet(text: string): Set<string> {
  return new Set(splitWords(text).map(stem));
}

// Tool names come in several conventions (`worktree_create`, `create-worktree`,
// `mcp__worktree__create`), so an exact-name lookup compares a separator-free
// form. This makes "worktree_create" find the same tool the model just saw under
// a namespaced name.
function compactName(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function createCatalogEntry(name: string, definition: ToolDefinition): CatalogEntry {
  const description = definition.description.replace(/\s+/g, " ").trim();
  const schemaText = JSON.stringify(definition.input).slice(0, 6_000);
  return {
    name,
    description,
    input: definition.input,
    nameLower: name.toLowerCase(),
    nameCompact: compactName(name),
    nameWords: wordSet(name),
    descriptionWords: wordSet(description),
    searchText: `${name} ${description} ${schemaText}`.toLowerCase(),
  };
}

function scoreEntry(entry: CatalogEntry, query: string, terms: string[]): number {
  let score = 0;

  // A bare tool name (or a name copied with different separators) must win
  // outright, ahead of any semantic or lexical overlap.
  const queryCompact = compactName(query);
  if (queryCompact && entry.nameCompact === queryCompact) {
    score += 200;
  } else if (queryCompact.length >= 4 && entry.nameCompact.length >= 4 && entry.nameCompact.includes(queryCompact)) {
    score += 50;
  }
  if (entry.nameLower === query) score += 100;
  if (query.length >= 4 && entry.nameLower.length >= 4 && query.includes(entry.nameLower)) score += 40;
  if (entry.searchText.includes(query)) score += 12;

  for (const term of terms) {
    if (entry.nameWords.has(term)) {
      score += 24;
    } else if (term.length >= 4 && [...entry.nameWords].some((word) => word.startsWith(term))) {
      score += 12;
    } else if (entry.descriptionWords.has(term)) {
      score += 5;
    } else if (entry.searchText.includes(term)) {
      score += 1;
    }
  }
  return score;
}

// Per-session catalog and discovery state. The context hook rebuilds the
// catalog from each request's full definitions, preserves full entries when the
// host hands back an already-stubbed map, and replaces the deferred entries with
// the one-token stub before the request is sent.
export class ToolSearch {
  private readonly sessions = new Map<string, SessionToolState>();

  private state(sessionID: string): SessionToolState {
    let state = this.sessions.get(sessionID);
    if (!state) {
      state = { catalog: new Map(), revealed: new Set() };
      this.sessions.set(sessionID, state);
    }
    return state;
  }

  // Captures every definition and applies the visible/deferred split. Returns
  // counts for the caller's debug log.
  apply(sessionID: string, tools: Record<string, ToolDefinition>): ToolStubOutcome {
    const state = this.state(sessionID);
    const catalog = new Map<string, CatalogEntry>();
    let stubbed = 0;
    let visible = 0;

    for (const [name, raw] of Object.entries(tools ?? {})) {
      const definition = asToolDefinition(raw);
      const previous = state.catalog.get(name);
      const entry =
        isStubDescription(definition.description) && previous
          ? previous
          : createCatalogEntry(name, definition);
      catalog.set(name, entry);

      if (isCoreTool(name) || state.revealed.has(name)) {
        tools[name] = {
          ...raw,
          description: entry.description,
          input: entry.input,
        };
        visible++;
      } else {
        tools[name] = {
          ...raw,
          description: TOOL_STUB_DESCRIPTION,
          input: deferredInputSchema(),
        };
        stubbed++;
      }
    }

    state.catalog = catalog;
    for (const name of [...state.revealed]) {
      if (!catalog.has(name)) state.revealed.delete(name);
    }
    return { total: catalog.size, stubbed, visible };
  }

  isDeferred(sessionID: string, name: string): boolean {
    if (!sessionID || isCoreTool(name)) return false;
    const state = this.sessions.get(sessionID);
    return Boolean(state?.catalog.has(name) && !state.revealed.has(name));
  }

  search(sessionID: string, query: string, limit: number = TOOL_SEARCH_DEFAULT_LIMIT): ToolSearchOutcome {
    const state = this.state(sessionID);
    const text = normalizeQuery(query);
    const terms = queryWords(query);
    const entries = [...state.catalog.values()].filter((entry) => !isCoreTool(entry.name));
    const ranked = entries
      .map((entry) => ({ entry, score: text ? scoreEntry(entry, text, terms) : 0 }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));

    const boundedLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(TOOL_SEARCH_MAX_LIMIT, Math.round(limit)))
      : TOOL_SEARCH_DEFAULT_LIMIT;
    const selected = ranked.slice(0, boundedLimit);
    const matches: ToolSearchMatch[] = selected.map(({ entry, score }) => {
      const alreadyVisible = state.revealed.has(entry.name);
      state.revealed.add(entry.name);
      return {
        name: entry.name,
        description: entry.description,
        input: entry.input,
        score,
        alreadyVisible,
      };
    });

    // Revealed tools stay in the catalog, so a repeated lookup returns their
    // full definitions again and is marked as already visible rather than
    // pretending they vanished from the deferred set.
    const deferredEntries = entries.filter((entry) => !state.revealed.has(entry.name));
    return {
      query: query.trim(),
      total: state.catalog.size,
      deferred: deferredEntries.length,
      matches,
      availableNames: deferredEntries
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b)),
    };
  }
}

export function createToolSearch(): ToolSearch {
  return new ToolSearch();
}
