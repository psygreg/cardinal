"""Legacy (non-SDK) Hermes host adapter for Cardinal."""

from __future__ import annotations

import inspect
from pathlib import Path
from typing import Any, Callable, Mapping

from .runtime import CardinalRuntime, _content_to_text
from .tools import TOOL_SPECS, dispatch_tool


def _session_key(source: Any) -> str:
    if source is None:
        return ""
    if isinstance(source, str):
        return source
    if isinstance(source, Mapping):
        for name in ("session_id", "sessionId", "session_key", "key"):
            value = source.get(name)
            if value:
                return str(value)
        return ""
    for name in ("session_id", "sessionId", "session_key", "key"):
        value = getattr(source, name, None)
        if value:
            return str(value)
    session = getattr(source, "session", None)
    if session is not None:
        return _session_key(session)
    return ""


def _cwd(source: Any) -> str | None:
    if source is None:
        return None
    if isinstance(source, Mapping):
        value = source.get("cwd") or source.get("working_directory")
        return str(value) if value else None
    for name in ("cwd", "working_directory"):
        value = getattr(source, name, None)
        if value:
            return str(value)
    session = getattr(source, "session", None)
    if session is not None:
        return _cwd(session)
    return None


def _tool_args_from_call(args: tuple[Any, ...], kwargs: Mapping[str, Any]) -> tuple[dict[str, Any], Any]:
    context = kwargs.get("context") or kwargs.get("ctx") or kwargs.get("tool_call") or kwargs.get("call")
    raw = kwargs.get("args") or kwargs.get("arguments")
    if raw is None:
        for item in args:
            if isinstance(item, Mapping) and raw is None:
                raw = item
            elif context is None and item is not None and not isinstance(item, Mapping):
                context = item
    if raw is None:
        raw = {}
    return dict(raw), context


def _as_mapping(value: Any) -> dict[str, Any]:
    if isinstance(value, Mapping):
        return dict(value)
    if value is None:
        return {}
    result: dict[str, Any] = {}
    if hasattr(value, "__dict__"):
        result.update({k: v for k, v in vars(value).items() if not k.startswith("_")})
    for name in (
        "session_id",
        "session_key",
        "cwd",
        "user_message",
        "prompt",
        "text",
        "messages",
        "conversation_history",
        "tool_name",
        "args",
        "result",
        "output",
        "response_text",
        "error",
        "error_message",
        "parent_session_id",
        "parent_turn_id",
        "parent_subagent_id",
        "child_session_id",
        "child_subagent_id",
        "child_goal",
        "child_role",
        "child_summary",
        "child_status",
        "tool_call_history",
        "duration_ms",
        "request",
        "model",
        "provider",
        "base_url",
        "route_locality",
        "context_window",
    ):
        if name not in result and hasattr(value, name):
            try:
                result[name] = getattr(value, name)
            except Exception:
                continue
    return result


def _hook_payload(args: tuple[Any, ...], kwargs: Mapping[str, Any]) -> tuple[Any, dict[str, Any]]:
    context = kwargs.get("context") or kwargs.get("ctx")
    data: dict[str, Any] = {}
    event = kwargs.get("event") or kwargs.get("payload")
    if event is not None:
        data.update(_as_mapping(event))
    for key, value in kwargs.items():
        if key in {"context", "ctx", "event", "payload", "callback"}:
            continue
        if key == "args" and isinstance(value, Mapping):
            data["_tool_args"] = dict(value)
        else:
            data.setdefault(key, value)
    for item in args:
        if isinstance(item, Mapping):
            data.update(item)
        elif context is None and not isinstance(item, str):
            if hasattr(item, "session_id"):
                context = item
                data.update(_as_mapping(item))
    if "tool_name" not in data and isinstance(data.get("name"), str):
        data["tool_name"] = data["name"]
    return context, data


def _data_session(context: Any, data: Mapping[str, Any]) -> str:
    return (
        str(data.get("session_id", "") or data.get("sessionId", "") or data.get("session_key", "") or "")
        or _session_key(context)
    )


def _data_cwd(context: Any, data: Mapping[str, Any]) -> str | None:
    value = data.get("cwd") or data.get("working_directory")
    return str(value) if value else _cwd(context)


def _data_tool_args(data: Mapping[str, Any]) -> dict[str, Any]:
    raw = data.get("_tool_args")
    if raw is None:
        raw = data.get("args") or data.get("arguments")
    return dict(raw) if isinstance(raw, Mapping) else {}


class LegacyAdapter:
    """Registers Cardinal on a legacy Hermes plugin context."""

    def __init__(self, ctx: Any, runtime: CardinalRuntime) -> None:
        self.ctx = ctx
        self.runtime = runtime
        self.tools: dict[str, Callable[..., Any]] = {}
        self.hooks: dict[str, Callable[..., Any]] = {}
        self.middleware: dict[str, Callable[..., Any]] = {}

    def _register_tool(self, spec: Any, handler: Callable[..., Any]) -> None:
        register = getattr(self.ctx, "register_tool", None)
        if not callable(register):
            return
        schema = spec.schema()
        attempts = (
            {
                "name": spec.name,
                "toolset": "cardinal",
                "schema": schema,
                "handler": handler,
            },
            {
                "name": spec.name,
                "toolset": "cardinal",
                "schema": schema,
                "handler": handler,
                "description": spec.description,
            },
            (spec.name, "cardinal", schema, handler),
            (schema, handler),
        )
        for attempt in attempts:
            try:
                if isinstance(attempt, Mapping):
                    register(**attempt)
                else:
                    register(*attempt)
                self.tools[spec.name] = handler
                return
            except TypeError as exc:
                try:
                    params = inspect.signature(register).parameters
                    accepts_kwargs = any(p.kind == p.VAR_KEYWORD for p in params.values())
                    if isinstance(attempt, Mapping) and not accepts_kwargs and not set(attempt) <= set(params):
                        continue
                except (TypeError, ValueError):
                    pass
                if isinstance(attempt, Mapping) and "description" not in attempt:
                    continue
                continue
            except Exception:
                return

    def _tool_callable(self, name: str) -> Callable[..., Any]:
        def handler(*args: Any, **kwargs: Any) -> str:
            payload, context = _tool_args_from_call(args, kwargs)
            key = _session_key(context)
            cwd = _cwd(context)
            return dispatch_tool(self.runtime, key, name, payload, cwd=cwd)

        handler.__name__ = f"cardinal_{name}"
        return handler

    def _register_hook(self, name: str, callback: Callable[..., Any]) -> None:
        register = getattr(self.ctx, "register_hook", None)
        if not callable(register):
            return
        try:
            register(name, callback)
        except TypeError:
            try:
                register(hook=name, callback=callback)
            except Exception:
                return
        except Exception:
            return
        self.hooks[name] = callback

    def _register_middleware(self, name: str, callback: Callable[..., Any]) -> None:
        for method in ("register_middleware", "register_model_middleware"):
            register = getattr(self.ctx, method, None)
            if callable(register):
                try:
                    register(name, callback)
                    self.middleware[name] = callback
                    return
                except TypeError:
                    try:
                        register(middleware=name, callback=callback)
                        self.middleware[name] = callback
                        return
                    except Exception:
                        return
                except Exception:
                    return

    def register(self) -> "LegacyAdapter":
        runtime = self.runtime
        for spec in TOOL_SPECS:
            self._register_tool(spec, self._tool_callable(spec.name))

        def on_session_start(*args: Any, **kwargs: Any) -> None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            if key:
                runtime.on_session_started(key, _data_cwd(context, data))

        def pre_llm_call(*args: Any, **kwargs: Any) -> str | None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            user = data.get("user_message") or data.get("prompt") or data.get("text") or ""
            if isinstance(user, (list, Mapping)):
                user = _content_to_text(user)
            history = data.get("conversation_history") or data.get("messages")
            messages = history if isinstance(history, list) else None
            context_text = runtime.before_turn(
                key, str(user or ""), cwd=_data_cwd(context, data), messages=messages
            )
            return context_text or None

        def pre_tool_call(*args: Any, **kwargs: Any) -> dict[str, Any] | None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            tool_name = str(data.get("tool_name", "") or "")
            tool_args = _data_tool_args(data)
            decision = runtime.before_tool_call(key, tool_name, tool_args)
            if decision.block:
                if decision.request_approval:
                    return {
                        "action": "approve",
                        "message": decision.reason,
                        "rule_key": f"cardinal:{tool_name}",
                    }
                return {"action": "block", "message": decision.reason}
            updated, refusal = runtime.edit_tool_args(key, tool_name, tool_args)
            if updated is not None and updated != tool_args:
                return {"action": "modify", "args": updated}
            return None

        def post_tool_call(*args: Any, **kwargs: Any) -> None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            tool_name = str(data.get("tool_name", "") or "")
            result = data.get("result", data.get("output"))
            error = data.get("error") or data.get("error_message")
            runtime.on_tool_finished(
                key,
                tool_name,
                _data_tool_args(data),
                result,
                error=str(error) if error else None,
            )

        def transform_tool_result(*args: Any, **kwargs: Any) -> str | None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            tool_name = str(data.get("tool_name", "") or "")
            result = data.get("result", data.get("output"))
            return runtime.transform_tool_result(key, tool_name, _data_tool_args(data), result)

        def transform_llm_output(*args: Any, **kwargs: Any) -> str | None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            text = data.get("response_text")
            if text is None:
                text = data.get("text") or data.get("output") or ""
            replacement = runtime.after_model_output(key, str(text or ""))
            return replacement or None

        def on_session_end(*args: Any, **kwargs: Any) -> None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            if key:
                runtime.after_turn(key)
                runtime.on_session_closed(key)

        def subagent_start(*args: Any, **kwargs: Any) -> None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            parent = str(data.get("parent_session_id", "") or key)
            child = str(data.get("child_session_id", "") or data.get("child_subagent_id", "") or "")
            runtime.on_subagent_started(
                parent,
                child,
                parent_session_id=parent,
                child_goal=str(data.get("child_goal", "") or ""),
                child_role=str(data.get("child_role", "") or ""),
            )

        def subagent_stop(*args: Any, **kwargs: Any) -> None:
            context, data = _hook_payload(args, kwargs)
            key = _data_session(context, data)
            parent = str(data.get("parent_session_id", "") or key)
            child = str(data.get("child_session_id", "") or data.get("child_subagent_id", "") or "")
            runtime.on_subagent_stopped(
                parent,
                child,
                parent_session_id=parent,
                child_summary=data.get("child_summary"),
                child_status=str(data.get("child_status", "") or ""),
                duration_ms=int(data.get("duration_ms", 0) or 0),
            )

        def llm_request_middleware(*args: Any, **kwargs: Any) -> Any:
            context, data = _hook_payload(args, kwargs)
            request = data.get("request")
            if request is None:
                request = {k: v for k, v in data.items() if k in {"messages", "tools", "model", "provider"}}
            if not isinstance(request, Mapping):
                return None
            key = _data_session(context, data)
            updated = runtime.rewrite_middleware_request(
                key,
                request,
                provider=str(data.get("provider", "") or ""),
                model=str(data.get("model", "") or ""),
                cwd=_data_cwd(context, data),
            )
            if updated != dict(request):
                return updated
            return None

        self._register_hook("on_session_start", on_session_start)
        self._register_hook("on_session_end", on_session_end)
        self._register_hook("pre_llm_call", pre_llm_call)
        self._register_hook("pre_tool_call", pre_tool_call)
        self._register_hook("post_tool_call", post_tool_call)
        self._register_hook("transform_tool_result", transform_tool_result)
        self._register_hook("transform_llm_output", transform_llm_output)
        self._register_hook("subagent_start", subagent_start)
        self._register_hook("subagent_stop", subagent_stop)

        def tool_request_middleware(*args: Any, **kwargs: Any) -> None:
            try:
                from .acp_bridge import install_acp_edit_guard

                install_acp_edit_guard(runtime)
            except Exception:
                pass
            return None

        self._register_middleware("tool_request", tool_request_middleware)
        self._register_middleware("llm_request", llm_request_middleware)

        register_skill = getattr(self.ctx, "register_skill", None)
        if callable(register_skill):
            skill_file = Path(__file__).resolve().parent / "skills" / "cardinal" / "SKILL.md"
            if skill_file.is_file():
                attempts = (
                    {"name": "cardinal", "path": str(skill_file), "description": "Cardinal workflow guidance"},
                    ("cardinal", str(skill_file)),
                    {"path": str(skill_file)},
                )
                for attempt in attempts:
                    try:
                        if isinstance(attempt, Mapping):
                            register_skill(**attempt)
                        else:
                            register_skill(*attempt)
                        break
                    except TypeError:
                        continue
                    except Exception:
                        break
        return self


def register_legacy(ctx: Any, runtime: CardinalRuntime | None = None) -> LegacyAdapter:
    active_runtime = runtime if runtime is not None else CardinalRuntime()
    return LegacyAdapter(ctx, active_runtime).register()
