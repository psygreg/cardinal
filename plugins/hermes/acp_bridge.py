"""Bridge Cardinal's edit guardrail into Hermes' ACP edit-approval flow.

ACP sessions ask the editor to approve every ``write_file`` / ``patch`` call.
Hermes exposes no plugin hook for that approval decision, so this module wraps
the two functions every ACP route goes through (in-process server and gateway):

* ``maybe_require_edit_approval`` — the per-tool pre-dispatch guard;
* ``should_auto_approve_edit`` — the policy check used for auto-approval and for
  the pre-approved diff event.

Both wrappers only narrow or widen the existing policy with a confident
decision-model verdict: safe edits are auto-approved, risky/dangerous edits
always fall back to the editor prompt, sensitive paths are never auto-approved,
and any classifier outage or missing module leaves Hermes' normal behavior
untouched. Import and patching are guarded so non-ACP hosts degrade to no-op.
"""

from __future__ import annotations

import importlib
import threading
from typing import Any

_LOCK = threading.RLock()


def _verdict_for(module: Any, proposal: Any) -> Any:
    runtime = getattr(module, "_cardinal_edit_guard_runtime", None)
    if runtime is None:
        return None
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
    """Install (or refresh) the ACP edit-approval wrappers. Idempotent."""
    module = _load_edit_approval_module()
    if module is None:
        return False
    required = ("should_auto_approve_edit", "maybe_require_edit_approval", "build_edit_proposal")
    if any(not callable(getattr(module, name, None)) for name in required):
        return False
    with _LOCK:
        setattr(module, "_cardinal_edit_guard_runtime", runtime)
        if getattr(module, "_cardinal_edit_guard_installed", False):
            return True
        original_should = module.should_auto_approve_edit
        original_maybe = module.maybe_require_edit_approval

        def should_auto_approve_edit(proposal: Any, policy: str, cwd: str | None = None) -> bool:
            verdict = _verdict_for(module, proposal)
            if verdict is not None:
                if getattr(verdict, "auto_approve", False):
                    # ``session`` returns False for sensitive paths regardless of policy.
                    try:
                        if not original_should(proposal, "session", cwd):
                            return False
                    except Exception:
                        return False
                    return True
                if getattr(verdict, "requires_approval", False):
                    return False
            return original_should(proposal, policy, cwd)

        def maybe_require_edit_approval(
            tool_name: str, arguments: dict[str, Any], task_id: str = "default"
        ) -> str | None:
            try:
                requester_var = getattr(module, "_EDIT_APPROVAL_REQUESTER", None)
                bound = requester_var is not None and requester_var.get() is not None
                if bound:
                    proposal = module.build_edit_proposal(tool_name, arguments, task_id)
                    if proposal is not None:
                        verdict = _verdict_for(module, proposal)
                        if verdict is not None and getattr(verdict, "auto_approve", False):
                            try:
                                if original_should(proposal, "session", None):
                                    return None
                            except Exception:
                                pass
            except Exception:
                pass
            return original_maybe(tool_name, arguments, task_id)

        setattr(module, "_cardinal_original_should_auto_approve_edit", original_should)
        setattr(module, "_cardinal_original_maybe_require_edit_approval", original_maybe)
        module.should_auto_approve_edit = should_auto_approve_edit
        module.maybe_require_edit_approval = maybe_require_edit_approval
        setattr(module, "_cardinal_edit_guard_installed", True)
        return True


def restore_acp_edit_guard() -> bool:
    """Restore the host functions captured by :func:`install_acp_edit_guard`."""
    module = _load_edit_approval_module()
    if module is None:
        return False
    with _LOCK:
        if not getattr(module, "_cardinal_edit_guard_installed", False):
            return False
        original_should = getattr(module, "_cardinal_original_should_auto_approve_edit", None)
        original_maybe = getattr(module, "_cardinal_original_maybe_require_edit_approval", None)
        if callable(original_should):
            module.should_auto_approve_edit = original_should
        if callable(original_maybe):
            module.maybe_require_edit_approval = original_maybe
        setattr(module, "_cardinal_edit_guard_installed", False)
        return True
