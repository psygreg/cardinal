"""Burst Mode orchestration helpers for the Hermes plugin runtime.

Stdlib-only adapter: Hermes spawns children with ``delegate_task`` and collects
their reports with ``burst_wait``; this module holds the lightweight state and
guards that keep concurrent work isolated.
"""

from __future__ import annotations

import copy
import json
import re
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from .config import BurstConfig

EXPLORER = "burst-explore"
WORKER = "burst-worker"
FETCHER = "burst-fetcher"
DEFAULT_MULTI_LIMIT = 6
ROLE_NAMES = (EXPLORER, WORKER, FETCHER)

_MARKDOWN_PREFIX_RE = re.compile(r"^(?:(?:#{1,6}|>|\*\*|__|`)\s*|[-*+]\s+)+")
_PATH_SPLIT_RE = re.compile(r"\s+and\s+|,|\s+", re.IGNORECASE)
_QUOTE_CHARS = "`'\"“”‘’*_>"
_NO_FILE_TOKENS = frozenset({"", "none", "(none)", "n/a", "na", "nil", "null"})
_CONTRACT_HEADINGS = frozenset({"files", "example", "leave alone", "check"})
_SECTION_KINDS = ("files", "example", "leave alone", "check")
_END_SECTIONS = frozenset({"example", "leave alone", "check"})
_PATH_ARG_KEYS = ("path", "file_path", "filePath", "target")
_EDIT_TOOLS = frozenset(
    {"edit", "write", "edit_file", "write_file", "apply_patch", "patch"}
)
_PATCH_TOOLS = frozenset({"patch", "apply_patch"})
_READ_TOOLS = frozenset({"grep", "glob", "semantic_search"})

_STATUS_GROUPS = (
    (
        frozenset(
            {"success", "completed", "complete", "done", "succeeded", "reported", "ok"}
        ),
        "reported",
    ),
    (frozenset({"failed", "failure", "error", "exception", "errored"}), "failed"),
    (
        frozenset({"interrupted", "cancelled", "canceled", "stopped", "aborted"}),
        "stopped",
    ),
)


@dataclass
class BurstChild:
    """A single delegated child, identified by its Hermes session ID."""

    session_id: str
    description: str = ""
    role: str = ""
    goal: str = ""
    files: list[str] = field(default_factory=list)
    status: str = "running"
    report: str = ""
    error: str = ""
    last_activity: str = ""

    @property
    def terminal(self) -> bool:
        return self.status in {"reported", "failed", "stopped"}


@dataclass
class BurstDecision:
    """Result of inspecting a proposed tool call."""

    allowed: bool
    message: str = ""
    reason: str = ""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _section_kind(line: str) -> str:
    """Recognise ``Files:``/``Example:``/``Leave alone:``/``Check:`` headings."""
    stripped = _MARKDOWN_PREFIX_RE.sub("", str(line or "").strip()).strip().lower()
    for kind in _SECTION_KINDS:
        if stripped.startswith(kind + ":"):
            return kind
    return ""


def _section_body(line: str, kind: str) -> str:
    stripped = _MARKDOWN_PREFIX_RE.sub("", str(line or "").strip()).strip()
    match = re.match(re.escape(kind) + r"\s*:\s*", stripped, re.IGNORECASE)
    return stripped[match.end() :] if match else stripped


def _has_files_heading(text: str) -> bool:
    return any(_section_kind(line) == "files" for line in str(text or "").splitlines())


def _has_worker_contract(text: str) -> bool:
    kinds = {_section_kind(line) for line in str(text or "").splitlines()}
    return _CONTRACT_HEADINGS.issubset(kinds)


def detect_role(text: str) -> str:
    """Return a named Burst role when the text names one or declares Files."""
    value = str(text or "")
    lowered = value.lower()
    for role in ROLE_NAMES:
        if role in lowered:
            return role
    if _has_files_heading(value):
        return WORKER
    return ""


def path_key(p: str) -> str:
    """Canonical form used to compare owned paths."""
    value = str(p or "").strip().strip(_QUOTE_CHARS).strip()
    value = value.replace("\\", "/")
    while value.startswith("./"):
        value = value[2:]
    while "//" in value:
        value = value.replace("//", "/")
    return value.lower()


def _clean_path_token(token: str) -> str:
    value = _MARKDOWN_PREFIX_RE.sub("", str(token or "").strip()).strip()
    return value.strip(_QUOTE_CHARS).rstrip(".;:,)").strip(_QUOTE_CHARS)


def extract_files(text: str) -> list[str]:
    """Collect owned paths from ``Files:`` blocks, stopping at other headings."""
    found: list[str] = []
    seen: set[str] = set()
    in_files = False
    for raw_line in str(text or "").splitlines():
        if not raw_line.strip():
            if in_files:
                break
            continue
        kind = _section_kind(raw_line)
        if in_files and kind in _END_SECTIONS:
            break
        if kind == "files":
            in_files = True
            body = _section_body(raw_line, "files")
        elif in_files:
            if kind:
                break
            body = _MARKDOWN_PREFIX_RE.sub("", raw_line.strip()).strip()
        else:
            continue
        for chunk in _PATH_SPLIT_RE.split(body):
            token = _clean_path_token(chunk)
            if token.lower() in _NO_FILE_TOKENS:
                continue
            key = path_key(token)
            if not key or key in seen:
                continue
            seen.add(key)
            found.append(token)
    return found


def worker_contract_message(goal: str, files: Sequence[str] | None = None) -> str:
    """Short contract appended to every concrete burst-worker assignment."""
    owned = [str(item) for item in (files or []) if str(item).strip()]
    lines = [
        "You are a burst-worker. Stay inside this contract and finish locally.",
        f"Goal: {goal}" if goal else "Goal: (use the task goal supplied by the coordinator)",
    ]
    if owned:
        lines.append("Files:")
        lines.extend(f"- `{item}`" for item in owned)
        lines.append("Edit only the paths listed under Files:; leave every other path untouched.")
    else:
        lines.append(
            "Files: MISSING. Do not start generic work: reassign this task to a named "
            "burst-worker with concrete owned paths under Files: before delegating; "
            f"if no files are involved, relabel it {EXPLORER} for read-only work."
        )
    lines.extend(
        [
            "Example: follow the coordinator's example exactly; keep every edit minimal and local.",
            "Leave alone: all other files, tests and manifests unless explicitly listed under Files:.",
            "Check: report the exact verification command you ran and the expected result.",
            "No shell: never use shell, python heredocs, sed, python3 or tee to change files; use `edit` for existing files and `write` only for new files.",
            "Finish with a terse ## Result; on any failure report ## Errors with the exact tool call and error text, then stop and report instead of looping or retrying blindly.",
        ]
    )
    return "\n".join(lines)


def burst_guidance(limit: int | None, fetcher_enabled: bool = False) -> str:
    """Prompt block describing Burst delegation rules for Hermes coordinators."""
    roles = f"`{EXPLORER}`, `{WORKER}`"
    if fetcher_enabled:
        roles += f", `{FETCHER}`"
    lines: list[str] = []
    if limit is None:
        lines.append(
            "**Concurrency: no fixed cap.** Spawn as many independent children as help, "
            "but stop launching once the work is covered."
        )
    else:
        lines.append(
            f"**Concurrency: {limit}.** Keep at most {limit} Burst children live at once."
        )
    lines.extend(
        [
            f"In Hermes, `delegate_task` is the Burst Mode counterpart. Make every task's "
            f"`goal`/`context` name its role ({roles}); launch all independent assignments "
            "in the same turn so they run together.",
            "Prefer more, narrower subagents over fewer complex ones: one focused goal and a "
            "small owned path set per child beats one broad multi-purpose assignment.",
            "Split work by kind:",
            f"- Reads: `{EXPLORER}` is read-only; report findings with `path:line` references.",
            f"- Writes: `{WORKER}` edits only paths listed under `Files:`, with one live worker "
            "per owned path and disjoint path ownership between workers.",
        ]
    )
    if fetcher_enabled:
        lines.append(
            f"- Web: `{FETCHER}` fetches online sources when network research is actually needed."
        )
    lines.extend(
        [
            "After launching, call `burst_wait` with all returned sessionIDs verbatim in one "
            "call, and keep calling `burst_wait` until the reports arrive; read and review "
            "every child report before proceeding.",
            "The guard refuses `delegate_task` workers without `Files:`, launches that exceed "
            "the concurrency cap, and overlapping owned paths (between tasks or with a live worker).",
            "Keep only specific main-session edit corrections, named-file reads and single-file "
            "greps, and shell verification commands in the main session; delegate broad "
            "exploration and owned-file edits to Burst children.",
        ]
    )
    return "\n".join(lines)


def delegate_refusal(message: str) -> BurstDecision:
    """Wrap a delegation refusal in the standard Burst Mode prefix."""
    text = str(message)
    if not text.startswith("[Burst Mode]"):
        text = f"[Burst Mode] {text}"
    return BurstDecision(False, text, "delegate_refusal")


def _normalised_tasks(payload: Mapping[str, Any]) -> list[dict[str, Any]]:
    raw = payload.get("tasks")
    if isinstance(raw, list):
        tasks: list[dict[str, Any]] = []
        for index, item in enumerate(raw):
            if isinstance(item, Mapping) and not isinstance(item, dict):
                item = dict(item)
                raw[index] = item
            if isinstance(item, dict):
                tasks.append(item)
        return tasks
    if "goal" in payload:
        return [payload] if isinstance(payload, dict) else []
    return []


def _task_files(task: Mapping[str, Any]) -> list[str]:
    if str(task.get("role") or "") != WORKER:
        return []
    listed = task.get("files")
    if isinstance(listed, (list, tuple)):
        return [str(item) for item in listed if str(item).strip()]
    goal = str(task.get("goal") or "")
    context = task.get("context")
    context_text = context if isinstance(context, str) else ""
    return extract_files(context_text) or extract_files(goal)


def format_delegate_args(args: Mapping[str, Any]) -> tuple[dict[str, Any], str | None]:
    """Copy and normalise Hermes delegate_task arguments, enforcing worker Files."""
    normalized: dict[str, Any] = copy.deepcopy(dict(args))
    tasks = _normalised_tasks(normalized)
    for task in tasks:
        goal = str(task.get("goal") or "")
        context_value = task.get("context")
        context = (
            context_value
            if isinstance(context_value, str)
            else ("" if context_value is None else str(context_value))
        )
        role = str(task.get("role") or "").strip()
        if not role:
            role = detect_role(f"{goal} {context}")
        if not role and (_has_files_heading(context) or _has_files_heading(goal)):
            role = WORKER
        if role in ROLE_NAMES:
            task["role"] = role
        if role != WORKER:
            continue

        files = extract_files(context) or extract_files(goal)
        if not files:
            label = goal.strip()[:80] or "unnamed task"
            return normalized, (
                f"[Burst Mode] refused burst-worker delegation for '{label}': no owned "
                "paths were listed under Files:. Reassign this work to a named burst-worker "
                f"with a Files: heading listing concrete owned paths, or relabel it "
                f"{EXPLORER} for read-only exploration."
            )
        task["files"] = files
        if not _has_worker_contract(context):
            contract = worker_contract_message(goal, files)
            task["context"] = (
                context + "\n\n" + contract if context.strip() else contract
            )
    return normalized, None


class BurstState:
    """Thread-safe bookkeeping of advertised sessions and Burst children."""

    def __init__(self, config: BurstConfig | None, fetcher_enabled: bool = False):
        self._config = config
        self.fetcher_enabled = bool(fetcher_enabled)
        self._condition = threading.Condition(threading.RLock())
        self._children: dict[str, BurstChild] = {}
        self._advertised: set[str] = set()
        self._focus_session_id = ""

    @property
    def enabled(self) -> bool:
        if self._config is None:
            return False
        return bool(getattr(self._config, "enabled", True))

    @property
    def limit(self) -> int | None:
        if self._config is None:
            return None
        value = getattr(self._config, "multi_limit", None)
        return None if value is None else int(value)

    @property
    def strict(self) -> bool:
        if self._config is None:
            return False
        return str(getattr(self._config, "enforce", "strict")).lower() == "strict"

    @property
    def writes_guard(self) -> bool:
        if self._config is None:
            return False
        return str(getattr(self._config, "enforce", "strict")).lower() in {
            "strict",
            "writes",
        }

    def advertise(self, session_id: str) -> None:
        with self._condition:
            self._advertised.add(str(session_id))
            self._focus_session_id = str(session_id)

    def is_advertised(self, session_id: str) -> bool:
        with self._condition:
            return str(session_id) in self._advertised

    def forget_advertised(self, session_id: str) -> None:
        with self._condition:
            self._advertised.discard(str(session_id))
            if self._focus_session_id == str(session_id):
                self._focus_session_id = ""

    def record_started(
        self,
        *,
        session_id: str = "",
        parent_session_id: str = "",
        child_session_id: str,
        child_goal: str = "",
        child_role: str = "",
        description: str = "",
    ) -> None:
        key = str(child_session_id or session_id or "").strip()
        if not key:
            return
        goal = str(child_goal or "")
        role = str(child_role or detect_role(goal))
        extracted = extract_files(goal)
        with self._condition:
            child = self._children.get(key)
            if child is None:
                child = BurstChild(session_id=key)
                self._children[key] = child
            child.description = str(description or "") or child.description
            child.role = role or child.role
            child.goal = goal or child.goal
            child.files = extracted or child.files
            child.status = "running"
            child.report = ""
            child.error = ""
            child.last_activity = _now()
            self._condition.notify_all()

    def record_finished(
        self,
        *,
        child_session_id: str,
        child_summary: Any = None,
        child_status: str = "",
        duration_ms: int = 0,
    ) -> None:
        del duration_ms  # kept for API compatibility; timing is informational only
        key = str(child_session_id or "").strip()
        if not key:
            return
        if isinstance(child_summary, str):
            report = child_summary
        elif isinstance(child_summary, (Mapping, list, tuple)):
            report = json.dumps(child_summary, ensure_ascii=False, default=str)
        elif child_summary is None:
            report = ""
        else:
            report = str(child_summary)
        raw_status = str(child_status or "").strip().lower()
        status = ""
        for statuses, mapped in _STATUS_GROUPS:
            if raw_status in statuses:
                status = mapped
                break
        if not status:
            status = "reported" if report.strip() else "failed"
        error = ""
        if status == "failed":
            error = report.strip() or raw_status or "Burst child finished without a report"
        with self._condition:
            child = self._children.get(key)
            if child is None:
                for candidate in self._children.values():
                    if candidate.session_id == key:
                        child = candidate
                        break
            if child is None:
                child = BurstChild(session_id=key)
                self._children[key] = child
            child.status = status
            child.report = report
            child.error = error
            child.last_activity = _now()
            self._condition.notify_all()

    def children(self) -> list[BurstChild]:
        with self._condition:
            return list(self._children.values())

    def live_children(self) -> list[BurstChild]:
        with self._condition:
            return [child for child in self._children.values() if not child.terminal]

    def get_child(self, session_id: str) -> BurstChild | None:
        with self._condition:
            return self._children.get(str(session_id))

    def live_files(self) -> dict[str, BurstChild]:
        with self._condition:
            owners: dict[str, BurstChild] = {}
            for child in self._children.values():
                if child.terminal:
                    continue
                for path in child.files:
                    owners[path_key(path)] = child
            return owners

    def _child_line(self, child: BurstChild) -> str:
        report = " ".join(child.report.split())[:4000]
        line = (
            f"- role={child.role or '-'} session={child.session_id} "
            f"status={child.status} last_activity={child.last_activity or '-'}"
        )
        if child.error:
            line += f" error={' '.join(child.error.split())[:400]}"
        if report:
            line += f" report={report}"
        return line

    def wait(self, ids: Sequence[str] = (), timeout_s: float = 30.0) -> str:
        """Block briefly for requested children to become terminal, then summarise."""
        try:
            budget = float(timeout_s)
        except (TypeError, ValueError):
            budget = 0.0
        budget = max(0.0, min(budget, 60.0))
        wanted = [str(item) for item in ids]
        deadline = time.monotonic() + budget
        with self._condition:
            while True:
                pending = [child for child in self._children.values() if not child.terminal]
                if wanted:
                    pending = [child for child in pending if child.session_id in wanted]
                remaining = deadline - time.monotonic()
                if not pending or remaining <= 0:
                    break
                self._condition.wait(remaining)
            if not self._children:
                return "No Burst children are being tracked."
            lines: list[str] = []
            if wanted:
                for session_id in wanted:
                    child = self._children.get(session_id)
                    if child is None:
                        lines.append(
                            f"- session={session_id} status=unknown "
                            "(not tracked by Burst State)"
                        )
                    else:
                        lines.append(self._child_line(child))
            else:
                lines.extend(self._child_line(child) for child in self._children.values())
            if not lines:
                lines.append("No Burst children matched the requested session IDs.")
            return "\n".join(lines)

    @staticmethod
    def _refuse(reason: str, message: str) -> BurstDecision:
        text = str(message)
        if not text.startswith("[Burst Mode]"):
            text = f"[Burst Mode] {text}"
        return BurstDecision(False, text, reason)

    def check_tool_call(
        self,
        tool_name: str,
        args: Mapping[str, Any],
        session_id: str,
        parent_session_id: str = "",
    ) -> BurstDecision:
        """Guard coordinator tool calls made in an advertised Burst session."""
        if not self.enabled:
            return BurstDecision(True)
        with self._condition:
            if session_id in self._children:
                return BurstDecision(True)
            advertised_here = self.is_advertised(session_id) or self.is_advertised(
                parent_session_id
            )
            if not advertised_here:
                return BurstDecision(True)
            if self.is_advertised(session_id):
                self._focus_session_id = str(session_id)
            elif parent_session_id:
                self._focus_session_id = str(parent_session_id)

        tool = str(tool_name or "").strip().lower()
        payload: dict[str, Any] = dict(args) if isinstance(args, Mapping) else {}

        if tool == "delegate_task":
            normalized, error = format_delegate_args(payload)
            if error:
                reason = "delegate_missing_files" if WORKER in error else "delegate_arguments"
                return self._refuse(reason, error)
            tasks = _normalised_tasks(normalized)
            live = self.live_children()
            active = len(live) + len(tasks)
            limit = self.limit
            if limit is not None and active > limit:
                live_ids = ", ".join(child.session_id for child in live) or "none"
                wait_target = " ".join(child.session_id for child in live)
                wait_hint = f" Call `burst_wait({wait_target})` first." if wait_target else ""
                return self._refuse(
                    "concurrency_limit",
                    f"refused delegate_task: concurrency limit {limit} would be exceeded "
                    f"({len(live)} live + {len(tasks)} new = {active}). Live sessions: "
                    f"{live_ids}.{wait_hint} Wait for their reports and prefer narrower "
                    "assignments before launching more.",
                )

            seen: dict[str, str] = {}
            for task in tasks:
                for path in _task_files(task):
                    key = path_key(path)
                    previous = seen.get(key)
                    if previous is not None:
                        return self._refuse(
                            "owned_path_overlap",
                            f"refused delegate_task: owned path '{path}' also appears as "
                            f"'{previous}' in another task. Split ownership so each "
                            f"{WORKER} has a distinct path under Files:, or sequence the "
                            "work in one worker.",
                        )
                    seen[key] = path

            owners = self.live_files()
            for key, path in seen.items():
                owner = owners.get(key)
                if owner is None:
                    continue
                wait_hint = (
                    f" Call `burst_wait('{owner.session_id}')` until it reports,"
                    if owner.session_id
                    else " Wait for that worker,"
                )
                return self._refuse(
                    "live_path_overlap",
                    f"refused delegate_task: path '{path}' is already owned by "
                    f"{WORKER} '{owner.session_id or '(unnamed)'}' "
                    f"(status {owner.status}).{wait_hint} or assign a different path.",
                )

        if tool in _PATCH_TOOLS and (self.strict or self.writes_guard):
            return self._refuse(
                "patch_main_session",
                f"refused {tool}: edits belong to {WORKER}, not the main session. Use "
                "delegate_task to assign a burst-worker with an explicit Files: ownership "
                "list, then call burst_wait for its report.",
            )

        if self.strict and tool in _READ_TOOLS:
            return self._refuse(
                "wide_read_main_session",
                f"refused {tool} in the main session: delegate broad discovery to "
                f"{EXPLORER} (read-only, report path:line). Keep only named-file reads "
                "and single-file greps here.",
            )

        if self.strict and tool == "task":
            return self._refuse(
                "legacy_task_tool",
                f"refused task: use Hermes delegate_task with goal/context naming a Burst "
                "role instead. Launch independent assignments in one turn, then call "
                "burst_wait with every returned sessionID verbatim.",
            )

        if tool in _EDIT_TOOLS:
            edited = ""
            for key in _PATH_ARG_KEYS:
                value = payload.get(key)
                if isinstance(value, str) and value.strip():
                    edited = value
                    break
            if edited:
                owner = self.live_files().get(path_key(edited))
                if owner is not None:
                    wait_hint = (
                        f" Call `burst_wait('{owner.session_id}')`"
                        if owner.session_id
                        else " Wait for the worker"
                    )
                    return self._refuse(
                        "edit_owned_path",
                        f"refused {tool}: '{edited}' is owned by {WORKER} "
                        f"'{owner.session_id or '(unnamed)'}' (status {owner.status})."
                        f"{wait_hint}, or assign the change to that worker; do not edit "
                        "owned paths from the main session.",
                    )

        return BurstDecision(True)

    def edit_args(
        self, tool_name: str, args: Mapping[str, Any]
    ) -> tuple[dict[str, Any] | None, str | None]:
        """Return rewritten delegate_task arguments, if this guard changed them."""
        if not self.enabled or str(tool_name or "").strip().lower() != "delegate_task":
            return None, None
        with self._condition:
            if not self._advertised:
                return None, None
        original: dict[str, Any] = dict(args) if isinstance(args, Mapping) else {}
        normalized, error = format_delegate_args(original)
        if error:
            return None, error
        if normalized == original:
            return None, None
        return normalized, None
