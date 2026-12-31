"""On-demand tool discovery for the Hermes Cardinal plugin."""

from __future__ import annotations

import copy
import json
import re
import threading
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from .config import TOOL_SEARCH_TOOL


DEFAULT_SEARCH_LIMIT = 5
MAX_SEARCH_LIMIT = 20

# `[d]` marks a deferred tool so the model discovers it through cardinal_tool_search.
STUB_DESCRIPTION = "[d]"
STUB_PARAMETERS: dict[str, Any] = {
    "type": "object",
    "properties": {
        "_": {
            "type": "string",
            "description": "Ignored placeholder argument; call cardinal_tool_search first.",
        }
    },
    "additionalProperties": True,
}

CORE_TOOL_NAMES: frozenset[str] = frozenset(
    {
        "read",
        "read_file",
        "grep",
        "search_files",
        "glob",
        "find_files",
        "list",
        "list_dir",
        "edit",
        "write",
        "patch",
        "bash",
        "shell",
        "terminal",
        "webfetch",
        "web_search",
        "websearch",
        "todo",
        "todo_write",
        "task",
        "delegate_task",
        "subagent",
        "question",
        "clarify",
        "memory",
        "skills_list",
        "skill_view",
        "skill_manage",
        "execute",
        "lsp",
        "inspect",
        "systemone_task_type",
        "systemone_check_confidence",
        "semantic_search",
        "cardinal_tool_search",
        "cardinal_remember",
        "cardinal_forget",
        "cardinal_reminder",
        "cardinal_plan",
        "cardinal_progress",
        "cardinal_humanize",
        "burst_wait",
        TOOL_SEARCH_TOOL,
    }
)

STOPWORDS: frozenset[str] = frozenset(
    {
        "the",
        "a",
        "an",
        "to",
        "of",
        "for",
        "and",
        "or",
        "in",
        "on",
        "with",
        "by",
        "from",
        "is",
        "are",
        "it",
        "this",
        "that",
        "as",
        "be",
        "can",
        "use",
        "using",
        "via",
        "into",
    }
)


@dataclass
class ToolDefinition:
    name: str
    description: str
    parameters: Mapping[str, Any]
    origin: str = ""


@dataclass
class ToolSearchMatch:
    name: str
    description: str
    parameters: Mapping[str, Any]
    score: float
    already_visible: bool


@dataclass
class ToolSearchOutcome:
    query: str
    matches: list[ToolSearchMatch]
    deferred: list[str]
    catalog_size: int = 0


@dataclass(frozen=True)
class _CatalogEntry:
    name: str
    description: str
    parameters: Mapping[str, Any]
    name_lower: str
    name_compact: str
    name_words: frozenset[str]
    description_words: frozenset[str]
    search_text: str


@dataclass
class _SessionState:
    full: dict[str, ToolDefinition] = field(default_factory=dict)
    revealed: set[str] = field(default_factory=set)


def normalize_text(text: str) -> str:
    """Lowercase and collapse whitespace for deterministic comparisons."""
    return re.sub(r"\s+", " ", str(text or "")).strip().lower()


def stem_word(word: str) -> str:
    """Lightweight suffix stripping: plurals, -ing and -ed."""
    if len(word) <= 3:
        return word
    stemmed = word
    if word.endswith("ies") and len(word) >= 5:
        stemmed = word[:-3] + "y"
    else:
        for suffix in ("ing", "ed", "es", "s"):
            if (
                stemmed.endswith(suffix)
                and not stemmed.endswith("ss")
                and len(stemmed) - len(suffix) >= 3
            ):
                stemmed = stemmed[: -len(suffix)]
                break
    if len(stemmed) > 4 and stemmed.endswith("e"):
        stemmed = stemmed[:-1]
    return stemmed


def tokenize_name(text: str) -> list[str]:
    """Split mixed-case and separated identifiers into meaningful words."""
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", str(text or ""))
    return [
        word
        for word in re.findall(r"[a-z0-9]+", spaced.lower())
        if len(word) >= 2 and word not in STOPWORDS
    ]


def _stemmed_tokens(text: str) -> tuple[str, ...]:
    seen: set[str] = set()
    result: list[str] = []
    for word in tokenize_name(text):
        token = stem_word(word)
        if token not in seen:
            seen.add(token)
            result.append(token)
    return tuple(result)


def _compact(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", str(text or "").lower())


def _clone_parameters(parameters: Mapping[str, Any]) -> Mapping[str, Any]:
    return copy.deepcopy(dict(parameters))


def _make_entry(name: str, definition: ToolDefinition) -> _CatalogEntry:
    description = normalize_text(definition.description)
    schema_text = json.dumps(
        definition.parameters, sort_keys=True, ensure_ascii=False, default=str
    )[:6_000]
    return _CatalogEntry(
        name=name,
        description=definition.description,
        parameters=_clone_parameters(definition.parameters),
        name_lower=name.lower(),
        name_compact=_compact(name),
        name_words=frozenset(_stemmed_tokens(name)),
        description_words=frozenset(_stemmed_tokens(description)),
        search_text=f"{name} {description} {schema_text}".lower(),
    )


def _score_entry(
    entry: _CatalogEntry, query: str, compact_query: str, terms: tuple[str, ...]
) -> float:
    score = 0.0
    if compact_query and entry.name_compact == compact_query:
        score += 200
    elif (
        len(compact_query) >= 4
        and len(entry.name_compact) >= 4
        and compact_query in entry.name_compact
    ):
        score += 50
    if entry.name_lower == query:
        score += 100
    if len(query) >= 4 and len(entry.name_lower) >= 4 and entry.name_lower in query:
        score += 40
    if query and query in entry.search_text:
        score += 12
    for term in terms:
        if term in entry.name_words:
            score += 24
        elif len(term) >= 4 and any(word.startswith(term) for word in entry.name_words):
            score += 12
        elif term in entry.description_words:
            score += 5
        elif term in entry.search_text:
            score += 1
    return round(score, 6)


class ToolSearch:
    """Tracks per-session tool catalogs and hides non-core schemas behind stubs."""

    def __init__(self, core_tools: Iterable[str] | None = None) -> None:
        self.core_tools: frozenset[str] = frozenset(CORE_TOOL_NAMES) | frozenset(
            core_tools or ()
        )
        self._sessions: dict[str, _SessionState] = {}
        self._lock = threading.RLock()

    def _state(self, session_id: str) -> _SessionState:
        state = self._sessions.get(session_id)
        if state is None:
            state = _SessionState()
            self._sessions[session_id] = state
        return state

    def apply(self, session_id: str, tools: Sequence[ToolDefinition]) -> list[ToolDefinition]:
        """Record full definitions and return stubs for deferred tools."""
        with self._lock:
            state = self._state(session_id)
            updated: dict[str, ToolDefinition] = {}
            for definition in tools:
                previous = state.full.get(definition.name)
                if definition.description.strip() == STUB_DESCRIPTION and previous is not None:
                    updated[definition.name] = previous
                else:
                    updated[definition.name] = ToolDefinition(
                        name=definition.name,
                        description=definition.description,
                        parameters=_clone_parameters(definition.parameters),
                        origin=definition.origin,
                    )
            for name, definition in state.full.items():
                updated.setdefault(name, definition)

            state.full = updated
            state.revealed.intersection_update(updated)

            result: list[ToolDefinition] = []
            for definition in tools:
                full = updated[definition.name]
                if definition.name in self.core_tools or definition.name in state.revealed:
                    result.append(
                        ToolDefinition(
                            name=definition.name,
                            description=full.description,
                            parameters=_clone_parameters(full.parameters),
                            origin=full.origin or definition.origin,
                        )
                    )
                else:
                    result.append(
                        ToolDefinition(
                            name=definition.name,
                            description=STUB_DESCRIPTION,
                            parameters=_clone_parameters(STUB_PARAMETERS),
                            origin=definition.origin,
                        )
                    )
            return result

    def search(
        self, session_id: str, query: str, limit: int = DEFAULT_SEARCH_LIMIT
    ) -> ToolSearchOutcome:
        """Rank deferred tools and reveal the best matches for this session."""
        with self._lock:
            state = self._state(session_id)
            try:
                bounded_limit = int(limit)
            except (TypeError, ValueError, OverflowError):
                bounded_limit = DEFAULT_SEARCH_LIMIT
            bounded_limit = max(1, min(MAX_SEARCH_LIMIT, bounded_limit))

            clean_query = str(query or "").strip() if not isinstance(query, str) else query.strip()
            normalized = normalize_text(clean_query)
            terms = _stemmed_tokens(clean_query)
            scored: list[tuple[float, _CatalogEntry]] = []
            if normalized:
                compact_query = _compact(normalized)
                for name, definition in state.full.items():
                    if name in self.core_tools:
                        continue
                    entry = _make_entry(name, definition)
                    score = _score_entry(entry, normalized, compact_query, terms)
                    if score > 0:
                        scored.append((score, entry))
            scored.sort(key=lambda item: (-item[0], item[1].name))

            matches: list[ToolSearchMatch] = []
            for score, entry in scored[:bounded_limit]:
                already_visible = entry.name in state.revealed
                state.revealed.add(entry.name)
                matches.append(
                    ToolSearchMatch(
                        name=entry.name,
                        description=entry.description,
                        parameters=_clone_parameters(entry.parameters),
                        score=score,
                        already_visible=already_visible,
                    )
                )

            deferred = sorted(
                name
                for name in state.full
                if name not in self.core_tools and name not in state.revealed
            )
            return ToolSearchOutcome(
                query=clean_query,
                matches=matches,
                deferred=deferred,
                catalog_size=len(state.full),
            )

    def is_deferred(self, session_id: str, tool_name: str) -> bool:
        with self._lock:
            state = self._sessions.get(session_id)
            return bool(
                state is not None
                and tool_name in state.full
                and tool_name not in self.core_tools
                and tool_name not in state.revealed
            )

    def should_redirect(self, session_id: str, tool_name: str) -> bool:
        return self.is_deferred(session_id, tool_name)

    def reveal(self, session_id: str, tool_name: str) -> None:
        with self._lock:
            state = self._state(session_id)
            if tool_name in state.full and tool_name not in self.core_tools:
                state.revealed.add(tool_name)

    def forget_session(self, session_id: str) -> None:
        with self._lock:
            self._sessions.pop(session_id, None)

    def reset(self) -> None:
        with self._lock:
            self._sessions.clear()

    def catalog_names(self, session_id: str) -> list[str]:
        with self._lock:
            return sorted(self._state(session_id).full)


def extract_request_tools(request: Mapping[str, Any]) -> list[ToolDefinition]:
    """Parse OpenAI-shaped and flat tool definitions from a request payload."""
    raw_tools = request.get("tools")
    if not isinstance(raw_tools, Sequence) or isinstance(raw_tools, (str, bytes, bytearray, Mapping)):
        return []

    definitions: list[ToolDefinition] = []
    for item in raw_tools:
        if not isinstance(item, Mapping):
            continue
        function = item.get("function")
        if isinstance(function, Mapping):
            name = function.get("name")
            description = function.get("description", "")
            parameters = function.get("parameters") or {}
        else:
            name = item.get("name")
            description = item.get("description", "")
            parameters = (
                item.get("input_schema")
                or item.get("parameters")
                or item.get("schema")
                or {}
            )
        if not isinstance(name, str) or not name:
            continue
        if not isinstance(description, str):
            description = ""
        if not isinstance(parameters, Mapping):
            parameters = {}
        definitions.append(
            ToolDefinition(name=name, description=description, parameters=parameters, origin="request")
        )
    return definitions


def apply_tool_deferral(
    request: Mapping[str, Any], tool_search: ToolSearch, session_id: str
) -> tuple[dict[str, Any], bool]:
    """Return a rewritten request when stub substitution changes tool schemas."""
    if "tools" not in request:
        return {}, False
    try:
        incoming = extract_request_tools(request)
        if not incoming:
            return {}, False
        transformed = tool_search.apply(session_id, incoming)
        changed = any(
            source.description != target.description
            or source.parameters != target.parameters
            for source, target in zip(incoming, transformed)
        )
        if not changed:
            return {}, False

        rewritten = copy.deepcopy(dict(request))
        rewritten_items = rewritten.get("tools")
        if not isinstance(rewritten_items, list):
            return {}, False
        by_name = {definition.name: definition for definition in transformed}
        for index, item in enumerate(rewritten_items):
            if index >= len(incoming) or not isinstance(item, dict):
                continue
            target = by_name.get(incoming[index].name)
            if target is None:
                continue
            function = item.get("function")
            parameters = _clone_parameters(target.parameters)
            if isinstance(function, dict):
                function["description"] = target.description
                function["parameters"] = parameters
            else:
                item["description"] = target.description
                if "input_schema" in item:
                    key = "input_schema"
                elif "parameters" in item:
                    key = "parameters"
                elif "schema" in item:
                    key = "schema"
                else:
                    key = "parameters"
                item[key] = parameters
        return rewritten, True
    except Exception:
        return {}, False


def _clip_names(names: Sequence[str]) -> str:
    joined = ", ".join(names)
    if len(joined) > 500:
        return joined[:497] + "..."
    return joined


def format_tool_search_outcome(outcome: ToolSearchOutcome) -> str:
    """Render a bounded, deterministic tool-search response."""
    query = outcome.query
    budget = 12_000
    deferred_note = ""
    if outcome.deferred:
        hint = " Try a broader query." if not outcome.matches else ""
        deferred_note = f" Deferred tools: {_clip_names(outcome.deferred)}.{hint}"

    if not outcome.matches:
        message = f"[Tool search] No deferred tools matched `{query}`.{deferred_note}"
        return message[:budget]

    lines = [f"[Tool search] Showing {len(outcome.matches)} of deferred tools for `{query}`."]
    length = len(lines[0])
    for match in outcome.matches:
        visibility = "already visible" if match.already_visible else "now revealed"
        schema = json.dumps(match.parameters, sort_keys=True, ensure_ascii=False, default=str)
        block = (
            f"### {match.name} ({visibility}, score {match.score:.2f})\n"
            f"{match.description}\n"
            f"Parameters: ```json\n{schema}\n```"
        )
        if length + len(block) + 1 > budget - len(deferred_note):
            break
        lines.append(block)
        length += len(block) + 1
    if deferred_note and length + len(deferred_note) + 1 <= budget:
        lines.append(deferred_note.strip())
    return "\n".join(lines)[:budget]
