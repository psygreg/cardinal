"""Shared runtime for the Cardinal Hermes plugin (SDK and legacy entry points)."""

from __future__ import annotations

import copy
import json
import os
import re
import time
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from . import burst as burst_module
from . import enhancer
from . import humanizer
from .config import (
    PluginConfig,
    default_http_transport,
    load_plugin_config,
)
from .decision import (
    WORKFLOW_TASK_INSTRUCTIONS,
    WORKFLOW_TASK_LABELS,
    LoopDetector,
    ShellGuardrail,
    EditGuardrail,
    SystemOneClient,
    build_short_term_memory_note,
    check_confidence,
    classify_shell_local,
    classify_task_type,
    describe_confidence_assessment,
    extract_shell_command,
    format_task_type_result,
    normalize_result_text,
    short_term_memory_eligible,
)
from .embeddings import EmbeddingClient, SemanticSearchIndex
from .memory import (
    AnswerCache,
    ProjectMemory,
    ShortTermMemory,
    build_answer_cache_scope,
    extract_durable_facts,
    extract_short_term_findings,
)
from .search import (
    CORE_TOOL_NAMES,
    TOOL_SEARCH_TOOL,
    ToolSearch,
    apply_tool_deferral,
    format_tool_search_outcome,
)
from .user_memory import UserMemory

TASK_TOOL = "systemone_task_type"
CONFIDENCE_TOOL = "systemone_check_confidence"
PLAN_TOOL = "cardinal_plan"
PROGRESS_TOOL = "cardinal_progress"
REMINDER_TOOL = "cardinal_reminder"
REMEMBER_TOOL = "cardinal_remember"
FORGET_TOOL = "cardinal_forget"
REMEMBER_USER_TOOL = "cardinal_remember_user"
FORGET_USER_TOOL = "cardinal_forget_user"
SEMANTIC_SEARCH_TOOL = "semantic_search"
BURST_WAIT_TOOL = "burst_wait"
HUMANIZE_TOOL = humanizer.HUMANIZE_TOOL

MAIN_ONLY_TOOLS = frozenset(
    {
        TASK_TOOL,
        CONFIDENCE_TOOL,
        PLAN_TOOL,
        PROGRESS_TOOL,
        REMINDER_TOOL,
        REMEMBER_TOOL,
        FORGET_TOOL,
        REMEMBER_USER_TOOL,
        FORGET_USER_TOOL,
    }
)

PLUGIN_TOOL_NAMES = frozenset(
    {
        TASK_TOOL,
        CONFIDENCE_TOOL,
        PLAN_TOOL,
        PROGRESS_TOOL,
        REMINDER_TOOL,
        REMEMBER_TOOL,
        FORGET_TOOL,
        REMEMBER_USER_TOOL,
        FORGET_USER_TOOL,
        SEMANTIC_SEARCH_TOOL,
        TOOL_SEARCH_TOOL,
        BURST_WAIT_TOOL,
        HUMANIZE_TOOL,
    }
)


@dataclass
class ToolDecision:
    block: bool = False
    reason: str = ""
    request_approval: bool = False


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False)
    except (TypeError, ValueError):
        return str(value)


def _content_to_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, Mapping):
                if isinstance(item.get("text"), str):
                    parts.append(item["text"])
                elif isinstance(item.get("content"), str):
                    parts.append(item["content"])
        return "\n".join(parts)
    if isinstance(content, Mapping):
        for key in ("text", "content"):
            if isinstance(content.get(key), str):
                return content[key]
    return _text(content)


def request_messages(request: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    raw = request.get("messages")
    if isinstance(raw, list):
        return [item for item in raw if isinstance(item, Mapping)]
    return []


def request_texts(messages: Sequence[Mapping[str, Any]]) -> list[str]:
    return [_content_to_text(item.get("content")) for item in messages]


def last_user_text(messages: Sequence[Mapping[str, Any]]) -> str:
    for item in reversed(messages):
        if str(item.get("role", "")).lower() == "user":
            value = _content_to_text(item.get("content")).strip()
            if value:
                return value
    return ""


def _system_text(messages: Sequence[Mapping[str, Any]]) -> str:
    return "\n".join(
        _content_to_text(item.get("content"))
        for item in messages
        if str(item.get("role", "")).lower() == "system"
    )


def has_marker(messages: Sequence[Mapping[str, Any]], marker: str) -> bool:
    return any(marker in text for text in request_texts(messages))


def _norm_ws(text: str) -> str:
    return " ".join(str(text or "").split())


def _strip_bullet(line: str) -> str:
    return re.sub(r"^(?:[-*+]\s+|\d+[.)]\s+|#+\s+)", "", line).strip()


def _tool_descriptors(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    descriptors: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, Mapping):
            continue
        function = item.get("function")
        source = function if isinstance(function, Mapping) else item
        descriptors.append(
            {
                "name": str(source.get("name", "") or ""),
                "description": str(source.get("description", "") or ""),
            }
        )
    return descriptors


def _append_system_text(messages: list[dict[str, Any]], text: str) -> None:
    if not text:
        return
    for item in messages:
        if str(item.get("role", "")).lower() == "system":
            content = item.get("content")
            if isinstance(content, list):
                content.append({"type": "text", "text": "\n\n" + text})
            else:
                item["content"] = _content_to_text(content) + "\n\n" + text
            return
    messages.insert(0, {"role": "system", "content": text})


class CardinalRuntime:
    """Stateful coordinator shared by the Hermes SDK and legacy adapters."""

    def __init__(
        self,
        settings: object = None,
        *,
        env: Mapping[str, str] | None = None,
        cwd: str | Path | None = None,
        transport: Any = None,
        config: PluginConfig | None = None,
    ) -> None:
        self.config = config if config is not None else load_plugin_config(settings, env)
        self._transport = transport or default_http_transport
        self._base_cwd = Path(cwd).resolve() if cwd else Path.cwd()
        self._lock = threading.RLock()

        self.decision_client = (
            SystemOneClient(self.config.decision, transport=self._transport)
            if self.config.decision is not None
            else None
        )
        self.embedding_client = (
            EmbeddingClient(self.config.embeddings, transport=self._transport)
            if self.config.embeddings is not None
            else None
        )
        self.tool_search = ToolSearch(CORE_TOOL_NAMES | PLUGIN_TOOL_NAMES)
        self.loop_detector = LoopDetector()
        self.shell_guardrail = ShellGuardrail(self.decision_client)
        self.edit_guardrail = EditGuardrail(self.decision_client)
        self.burst = burst_module.BurstState(
            self.config.burst, fetcher_enabled=self._fetcher_enabled()
        )
        self.user_memory = UserMemory(self._user_memory_path(cwd))
        self.answer_cache = (
            AnswerCache(self.embedding_client, self.config.embeddings)
            if self.config.embeddings is not None
            and self.embedding_client is not None
            and self.config.embeddings.cache_enabled
            else None
        )

        self._cwds: dict[str, Path] = {}
        self._queries: dict[str, str] = {}
        self._requests: dict[str, str] = {}
        self._task_types: dict[str, str] = {}
        self._task_summaries: dict[str, str] = {}
        self._last_messages: dict[str, list[dict[str, Any]]] = {}
        self._last_results: dict[str, Any] = {}
        self._pending_warnings: dict[str, list[str]] = {}
        self._cache_scopes: dict[str, str] = {}
        self._final_failures: dict[str, int] = {}
        self._confidence_history: dict[str, list[str]] = {}
        self._tiny_active: dict[str, dict[str, Any]] = {}
        self._indexes: dict[str, SemanticSearchIndex] = {}
        self._short_term_cache: dict[str, ShortTermMemory] = {}

    def reconfigure(self, settings: object = None, *, env: Mapping[str, str] | None = None) -> None:
        """Reload configuration from host settings, keeping session state."""
        with self._lock:
            self.config = load_plugin_config(settings, env)
            self.decision_client = (
                SystemOneClient(self.config.decision, transport=self._transport)
                if self.config.decision is not None
                else None
            )
            self.embedding_client = (
                EmbeddingClient(self.config.embeddings, transport=self._transport)
                if self.config.embeddings is not None
                else None
            )
            self.tool_search = ToolSearch(CORE_TOOL_NAMES | PLUGIN_TOOL_NAMES)
            self.shell_guardrail = ShellGuardrail(self.decision_client)
            self.edit_guardrail = EditGuardrail(self.decision_client)
            self.burst = burst_module.BurstState(
                self.config.burst, fetcher_enabled=self._fetcher_enabled()
            )
            self.answer_cache = (
                AnswerCache(self.embedding_client, self.config.embeddings)
                if self.config.embeddings is not None
                and self.embedding_client is not None
                and self.config.embeddings.cache_enabled
                else None
            )
            self._indexes.clear()

    def _fetcher_enabled(self) -> bool:
        disabled = getattr(self.config, "disable_fetcher", None)
        if disabled is not None:
            return not bool(disabled)
        return True

    def _user_memory_path(self, cwd: str | Path | None = None) -> Path:
        override = os.environ.get("CARDINAL_USER_MEMORY_PATH", "").strip()
        if override:
            return Path(override).expanduser()
        config_home = os.environ.get("XDG_CONFIG_HOME", "").strip()
        base = Path(config_home).expanduser() if config_home else Path.home() / ".config"
        return base / "cardinal" / "USER_CARDINAL.md"

    # -- roots and helpers -------------------------------------------------
    def set_cwd(self, cwd: str | Path | None) -> None:
        if cwd:
            self._base_cwd = Path(cwd).resolve()

    def root_for(self, key: str, cwd: str | Path | None = None) -> Path:
        if cwd:
            path = Path(cwd).resolve()
            self._cwds[key] = path
            return path
        existing = self._cwds.get(key)
        if existing is not None:
            return existing
        self._cwds[key] = self._base_cwd
        return self._base_cwd

    def _embeddings_ready(self) -> bool:
        cfg = self.config.embeddings
        return self.embedding_client is not None and cfg is not None and bool(cfg.base_url.strip())

    def _memory_enabled(self) -> bool:
        return self._embeddings_ready() and bool(self.config.embeddings.memory_enabled)

    def _short_term_enabled(self) -> bool:
        if self.config.embeddings is None:
            return True
        return bool(self.config.embeddings.short_term_enabled)

    def _short_term(self, key: str, cwd: str | Path | None = None) -> ShortTermMemory:
        root = self.root_for(key, cwd)
        task_type = self._task_types.get(key) or "general"
        with self._lock:
            cached = self._short_term_cache.get(key)
            expected = root / ".ai" / "SHORTTERM.md"
            if cached is not None and cached.path == expected and cached.task_type == task_type:
                return cached
            memory = ShortTermMemory(root, key, task_type)
            self._short_term_cache[key] = memory
            return memory

    def _eligible_short_term(self, key: str) -> ShortTermMemory | None:
        if not self._short_term_enabled():
            return None
        task_type = self._task_types.get(key) or "general"
        if not short_term_memory_eligible(task_type):
            return None
        memory = self._short_term(key)
        if not memory.enabled:
            return None
        if not memory.path.is_file():
            return None
        return memory

    def _project_memory(self, key: str, cwd: str | Path | None = None) -> ProjectMemory:
        return ProjectMemory(self.root_for(key, cwd))

    def _search_index(self, key: str, cwd: str | Path | None = None) -> SemanticSearchIndex | None:
        if not self._memory_enabled() or self.config.embeddings is None:
            return None
        if not self.config.embeddings.search_enabled:
            return None
        root = self.root_for(key, cwd)
        index = self._indexes.get(str(root))
        if index is None:
            index = SemanticSearchIndex(self.embedding_client, self.config.embeddings, root)
            self._indexes[str(root)] = index
        return index

    def _remember_query(self, key: str, query: str) -> None:
        text = (query or "").strip()
        if not text:
            return
        self._queries[key] = text
        self._requests[key] = text[:1200]

    def _tiny_for_request(self, key: str, request: Mapping[str, Any]) -> dict[str, Any] | None:
        if not self.config.tiny_enhancer:
            return None
        model = request.get("model")
        provider = request.get("provider")
        base_url = request.get("base_url") or request.get("baseUrl")
        locality = request.get("route_locality") or request.get("routeLocality")
        window = request.get("context_window") or request.get("contextWindow")
        try:
            active = enhancer.is_tiny_model(
                model if isinstance(model, str) else None,
                provider if isinstance(provider, str) else None,
                base_url if isinstance(base_url, str) else None,
                locality if isinstance(locality, str) else None,
                window if isinstance(window, int) and not isinstance(window, bool) else None,
            )
        except Exception:
            active = False
        if not active:
            self._tiny_active.pop(key, None)
            return None
        detected_window = (
            window
            if isinstance(window, int) and not isinstance(window, bool)
            else enhancer.detect_context_window(
                model if isinstance(model, str) else None,
                provider if isinstance(provider, str) else None,
            )
        )
        task_type = self._task_types.get(key)
        if task_type == "document-review":
            kind = "docs"
        elif task_type == "code-review":
            kind = "code"
        else:
            kind = enhancer.route_task_kind(task_type or self._queries.get(key, ""))
        info = {
            "model": model,
            "provider": provider,
            "context_window": detected_window,
            "kind": kind,
        }
        self._tiny_active[key] = info
        return info

    # -- lifecycle ---------------------------------------------------------
    def on_session_started(self, key: str, cwd: str | Path | None = None) -> None:
        self.root_for(key, cwd)

    def on_session_closed(self, key: str) -> None:
        with self._lock:
            self.tool_search.forget_session(key)
            self.loop_detector.reset(key)
            self.burst.forget_advertised(key)
            for name in (
                "_pending_warnings",
                "_last_messages",
                "_cache_scopes",
                "_queries",
                "_requests",
                "_task_types",
                "_task_summaries",
                "_short_term_cache",
                "_final_failures",
                "_confidence_history",
                "_last_results",
                "_tiny_active",
            ):
                mapping = getattr(self, name)
                if isinstance(mapping, dict):
                    mapping.pop(key, None)

    def on_session_reset(self, key: str, new_key: str | None = None) -> None:
        self.on_session_closed(key)
        if new_key:
            self.on_session_started(new_key)

    def prompt_opened(self, key: str, text: str) -> None:
        self._remember_query(key, text)

    def on_subagent_started(
        self,
        key: str,
        child_session_id: str,
        *,
        parent_session_id: str | None = None,
        child_goal: str = "",
        child_role: str = "",
        description: str = "",
    ) -> None:
        parent = str(parent_session_id or key)
        try:
            self.burst.record_started(
                session_id=parent,
                parent_session_id=parent,
                child_session_id=str(child_session_id),
                child_goal=child_goal,
                child_role=child_role,
                description=description,
            )
        except Exception:
            pass

    def on_subagent_stopped(
        self,
        key: str,
        child_session_id: str,
        *,
        parent_session_id: str | None = None,
        child_summary: Any = None,
        child_status: str = "",
        duration_ms: int = 0,
    ) -> None:
        try:
            self.burst.record_finished(
                child_session_id=str(child_session_id),
                child_summary=child_summary,
                child_status=child_status,
                duration_ms=duration_ms,
            )
        except Exception:
            pass

    # -- context and request rewriting ------------------------------------
    def _agent_docs_text(self, root: Path) -> str:
        mode = self.config.agent_docs
        if mode == "off":
            return ""
        candidates = [root / "AGENTS.md", root / ".ai" / "AGENTS.md", root / ".ai" / "ARCHITECTURE.md"]
        pieces: list[str] = []
        budget = 7000
        used = 0
        for path in candidates:
            if not path.is_file():
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="replace").strip()
            except OSError:
                continue
            if not text or any(text in piece for piece in pieces):
                continue
            room = max(400, budget - used)
            chunk = f"## {path.relative_to(root)}\n{text[:room]}"
            pieces.append(chunk)
            used += len(chunk)
            if used >= budget * 0.9:
                break
        if not pieces:
            return ""
        return "[Repository agent guidance]\n" + "\n\n".join(pieces)

    def _task_context_text(self, key: str) -> str:
        task_type = self._task_types.get(key)
        if task_type is None:
            label = "General"
            instructions = WORKFLOW_TASK_INSTRUCTIONS["general"]
            text = f"[Cardinal task workflow: {label}]\n{instructions}"
            if self.decision_client is not None:
                text = (
                    f"[Cardinal task workflow] Classify this conversation once with {TASK_TOOL} "
                    "(one concise sentence summary) so the matching workflow instructions can be applied.\n"
                    + text
                )
            return text
        label = WORKFLOW_TASK_LABELS.get(task_type, "General")
        instructions = WORKFLOW_TASK_INSTRUCTIONS.get(task_type, WORKFLOW_TASK_INSTRUCTIONS["general"])
        return f"[Cardinal task workflow: {label}]\n{instructions}"

    def _humanization_text(self, key: str) -> str:
        if not self.config.humanizer:
            return ""
        return humanizer.humanization_note_for(
            self._task_types.get(key),
            self._queries.get(key, ""),
            self.config.humanizer_voice,
        )

    def _short_term_note(self, key: str) -> str:
        memory = self._eligible_short_term(key)
        if memory is None:
            return ""
        try:
            plan_summary = memory.plan_summary()
            no_goal = memory.no_goal_in_progress()
        except Exception:
            return ""
        note = build_short_term_memory_note(plan_summary, no_goal_in_progress=no_goal)
        return note

    def _burst_guidance_text(self, key: str) -> str:
        if not self.config.burst or not self.config.burst.enabled:
            return ""
        if self._task_types.get(key) not in {"code", "code-review", "document-review"}:
            return ""
        limit = self.burst.limit
        guidance = burst_module.burst_guidance(limit, self.burst.fetcher_enabled)
        try:
            self.burst.advertise(key)
        except Exception:
            pass
        return "[Burst Mode]\n" + guidance

    def _part_present(self, part: str, existing_text: str) -> bool:
        for marker in (
            "[Repository agent guidance]",
            "[Cardinal task workflow",
            "[Humanization",
            "[Short-term task memory]",
            "[User preference memory]",
            "[Burst Mode]",
            "[Project memory]",
            "[Project long-term memory]",
        ):
            if marker not in part:
                continue
            if marker in ("[Cardinal task workflow", "[Humanization"):
                signature = part[part.find(marker) :].splitlines()[0].strip()
                if signature and signature in existing_text:
                    return True
            elif marker in existing_text:
                return True
        return False

    def _context_for(
        self,
        key: str,
        *,
        include_reminder: bool = True,
        existing: Sequence[Mapping[str, Any]] | None = None,
    ) -> str:
        root = self.root_for(key)
        existing_text = "\n".join(request_texts(existing)) if existing else ""
        parts: list[str] = []
        docs = self._agent_docs_text(root)
        if docs:
            parts.append(docs)
        task = self._task_context_text(key)
        if task:
            parts.append(task)
        humanized = self._humanization_text(key)
        if humanized:
            parts.append(humanized)
        burst = self._burst_guidance_text(key)
        if burst:
            parts.append(burst)
        query = self._queries.get(key, "")
        if query and self._memory_enabled() and self.embedding_client is not None:
            try:
                project_note = self._project_memory(key).retrieve(self.embedding_client, query)
            except Exception:
                project_note = None
            if project_note:
                parts.append(project_note)
        if query and self.embedding_client is not None:
            try:
                user_note = self.user_memory.retrieve(self.embedding_client, query)
            except Exception:
                user_note = None
            if user_note:
                parts.append(user_note)
        if include_reminder:
            note = self._short_term_note(key)
            if note:
                parts.append(note)
        fresh = [
            part
            for part in parts
            if part
            and part.strip()
            and not (existing is not None and self._part_present(part, existing_text))
        ]
        return "\n\n".join(fresh)

    def before_turn(
        self,
        key: str,
        user_message: str = "",
        *,
        cwd: str | Path | None = None,
        messages: Sequence[Mapping[str, Any]] | None = None,
    ) -> str:
        self.root_for(key, cwd)
        if user_message:
            self._remember_query(key, user_message)
        if messages:
            self._last_messages[key] = [dict(m) for m in messages]
        return self._context_for(key, existing=messages)

    def _inject_pending_warnings(self, key: str, messages: list[dict[str, Any]]) -> None:
        warnings = self._pending_warnings.pop(key, [])
        if not warnings:
            return
        note = "[Loop detection]\n" + "\n".join(dict.fromkeys(warnings))
        _append_system_text(messages, note)

    def _apply_tiny(self, key: str, request: dict[str, Any], messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        info = self._tiny_for_request(key, request)
        if info is None:
            return messages
        kind = info["kind"]
        compact = bool(
            isinstance(info.get("context_window"), int) and info["context_window"] <= 16384
        )
        try:
            updated = enhancer.ensure_tiny_prompt(messages, kind, compact=compact)
        except Exception:
            updated = messages
        plan = enhancer.tiny_compaction_plan(info.get("context_window"))
        try:
            updated = enhancer.compact_request_messages(
                updated,
                plan,
                client=self.embedding_client,
                query=self._queries.get(key),
            )
        except Exception:
            pass
        return updated

    def rewrite_request(
        self,
        key: str,
        request: Mapping[str, Any],
        *,
        cwd: str | Path | None = None,
    ) -> dict[str, Any]:
        self.root_for(key, cwd)
        original = dict(request)
        rewritten = copy.deepcopy(original)
        try:
            return self._rewrite_impl(key, rewritten)
        except Exception:
            return copy.deepcopy(original)

    def _rewrite_impl(self, key: str, request: dict[str, Any]) -> dict[str, Any]:
        messages = request.get("messages")
        if isinstance(messages, list):
            messages = [m for m in messages if isinstance(m, dict)]
            request["messages"] = messages
            user = last_user_text(messages)
            if user:
                self._remember_query(key, user)
            self._last_messages[key] = copy.deepcopy(messages)

        if self.config.tool_search and isinstance(request.get("tools"), list):
            deferred, changed = apply_tool_deferral(request, self.tool_search, key)
            if changed:
                request = deferred
            messages = request.get("messages")

        messages = request.get("messages")
        if isinstance(messages, list):
            context = self._context_for(key, existing=messages)
            if context:
                _append_system_text(messages, context)
            self._inject_pending_warnings(key, messages)
            query = last_user_text(messages)
            if query and self.answer_cache is not None and self._embeddings_ready():
                provider = str(request.get("provider", "") or "")
                model = str(request.get("model", "") or "")
                tools = _tool_descriptors(request.get("tools"))
                sampling = {
                    key: request.get(key)
                    for key in ("max_tokens", "temperature", "top_p", "reasoning_effort")
                    if request.get(key) is not None
                }
                scope = build_answer_cache_scope(
                    provider=provider,
                    model=model,
                    system=_system_text(messages),
                    sampling=sampling,
                    tools=tools,
                )
                self._cache_scopes[key] = scope
                try:
                    cached = self.answer_cache.lookup(scope, query)
                except Exception:
                    cached = None
                if cached:
                    note = (
                        "[Answer cache hit] A previous session already answered this exact-scoped request. "
                        "Reuse it when accurate, otherwise recompute and explain what changed:\n"
                        + str(cached)[:4000]
                    )
                    _append_system_text(messages, note)
            messages = self._apply_tiny(key, request, messages)
            request["messages"] = messages
        return request

    def rewrite_middleware_request(
        self,
        key: str,
        request: Mapping[str, Any],
        *,
        provider: str = "",
        model: str = "",
        cwd: str | Path | None = None,
    ) -> dict[str, Any]:
        payload = dict(request)
        if provider and "provider" not in payload:
            payload["provider"] = provider
        if model and "model" not in payload:
            payload["model"] = model
        return self.rewrite_request(key, payload, cwd=cwd)

    # -- hooks -------------------------------------------------------------
    def evaluate_edit_proposal(self, proposal: Any) -> Any:
        """Classify an ACP edit proposal; None leaves host approval policy unchanged."""
        if not self.config.edit_guardrail or self.decision_client is None or self.edit_guardrail is None:
            return None
        tool_name = str(getattr(proposal, "tool_name", "") or "edit")
        raw_paths = getattr(proposal, "paths", None) or ()
        paths = [str(path) for path in raw_paths if str(path).strip()]
        if not paths:
            single = getattr(proposal, "path", "")
            if single:
                paths = [str(single)]
        if not paths:
            return None
        old_text = getattr(proposal, "old_text", None)
        new_text = getattr(proposal, "new_text", None)
        arguments = getattr(proposal, "arguments", None)
        if isinstance(arguments, Mapping) and isinstance(arguments.get("patch"), str):
            # V4A proposals carry the patch body in new_text; old_text is only the
            # pre-edit file and must not be diffed against the V4A syntax itself.
            old_text = None
            new_text = arguments["patch"]
        try:
            return self.edit_guardrail.analyze(
                tool_name=tool_name,
                paths=paths,
                old_text=old_text,
                new_text=new_text,
                arguments=dict(arguments) if isinstance(arguments, Mapping) else None,
            )
        except Exception:
            return None

    def before_tool_call(self, key: str, tool_name: str, args: Mapping[str, Any] | None = None) -> ToolDecision:
        payload = dict(args or {})
        try:
            child = self.burst.get_child(key)
        except Exception:
            child = None
        if child is not None and tool_name in MAIN_ONLY_TOOLS:
            return ToolDecision(
                True,
                f"[Burst delegation] Subagent sessions cannot call {tool_name}; only the parent session "
                "owns the plan, progress, reminder and confidence cycle. Report findings to the parent.",
            )
        if child is not None and tool_name in {"delegate_task", "task"}:
            return ToolDecision(
                True,
                "[Burst delegation] Subagent sessions cannot launch more subagents; finish the assigned "
                "scope and report back to the parent session.",
            )
        try:
            burst_decision = self.burst.check_tool_call(tool_name, payload, key)
        except Exception:
            burst_decision = None
        if burst_decision is not None and not burst_decision.allowed:
            return ToolDecision(
                True,
                str(burst_decision.message or burst_decision.reason or "[Burst delegation] Tool call refused."),
            )
        command = extract_shell_command(tool_name, payload)
        if command:
            local = classify_shell_local(command)
            try:
                verdict = self.shell_guardrail.check_with_local(command, local)
            except Exception:
                verdict = None
            if verdict is not None and verdict.blocked:
                return ToolDecision(
                    True,
                    f"[Shell guardrail] Blocked (risk {verdict.score:.2f}, {verdict.label}): {verdict.reason}",
                )
            if verdict is not None and verdict.score >= 0.3:
                return ToolDecision(
                    True,
                    f"[Shell guardrail] This command needs confirmation before running "
                    f"(risk {verdict.score:.2f}, {verdict.label}): {verdict.reason}",
                    request_approval=True,
                )
        return ToolDecision()

    def edit_tool_args(
        self, key: str, tool_name: str, args: Mapping[str, Any]
    ) -> tuple[dict[str, Any] | None, str | None]:
        try:
            return self.burst.edit_args(tool_name, dict(args or {}))
        except Exception:
            return None, None

    def run_tool_search(self, key: str, query: str, limit: int = 5) -> str:
        try:
            outcome = self.tool_search.search(key, query, limit)
        except Exception as exc:
            return f"Tool search failed: {exc}"
        return format_tool_search_outcome(outcome)

    def cardinal_humanize(
        self,
        key: str,
        payload: Mapping[str, Any] | None = None,
        *,
        cwd: str | Path | None = None,
    ) -> str:
        if not self.config.humanizer:
            return "[Humanization] Disabled by configuration (humanizer: false)."
        root = self.root_for(key, cwd)

        def read_file(raw_path: str) -> str:
            candidate = Path(raw_path).expanduser()
            if not candidate.is_absolute():
                candidate = root / candidate
            resolved = candidate.resolve()
            root_resolved = root.resolve()
            if resolved != root_resolved and root_resolved not in resolved.parents:
                raise ValueError("path must be inside the workspace")
            if not resolved.is_file():
                raise FileNotFoundError("path is not a readable file")
            if resolved.stat().st_size > humanizer.MAX_AUDIT_CHARS:
                raise ValueError(f"file exceeds {humanizer.MAX_AUDIT_CHARS} characters")
            return resolved.read_text(encoding="utf-8", errors="replace")

        try:
            return humanizer.humanize_request(
                dict(payload or {}),
                task_type=self._task_types.get(key),
                voice=self.config.humanizer_voice,
                read_file=read_file,
            )
        except Exception as exc:
            return f"[Humanization] Audit failed ({exc}); continue with your current approach."

    def on_tool_started(self, key: str, tool_name: str, args: Mapping[str, Any] | None = None) -> None:
        return None

    def on_tool_finished(
        self,
        key: str,
        tool_name: str,
        args: Mapping[str, Any] | None = None,
        result: Any = None,
        *,
        error: str | None = None,
    ) -> str:
        payload = dict(args or {})
        self._last_results[key] = result
        if error:
            return ""
        warning = ""
        try:
            if self.config.loop_detection != "off":
                warning = self.loop_detector.record(key, tool_name, payload, result) or ""
        except Exception:
            warning = ""
        if warning:
            self._pending_warnings.setdefault(key, []).append(warning)
        return warning

    def transform_tool_result(
        self, key: str, tool_name: str, args: Mapping[str, Any] | None = None, result: Any = None
    ) -> str | None:
        if not self.config.tiny_enhancer or result is None:
            return None
        info = self._tiny_active.get(key)
        if info is None:
            return None
        if tool_name == TOOL_SEARCH_TOOL:
            return None
        try:
            if not enhancer.should_compress_tool_output(tool_name, args or {}):
                return None
        except Exception:
            return None
        text = normalize_result_text(result)
        if not text or len(text) <= 1800:
            return None
        try:
            compressed = enhancer.enhance_tool_result(
                tool_name,
                args or {},
                text,
                max_chars=1800,
                query=self._queries.get(key),
                client=self.embedding_client if self._embeddings_ready() else None,
            )
        except Exception:
            return None
        if not compressed or compressed == text:
            return None
        if isinstance(result, str):
            return compressed
        return compressed

    def after_model_output(self, key: str, response_text: str) -> str | None:
        if self.answer_cache is not None and response_text:
            scope = self._cache_scopes.get(key, "")
            query = self._last_queries_for_cache(key)
            if scope and query:
                try:
                    self.answer_cache.store(scope, query, response_text)
                except Exception:
                    pass
        return None

    def _last_queries_for_cache(self, key: str) -> str:
        messages = self._last_messages.get(key) or []
        return last_user_text(messages) or self._queries.get(key, "")

    def after_turn(
        self,
        key: str,
        messages: Sequence[Mapping[str, Any]] | None = None,
        *,
        reason: str = "",
    ) -> None:
        payload = [dict(m) for m in messages] if messages else list(self._last_messages.get(key, []))
        if not payload:
            return
        if not any(str(m.get("role", "")).lower() == "assistant" for m in payload):
            return
        memory = self._project_memory(key)
        if self._memory_enabled() and memory.enabled:
            try:
                memory.capture(
                    self.embedding_client,
                    payload,
                    session_id=key,
                )
            except Exception:
                pass
        short_term = self._eligible_short_term(key)
        if short_term is not None:
            try:
                candidates = extract_short_term_findings(payload)
                if candidates:
                    short_term.add_findings(
                        candidates,
                        client=self.embedding_client if self._memory_enabled() else None,
                    )
            except Exception:
                pass

    def on_compaction(self, key: str, messages: Sequence[Mapping[str, Any]] | None = None) -> list[dict[str, Any]]:
        payload = (
            [dict(m) for m in messages]
            if messages is not None
            else list(self._last_messages.get(key, []))
        )
        if not payload:
            return payload
        short_term = self._eligible_short_term(key)
        if short_term is not None:
            try:
                candidates = extract_short_term_findings(payload)
                if candidates:
                    short_term.add_findings(
                        candidates,
                        client=self.embedding_client if self._memory_enabled() else None,
                    )
            except Exception:
                pass
        info = self._tiny_active.get(key)
        if info is not None:
            try:
                plan = enhancer.tiny_compaction_plan(info.get("context_window"))
                return enhancer.compact_request_messages(
                    payload,
                    plan,
                    client=self.embedding_client if self._embeddings_ready() else None,
                    query=self._queries.get(key),
                )
            except Exception:
                return payload
        return payload

    def on_skill_changed(self, action: str, skill_name: str, **_: Any) -> None:
        return None

    # -- tools -------------------------------------------------------------
    def systemone_task_type(self, key: str, summary: str = "", cwd: str | Path | None = None) -> str:
        existing = self._task_types.get(key)
        clean = (summary or "").strip()
        if clean:
            self._requests[key] = clean[:1200]
            self._queries.setdefault(key, clean)
        if existing is not None and not clean:
            return format_task_type_result(existing, confidence=0.0, already=True)
        if self.decision_client is None:
            return "System One is not configured; task classification is unavailable."
        if not clean:
            clean = self._requests.get(key, "").strip()
        if not clean:
            return "A short summary of the task is required."
        try:
            result = classify_task_type(self.decision_client, clean)
        except Exception as exc:
            return f"Task classification failed: {exc}"
        if result is None:
            return "Task classification was unavailable; continuing with the general workflow."
        self._task_types[key] = result.task_type
        self._task_summaries[key] = clean[:1200]
        self._short_term_cache.pop(key, None)
        if self._short_term_enabled() and short_term_memory_eligible(result.task_type):
            memory = self._short_term(key)
            if memory.enabled:
                try:
                    memory.ensure_file()
                except Exception:
                    pass
        return format_task_type_result(result.task_type, confidence=result.confidence, already=False)

    def _plan_goals_from_text(self, text: str) -> list[str]:
        goals: list[str] = []
        for raw in str(text or "").splitlines():
            line = raw.strip()
            if not line:
                continue
            line = _strip_bullet(line)
            if not line or len(line) < 3:
                continue
            for prefix in ("plan:", "draft:", "final:", "result:"):
                if line.lower().startswith(prefix):
                    line = line[len(prefix):].strip()
                    break
            if not line:
                continue
            if line not in goals:
                goals.append(line[:240])
        if not goals and str(text or "").strip():
            goals.append(str(text).strip()[:240])
        return goals[:12]

    def _capture_plan_thought(self, key: str, thought: str) -> str | None:
        memory = self._eligible_short_term(key)
        if memory is None:
            return None
        goals = self._plan_goals_from_text(thought)
        if not goals:
            return None
        try:
            return memory.capture_draft_plan(goals)
        except Exception:
            return None

    def _confidence_note(self, assessment: Any, key: str, kind: str) -> str:
        message = describe_confidence_assessment(assessment, kind)
        if kind == "final":
            verdict = str(getattr(assessment, "verdict", ""))
            if verdict != "COMPLETE":
                failures = self._final_failures.get(key, 0) + 1
                self._final_failures[key] = failures
                if failures >= 2:
                    message += (
                        "\n\nThis final result failed verification twice. Ask the user with the `question` "
                        "tool exactly one question offering these two options: `Keep going` and "
                        "`Stop and summarize`. JSON template: "
                        '{"questions":[{"question":"The final result still needs work. Should I keep going or '
                        'stop and summarize?","header":"Confidence","options":[{"label":"Keep going",'
                        '"description":"Continue working and verify again."},{"label":"Stop and summarize",'
                        '"description":"Stop now and summarize what is done and what remains."}]}]}'
                    )
            else:
                self._final_failures[key] = 0
        return message

    def systemone_check_confidence(self, key: str, kind: str = "draft", thought: str = "") -> str:
        if self.decision_client is None:
            return "System One is not configured; confidence checking is unavailable."
        if kind not in {"plan", "draft", "final"}:
            return "kind must be plan, draft, or final."
        clean = (thought or "").strip()
        if not clean:
            return "A concrete partial result is required in thought."
        marker = f"{kind}:{_norm_ws(clean)}"
        if marker in self._confidence_history.get(key, []):
            return f"Confidence check skipped: this {kind} result was already checked."
        request_text = self._requests.get(key, "").strip() or "No explicit task context was provided."
        try:
            assessment = check_confidence(self.decision_client, kind, clean, request=request_text)
        except Exception as exc:
            return f"Confidence check failed: {exc}"
        if assessment is None:
            return "Confidence check was unavailable; continue and verify with tests."
        self._confidence_history.setdefault(key, []).append(marker)
        if kind == "plan":
            self._capture_plan_thought(key, clean)
        if kind == "final" and str(getattr(assessment, "verdict", "")) == "COMPLETE":
            self._final_failures[key] = 0
        return self._confidence_note(assessment, key, kind)

    def _short_term_allowed(self, key: str) -> bool:
        task_type = self._task_types.get(key)
        return task_type is None or short_term_memory_eligible(task_type)

    def cardinal_plan(self, key: str, goals: Sequence[str] | str | None = None) -> str:
        if not self._short_term_enabled():
            return "Short-term memory is disabled."
        if not self._short_term_allowed(key):
            return (
                "Short-term task memory is only used for general, documentation, document review, media, "
                "code, and code review tasks."
            )
        memory = self._short_term(key)
        if not memory.enabled:
            return "Short-term memory is unavailable because this project has no .ai/ directory."
        if isinstance(goals, str):
            goal_list = [g.strip() for g in goals.splitlines() if g.strip()]
        elif goals:
            goal_list = [str(g).strip() for g in goals if str(g).strip()]
        else:
            return "No goals were supplied."
        try:
            return memory.plan(goal_list)
        except Exception as exc:
            return f"Could not update .ai/SHORTTERM.md: {exc}"

    def cardinal_progress(self, key: str, goal: str | int | None = None, status: str = "") -> str:
        if not self._short_term_enabled():
            return "Short-term memory is disabled."
        if not self._short_term_allowed(key):
            return (
                "Short-term task memory is only used for general, documentation, document review, media, "
                "code, and code review tasks."
            )
        memory = self._short_term(key)
        if not memory.enabled:
            return "Short-term memory is unavailable because this project has no .ai/ directory."
        if goal is None or str(goal).strip() == "":
            return "Name the goal that changed state."
        if isinstance(goal, str) and goal.strip().isdigit():
            goal = int(goal.strip())
        normalized = str(status or "").strip().lower().replace("_", "-")
        aliases = {
            "started": "in-progress",
            "start": "in-progress",
            "doing": "in-progress",
            "active": "in-progress",
            "in-progress": "in-progress",
            "in progress": "in-progress",
            "finished": "done",
            "complete": "done",
            "completed": "done",
            "done": "done",
            "pending": "pending",
            "todo": "pending",
        }
        state = aliases.get(normalized)
        if state is None:
            return "status must be pending, in-progress, or done."
        try:
            return memory.progress(goal, state)
        except Exception as exc:
            return str(exc)

    def cardinal_reminder(self, key: str) -> str:
        if not self._short_term_enabled():
            return "Short-term memory is disabled."
        if not self._short_term_allowed(key):
            return (
                "Short-term task memory is only used for general, documentation, document review, media, "
                "code, and code review tasks."
            )
        memory = self._short_term(key)
        if not memory.enabled:
            return "Short-term memory is unavailable because this project has no .ai/ directory."
        if not memory.path.is_file():
            return "No .ai/SHORTTERM.md is active for this session."
        try:
            state = memory.load()
            note = build_short_term_memory_note(
                memory.plan_summary(), no_goal_in_progress=memory.no_goal_in_progress()
            )
            parts = [note]
            if state.goals:
                parts.append(memory.format_plan())
            if state.findings:
                findings = memory.format_findings()
                if findings:
                    parts.append(
                        "[Short-term task memory] Findings for .ai/SHORTTERM.md "
                        "(use cardinal_plan/cardinal_progress for the plan):\n" + findings
                    )
            return "\n\n".join(part for part in parts if part)
        except Exception as exc:
            return f"Could not read .ai/SHORTTERM.md: {exc}"

    def cardinal_remember(self, key: str, fact: str = "", cwd: str | Path | None = None) -> str:
        clean = (fact or "").strip()
        if not clean:
            return "No durable fact was supplied."
        if not self._memory_enabled() or self.embedding_client is None:
            return "Long-term project memory needs embeddings configured."
        memory = self._project_memory(key, cwd)
        if not memory.enabled:
            return "Project memory is disabled because this project has no .ai/ directory."
        prune = bool(self.config.embeddings and self.config.embeddings.memory_prune)
        try:
            result = memory.remember(self.embedding_client, clean, session_id=key, prune=prune)
        except Exception as exc:
            return f"Could not update .ai/LONGTERM.md: {exc}"
        if isinstance(result, dict):
            if result.get("error"):
                return f"Could not update .ai/LONGTERM.md: {result['error']}"
            if result.get("written"):
                return "Recorded in .ai/LONGTERM.md."
            if result.get("skipped"):
                return "That fact is already recorded in .ai/LONGTERM.md."
            return "Recorded in .ai/LONGTERM.md."
        return str(result or "Recorded in .ai/LONGTERM.md.")

    def cardinal_forget(self, key: str, query: str = "", cwd: str | Path | None = None) -> str:
        if not (query or "").strip():
            return "Describe the fact to forget."
        memory = self._project_memory(key, cwd)
        client = self.embedding_client if self._memory_enabled() else None
        try:
            result = memory.forget(client, query)
        except Exception as exc:
            return f"Could not update .ai/LONGTERM.md: {exc}"
        if isinstance(result, dict):
            removed = result.get("removed") or []
            if removed:
                return "Forgot: " + "; ".join(str(item)[:200] for item in removed)
            candidates = result.get("candidates") or []
            if candidates:
                return "Several facts match; clarify one of: " + "; ".join(
                    str(item)[:160] for item in candidates[:5]
                )
            if result.get("error"):
                return f"Could not update .ai/LONGTERM.md: {result['error']}"
            return "No matching fact was found in .ai/LONGTERM.md."
        return str(result or "No matching fact was found in .ai/LONGTERM.md.")

    def cardinal_remember_user(self, preference: str = "", cwd: str | Path | None = None) -> str:
        if cwd is not None:
            self.user_memory = UserMemory(self._user_memory_path(cwd))
        result = self.user_memory.remember(preference)
        if result.get("written"):
            return f"Saved to {self.user_memory.path}."
        if result.get("duplicate"):
            return "That preference is already recorded in USER_CARDINAL.md."
        if result.get("error"):
            return f"Could not update USER_CARDINAL.md: {result['error']}"
        return "No preference was supplied."

    def cardinal_forget_user(self, query: str = "", cwd: str | Path | None = None) -> str:
        if cwd is not None:
            self.user_memory = UserMemory(self._user_memory_path(cwd))
        result = self.user_memory.forget(query)
        removed = result.get("removed") or []
        if removed:
            return "Forgot user preference: " + "; ".join(str(item) for item in removed)
        candidates = result.get("candidates") or []
        if candidates:
            return "Several preferences match; clarify one of: " + "; ".join(str(item) for item in candidates)
        if result.get("error"):
            return f"Could not update USER_CARDINAL.md: {result['error']}"
        return "No matching user preference was found."

    def cardinal_semantic_search(
        self, key: str, query: str = "", path: str | None = None, cwd: str | Path | None = None
    ) -> str:
        if not (query or "").strip():
            return "A search query is required."
        index = self._search_index(key, cwd)
        if index is None:
            return "Semantic search is not configured or disabled."
        try:
            return index.search(query, path=path)
        except Exception as exc:
            return f"Semantic search failed: {exc}"

    def burst_wait(self, key: str, ids: Sequence[str] | str = (), timeout_s: float = 0.0) -> str:
        if isinstance(ids, str):
            wanted = [item for item in re.split(r"[\s,]+", ids.strip()) if item]
        else:
            wanted = [str(item) for item in ids]
        return self.burst.wait(wanted, timeout_s=max(0.0, float(timeout_s or 0.0)))

    # -- helpers -----------------------------------------------------------
    def compact_output(self, text: str, *, max_chars: int = 1800, query: str | None = None) -> str:
        return enhancer.compress_tool_output(
            text,
            max_chars=max_chars,
            query=query,
            client=self.embedding_client if self._embeddings_ready() else None,
        )

    def capture_facts(self, key: str, messages: Sequence[Mapping[str, Any]]) -> list[str]:
        if not self._memory_enabled() or self.embedding_client is None:
            return []
        if not self._project_memory(key).enabled:
            return []
        try:
            return extract_durable_facts(self.embedding_client, messages) or []
        except Exception:
            return []

    def shutdown(self) -> None:
        with self._lock:
            self._pending_warnings.clear()
            self._last_messages.clear()
            self._indexes.clear()
            self._short_term_cache.clear()
            self._tiny_active.clear()
