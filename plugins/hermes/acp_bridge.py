"""Bind Cardinal's edit guardrail into Hermes' ACP edit-approval flow.

ACP binds an edit-approval requester in a ContextVar for each session. Hermes
has no plugin hook for that decision, but its public ``tool_request`` middleware
runs in the caller's context immediately before edit approval. Installing a
classifier-aware requester through the module's public setter keeps the guard
context-local and avoids rebinding Hermes functions at runtime.

The wrapper only narrows the host's prompt policy: safe proposals that also pass
Hermes' own sensitive-path policy are auto-approved; risky, dangerous, sensitive
or unavailable verdicts delegate to the original ACP requester so the editor
prompt stays in place. Non-ACP contexts have no bound requester and remain
untouched.
"""

from __future__ import annotations

import importlib
import threading
from typing import Any

_LOCK = threading.RLock()


def _verdict_for(runtime: Any, proposal: Any) -> Any:
    try:
        return runtime.evaluate_edit_proposal(proposal)
    except Exception:
        return None


def _load_edit_approval_module() -> Any:
    try:
        return importlib.import_module("acp_adapter.edit_approval")
    except Exception:
        return None


def install_acp_edit_guard(runtime: Any) -> bool:
    """Bind the guardrail requester in the current ACP context. Idempotent."""
    if runtime is None or not getattr(getattr(runtime, "config", None), "edit_guardrail", False):
        return False
    module = _load_edit_approval_module()
    if module is None:
        return False
    setter = getattr(module, "set_edit_approval_requester", None)
    resetter = getattr(module, "reset_edit_approval_requester", None)
    should_auto = getattr(module, "should_auto_approve_edit", None)
    if not callable(setter) or not callable(resetter):
        return False
    with _LOCK:
        holder: dict[str, Any] = {"runtime": runtime}

        def requester(proposal: Any) -> bool:
            verdict = _verdict_for(holder["runtime"], proposal)
            if verdict is not None and getattr(verdict, "auto_approve", False):
                try:
                    if callable(should_auto) and should_auto(proposal, "session", None):
                        return True
                except Exception:
                    pass
            original = holder.get("original")
            if callable(original):
                return bool(original(proposal))
            return False

        setattr(requester, "_cardinal_edit_guard", True)
        setattr(requester, "_cardinal_edit_guard_state", holder)
        token = setter(requester)
        previous = getattr(token, "old_value", None)
        if not callable(previous):
            resetter(token)
            return False
        if getattr(previous, "_cardinal_edit_guard", False):
            state = getattr(previous, "_cardinal_edit_guard_state", None)
            if isinstance(state, dict):
                state["runtime"] = runtime
            resetter(token)
            return True
        holder["original"] = previous
        return True
