"""Cardinal plugin entry point: Hermes Python SDK first, legacy host fallback."""

import importlib
from pathlib import Path
from typing import Any, Mapping

from .compat import register_legacy
from .config import collect_settings_snapshot
from .runtime import CardinalRuntime, _content_to_text
from .tools import dispatch_tool

RUNTIME = CardinalRuntime()


def _resolve_domain(sdk: Any, name: str) -> Any:
    domain = getattr(sdk, name, None)
    if domain is not None:
        return domain
    try:
        hooks = importlib.import_module("hermes_sdk.hooks")
    except Exception:
        return None
    return getattr(hooks, name, None)


def _safe_cwd(ctx: Any) -> str | None:
    try:
        value = getattr(ctx, "cwd", None)
    except Exception:
        value = None
    if value:
        return str(value)
    session = getattr(ctx, "session", None)
    if session is None:
        return None
    try:
        value = session.cwd
    except Exception:
        return None
    return str(value) if value else None


def _hook_key(ctx: Any, event: Any) -> str:
    for name in ("session_id", "conversation_id", "session_key"):
        value = getattr(event, name, None)
        if value:
            return str(value)
    for name in ("session_id", "conversation_id", "session_key"):
        value = getattr(ctx, name, None)
        if value:
            return str(value)
    session = getattr(ctx, "session", None)
    if session is not None:
        for name in ("session_id", "key"):
            value = getattr(session, name, None)
            if value:
                return str(value)
    return ""


def _event_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (list, Mapping)):
        return _content_to_text(value)
    return str(value)


def _hook_args(event: Any) -> dict[str, Any]:
    args = getattr(event, "args", None)
    if isinstance(args, Mapping):
        return dict(args)
    return {}


def _target(domain: Any, path: str) -> Any:
    """Resolve a dotted hook target, tolerating flat alias names."""
    if domain is None:
        return None
    direct = getattr(domain, path, None)
    if direct is not None:
        return direct
    underscored = getattr(domain, path.replace(".", "_"), None)
    if underscored is not None:
        return underscored
    current = domain
    for part in path.split("."):
        current = getattr(current, part, None)
        if current is None:
            return None
    return current


def _on(plugin: Any, target: Any, **kwargs: Any) -> Any:
    """Register a hook callback without letting one missing target abort setup."""

    def decorate(fn: Any) -> Any:
        if target is None:
            return fn
        try:
            plugin.on(target, **kwargs)(fn)
            return fn
        except Exception:
            pass
        try:
            plugin.on(target)(fn)
        except Exception:
            pass
        return fn

    return decorate


def _make_models(sdk: Any) -> dict[str, type]:
    ToolParams = sdk.ToolParams
    from typing import List, Optional

    class TaskInput(ToolParams):
        summary: str

    class ConfidenceInput(ToolParams):
        kind: str
        thought: str

    class PlanInput(ToolParams):
        goals: List[str]

    class ProgressInput(ToolParams):
        goal: str
        status: str

    class RememberInput(ToolParams):
        fact: str

    class QueryInput(ToolParams):
        query: str

    class PreferenceInput(ToolParams):
        preference: str

    class SearchInput(ToolParams):
        query: str
        path: Optional[str] = None

    class ToolSearchInput(ToolParams):
        query: str
        limit: int = 5

    class HumanizeInput(ToolParams):
        mode: str = "audit"
        medium: str = "auto"
        text: Optional[str] = None
        path: Optional[str] = None
        original: Optional[str] = None
        genre: Optional[str] = None
        preset: Optional[str] = None
        include_quoted: bool = False

    class BurstWaitInput(ToolParams):
        ids: str = ""
        timeout_s: float = 30.0

    return {
        "TaskInput": TaskInput,
        "ConfidenceInput": ConfidenceInput,
        "PlanInput": PlanInput,
        "ProgressInput": ProgressInput,
        "RememberInput": RememberInput,
        "QueryInput": QueryInput,
        "PreferenceInput": PreferenceInput,
        "SearchInput": SearchInput,
        "ToolSearchInput": ToolSearchInput,
        "HumanizeInput": HumanizeInput,
        "BurstWaitInput": BurstWaitInput,
    }


def build_sdk_plugin(sdk: Any, runtime: CardinalRuntime) -> Any:
    """Build and register the Hermes SDK plugin object."""
    Plugin = sdk.Plugin
    plugin = Plugin()
    models = _make_models(sdk)
    TaskInput = models["TaskInput"]
    ConfidenceInput = models["ConfidenceInput"]
    PlanInput = models["PlanInput"]
    ProgressInput = models["ProgressInput"]
    RememberInput = models["RememberInput"]
    QueryInput = models["QueryInput"]
    PreferenceInput = models["PreferenceInput"]
    SearchInput = models["SearchInput"]
    ToolSearchInput = models["ToolSearchInput"]
    HumanizeInput = models["HumanizeInput"]
    BurstWaitInput = models["BurstWaitInput"]
    ToolCallType = getattr(sdk, "ToolCall", Any)
    decision_available = lambda: runtime.config.decision is not None
    embeddings_available = lambda: (
        runtime.config.embeddings is not None
        and bool(runtime.config.embeddings.base_url.strip())
    )
    burst_available = lambda: runtime.config.burst is not None and runtime.config.burst.enabled
    humanizer_available = lambda: runtime.config.humanizer

    @plugin.tool(toolset="cardinal", available=decision_available)
    def systemone_task_type(ctx: ToolCallType, params: TaskInput) -> str:
        """Classify the conversation once into information, general, documentation, document review, media, code, or code review."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(runtime, key, "systemone_task_type", {"summary": params.summary}, cwd=_safe_cwd(ctx))

    @plugin.tool(toolset="cardinal", available=decision_available)
    def systemone_check_confidence(ctx: ToolCallType, params: ConfidenceInput) -> str:
        """Verify plan, draft, or final work before continuing or finishing."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(
            runtime,
            key,
            "systemone_check_confidence",
            {"kind": params.kind, "thought": params.thought},
            cwd=_safe_cwd(ctx),
        )

    @plugin.tool(toolset="cardinal")
    def cardinal_plan(ctx: ToolCallType, params: PlanInput) -> str:
        """Record the approved goal plan in .ai/SHORTTERM.md."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(runtime, key, "cardinal_plan", {"goals": params.goals}, cwd=_safe_cwd(ctx))

    @plugin.tool(toolset="cardinal")
    def cardinal_progress(ctx: ToolCallType, params: ProgressInput) -> str:
        """Mark one short-term goal pending, in-progress, or done."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(
            runtime,
            key,
            "cardinal_progress",
            {"goal": params.goal, "status": params.status},
            cwd=_safe_cwd(ctx),
        )

    @plugin.tool(toolset="cardinal")
    def cardinal_reminder(ctx: ToolCallType) -> str:
        """Re-read .ai/SHORTTERM.md to recover plan, goal progress and findings."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(runtime, key, "cardinal_reminder", {}, cwd=_safe_cwd(ctx))

    @plugin.tool(toolset="cardinal", available=embeddings_available)
    def cardinal_remember(ctx: ToolCallType, params: RememberInput) -> str:
        """Record a durable project fact in .ai/LONGTERM.md."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(runtime, key, "cardinal_remember", {"fact": params.fact}, cwd=_safe_cwd(ctx))

    @plugin.tool(toolset="cardinal", available=embeddings_available)
    def cardinal_forget(ctx: ToolCallType, params: QueryInput) -> str:
        """Remove a durable project fact from .ai/LONGTERM.md."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(runtime, key, "cardinal_forget", {"query": params.query}, cwd=_safe_cwd(ctx))

    @plugin.tool(toolset="cardinal")
    def cardinal_remember_user(ctx: ToolCallType, params: PreferenceInput) -> str:
        """Record a standing repository-agnostic user preference."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(
            runtime, key, "cardinal_remember_user", {"preference": params.preference}, cwd=_safe_cwd(ctx)
        )

    @plugin.tool(toolset="cardinal")
    def cardinal_forget_user(ctx: ToolCallType, params: QueryInput) -> str:
        """Remove a standing user preference."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(runtime, key, "cardinal_forget_user", {"query": params.query}, cwd=_safe_cwd(ctx))

    @plugin.tool(toolset="cardinal", available=embeddings_available)
    def semantic_search(ctx: ToolCallType, params: SearchInput) -> str:
        """Rank workspace documents by semantic similarity and return path:line matches."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(
            runtime,
            key,
            "semantic_search",
            {"query": params.query, "path": params.path},
            cwd=_safe_cwd(ctx),
        )

    @plugin.tool(toolset="cardinal")
    def cardinal_tool_search(ctx: ToolCallType, params: ToolSearchInput) -> str:
        """Search deferred tools by intent and reveal matching full schemas."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(
            runtime, key, "cardinal_tool_search", {"query": params.query, "limit": params.limit}, cwd=_safe_cwd(ctx)
        )

    @plugin.tool(toolset="cardinal", available=humanizer_available)
    def cardinal_humanize(ctx: ToolCallType, params: HumanizeInput) -> str:
        """Audit writing or UI source for AI-slop tells, or return a writing, UI or media humanization guide."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(
            runtime,
            key,
            "cardinal_humanize",
            {
                "mode": params.mode,
                "medium": params.medium,
                "text": params.text,
                "path": params.path,
                "original": params.original,
                "genre": params.genre,
                "preset": params.preset,
                "include_quoted": params.include_quoted,
            },
            cwd=_safe_cwd(ctx),
        )

    @plugin.tool(toolset="cardinal", available=burst_available)
    def burst_wait(ctx: ToolCallType, params: BurstWaitInput) -> str:
        """Wait briefly for Burst subagents and summarize their state."""
        key = _hook_key(ctx, ctx)
        return dispatch_tool(
            runtime, key, "burst_wait", {"ids": params.ids, "timeout_s": params.timeout_s}, cwd=_safe_cwd(ctx)
        )

    skill_file = Path(__file__).resolve().parent / "skills" / "cardinal" / "SKILL.md"
    if hasattr(plugin, "skill") and skill_file.is_file():
        try:
            plugin.skill("cardinal", str(skill_file), "Cardinal workflow, memory and delegation guidance")
        except Exception:
            pass

    def _setup(setup_context: Any) -> None:
        services = getattr(setup_context, "services", None)
        settings_service = getattr(services, "settings", None)
        if settings_service is None or not callable(getattr(settings_service, "get", None)):
            return
        snapshot = collect_settings_snapshot(settings_service.get)
        try:
            runtime.reconfigure(snapshot)
        except Exception:
            pass

    for registrar in ("setup", "initializer"):
        method = getattr(plugin, registrar, None)
        if callable(method):
            try:
                method(_setup)
                break
            except Exception:
                continue

    model_domain = _resolve_domain(sdk, "model")
    turn_domain = _resolve_domain(sdk, "turn")
    session_domain = _resolve_domain(sdk, "session")
    tool_domain = _resolve_domain(sdk, "tool")
    subagent_domain = _resolve_domain(sdk, "subagent")
    skill_domain = _resolve_domain(sdk, "skill")
    terminal_domain = _resolve_domain(sdk, "terminal")

    if model_domain is not None:
        @_on(plugin, _target(model_domain, "output"), hold_stream=True)
        def on_model_output(ctx: Any, event: Any) -> str | None:
            key = _hook_key(ctx, event)
            replacement = runtime.after_model_output(key, getattr(event, "response_text", "") or "")
            if replacement is None:
                return None
            return replacement

    if turn_domain is not None:
        @_on(plugin, _target(turn_domain, "before_start"))
        def on_turn_before_start(ctx: Any, event: Any) -> Any:
            key = _hook_key(ctx, event)
            user_text = _event_text(getattr(event, "user_message", ""))
            history = getattr(event, "conversation_history", None)
            context = runtime.before_turn(
                key,
                user_text,
                cwd=_safe_cwd(ctx),
                messages=history if isinstance(history, list) else None,
            )
            if not context:
                return None
            return sdk.AddContext(context)

        @_on(plugin, _target(turn_domain, "end"))
        def on_turn_end(ctx: Any, event: Any) -> None:
            key = _hook_key(ctx, event)
            runtime.after_turn(key, reason=str(getattr(event, "reason", "") or ""))
            return None

    if session_domain is not None:
        @_on(plugin, _target(session_domain, "started"))
        def on_session_started(ctx: Any, event: Any) -> None:
            key = _hook_key(ctx, event)
            if key:
                runtime.on_session_started(key, _safe_cwd(ctx))
            return None

        @_on(plugin, _target(session_domain, "close"))
        def on_session_close(ctx: Any, event: Any) -> None:
            key = _hook_key(ctx, event)
            if key:
                runtime.on_session_closed(key)
            return None

        @_on(plugin, _target(session_domain, "reset"))
        def on_session_reset(ctx: Any, event: Any) -> None:
            old_key = str(getattr(event, "old_session_id", "") or _hook_key(ctx, event))
            new_key = str(getattr(event, "new_session_id", "") or "")
            runtime.on_session_reset(old_key, new_key or None)
            return None

        @_on(plugin, _target(session_domain, "prompt.opened"))
        def on_prompt_opened(ctx: Any, event: Any) -> None:
            key = _hook_key(ctx, event)
            prompt = getattr(event, "prompt", None)
            if prompt is not None and not isinstance(prompt, (str, list, Mapping)):
                prompt = getattr(prompt, "text", None) or getattr(prompt, "content", None)
            text = _event_text(
                prompt or getattr(event, "text", None) or getattr(event, "user_message", None)
            )
            if text:
                runtime.prompt_opened(key, text)
            return None

        @_on(plugin, _target(session_domain, "compacted"))
        def on_compacted(ctx: Any, event: Any) -> None:
            key = _hook_key(ctx, event)
            runtime.on_compaction(key, None)
            return None

    if skill_domain is not None:
        @_on(plugin, _target(skill_domain, "lifecycle"))
        def on_skill_lifecycle(ctx: Any, event: Any) -> None:
            runtime.on_skill_changed(
                str(getattr(event, "action", "") or ""),
                str(getattr(event, "skill_name", "") or ""),
            )
            return None

    if subagent_domain is not None:
        @_on(plugin, _target(subagent_domain, "started"))
        def on_subagent_started(ctx: Any, event: Any) -> None:
            parent = str(getattr(event, "parent_session_id", "") or _hook_key(ctx, event))
            child = str(getattr(event, "child_session_id", "") or getattr(event, "child_subagent_id", "") or "")
            runtime.on_subagent_started(
                parent,
                child,
                parent_session_id=parent,
                child_goal=str(getattr(event, "child_goal", "") or ""),
                child_role=str(getattr(event, "child_role", "") or ""),
            )
            return None

        @_on(plugin, _target(subagent_domain, "stopped"))
        def on_subagent_stopped(ctx: Any, event: Any) -> None:
            parent = str(getattr(event, "parent_session_id", "") or _hook_key(ctx, event))
            child = str(getattr(event, "child_session_id", "") or getattr(event, "child_subagent_id", "") or "")
            runtime.on_subagent_stopped(
                parent,
                child,
                parent_session_id=parent,
                child_summary=getattr(event, "child_summary", None),
                child_status=str(getattr(event, "child_status", "") or ""),
                duration_ms=int(getattr(event, "duration_ms", 0) or 0),
            )
            return None

    if tool_domain is not None:
        @_on(plugin, _target(tool_domain, "before_call"))
        def on_tool_before_call(ctx: Any, event: Any) -> Any:
            key = _hook_key(ctx, event)
            tool_name = str(getattr(event, "tool_name", "") or "")
            decision = runtime.before_tool_call(key, tool_name, _hook_args(event))
            if not decision.block:
                return None
            if decision.request_approval:
                return sdk.RequestApproval(message=decision.reason)
            return sdk.ToolBlock(decision.reason)

        @_on(plugin, _target(tool_domain, "edit_args"))
        def on_tool_edit_args(ctx: Any, event: Any) -> Any:
            key = _hook_key(ctx, event)
            tool_name = str(getattr(event, "tool_name", "") or "")
            original = _hook_args(event)
            updated, refusal = runtime.edit_tool_args(key, tool_name, original)
            if refusal:
                return None
            if updated is not None and updated != original:
                return sdk.ModifyArgs(updated)
            return None

        @_on(plugin, _target(tool_domain, "started"))
        def on_tool_started(ctx: Any, event: Any) -> None:
            key = _hook_key(ctx, event)
            runtime.on_tool_started(key, str(getattr(event, "tool_name", "") or ""), _hook_args(event))
            return None

        @_on(plugin, _target(tool_domain, "finished"))
        def on_tool_finished(ctx: Any, event: Any) -> None:
            key = _hook_key(ctx, event)
            runtime.on_tool_finished(
                key,
                str(getattr(event, "tool_name", "") or ""),
                _hook_args(event),
                getattr(event, "result", None),
                error=str(getattr(event, "error_message", "") or "") or None,
            )
            return None

        @_on(plugin, _target(tool_domain, "transform_result"))
        def on_tool_transform_result(ctx: Any, event: Any) -> Any:
            key = _hook_key(ctx, event)
            transformed = runtime.transform_tool_result(
                key,
                str(getattr(event, "tool_name", "") or ""),
                _hook_args(event),
                getattr(event, "result", None),
            )
            if transformed is None:
                return None
            return sdk.ReplaceResult(transformed)

    middleware_domain = _resolve_domain(sdk, "middleware")
    if middleware_domain is not None and hasattr(plugin, "middleware"):
        try:
            @plugin.middleware(_target(middleware_domain, "llm_request"))
            def on_llm_request(ctx: Any, request: Any) -> Any:
                nested = getattr(request, "request", None)
                if isinstance(nested, Mapping):
                    payload = dict(nested)
                elif isinstance(request, Mapping):
                    payload = dict(request)
                else:
                    payload = {}
                for name in (
                    "messages",
                    "tools",
                    "model",
                    "provider",
                    "base_url",
                    "route_locality",
                    "context_window",
                    "max_tokens",
                    "temperature",
                ):
                    if name not in payload and hasattr(request, name):
                        try:
                            value = getattr(request, name)
                        except Exception:
                            continue
                        if value is not None:
                            payload[name] = value
                session_id = str(getattr(request, "session_id", "") or "")
                key = session_id or _hook_key(ctx, request)
                original = dict(payload)
                updated = runtime.rewrite_middleware_request(
                    key,
                    payload,
                    provider=str(payload.get("provider", "") or ""),
                    model=str(payload.get("model", "") or ""),
                    cwd=_safe_cwd(ctx),
                )
                if updated != original:
                    try:
                        return sdk.ReplaceRequest(
                            updated, None, source="cardinal", reason="context", name="cardinal"
                        )
                    except TypeError:
                        try:
                            return sdk.ReplaceRequest(updated)
                        except Exception:
                            return None
                return None
        except Exception:
            pass
        try:
            @plugin.middleware(_target(middleware_domain, "tool_request"))
            def on_tool_request(*args: Any, **kwargs: Any) -> Any:
                try:
                    from .acp_bridge import install_acp_edit_guard

                    install_acp_edit_guard(runtime)
                except Exception:
                    pass
                return None
        except Exception:
            pass

    if terminal_domain is not None:
        @_on(plugin, _target(terminal_domain, "transform_output"))
        def on_terminal_output(ctx: Any, event: Any) -> Any:
            key = _hook_key(ctx, event)
            output = str(getattr(event, "output", "") or "")
            if key not in runtime._tiny_active or len(output) <= 1800:
                return None
            compressed = runtime.compact_output(
                output, max_chars=1800, query=runtime._queries.get(key)
            )
            if compressed == output:
                return None
            return sdk.ReplaceOutput(compressed)

    return plugin


try:  # pragma: no cover - depends on host SDK availability
    import hermes_sdk as _hermes_sdk
except Exception:  # pragma: no cover
    _hermes_sdk = None

if _hermes_sdk is not None:
    try:
        plugin = build_sdk_plugin(_hermes_sdk, RUNTIME)
    except Exception:
        plugin = None
else:
    plugin = None


def register(ctx: Any) -> Any:
    """Legacy Hermes plugin registration hook."""
    getter = getattr(ctx, "get_config", None)
    if callable(getter):
        try:
            snapshot = collect_settings_snapshot(getter)
            RUNTIME.reconfigure(snapshot)
        except Exception:
            pass
    return register_legacy(ctx, RUNTIME)
