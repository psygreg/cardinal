"""Tool metadata and dispatch shared by SDK and legacy adapters."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

from .runtime import (
    BURST_WAIT_TOOL,
    CONFIDENCE_TOOL,
    FORGET_TOOL,
    FORGET_USER_TOOL,
    HUMANIZE_TOOL,
    PLAN_TOOL,
    PROGRESS_TOOL,
    REMEMBER_TOOL,
    REMEMBER_USER_TOOL,
    REMINDER_TOOL,
    SEMANTIC_SEARCH_TOOL,
    TASK_TOOL,
    TOOL_SEARCH_TOOL,
    CardinalRuntime,
)


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    parameters: dict[str, Any]
    kind: str = "default"

    def schema(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters,
        }


_OBJECT = {"type": "object", "additionalProperties": False, "properties": {}}


def _schema(properties: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {
        "type": "object",
        "additionalProperties": False,
        "properties": properties,
        "required": required,
    }


TOOL_SPECS: tuple[ToolSpec, ...] = (
    ToolSpec(
        name=TASK_TOOL,
        description=(
            "Classify the conversation once into one task workflow type "
            "(information, general, documentation, document review, media, code, or code review). "
            "Call once per conversation."
        ),
        parameters=_schema(
            {
                "summary": {
                    "type": "string",
                    "description": "One sentence summary of the user's request.",
                }
            },
            ["summary"],
        ),
        kind="decision",
    ),
    ToolSpec(
        name=CONFIDENCE_TOOL,
        description=(
            "Check whether the plan, draft work, or final result satisfies the user request. "
            "Call for plan, draft, and final stages when System One is configured."
        ),
        parameters=_schema(
            {
                "kind": {
                    "type": "string",
                    "enum": ["plan", "draft", "final"],
                    "description": "Stage being checked.",
                },
                "thought": {
                    "type": "string",
                    "description": "Concrete plan, partial work, or final result to evaluate.",
                },
            },
            ["kind", "thought"],
        ),
        kind="decision",
    ),
    ToolSpec(
        name=PLAN_TOOL,
        description=(
            "Record the approved goal plan in .ai/SHORTTERM.md for this session. "
            "Call once per approved plan change, with every goal listed."
        ),
        parameters=_schema(
            {
                "goals": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Ordered list of goals.",
                }
            },
            ["goals"],
        ),
    ),
    ToolSpec(
        name=PROGRESS_TOOL,
        description=(
            "Mark one short-term goal in progress or done immediately when it starts or finishes. "
            "Match the goal text recorded with cardinal_plan."
        ),
        parameters=_schema(
            {
                "goal": {"type": "string", "description": "Goal text or one-based goal number."},
                "status": {
                    "type": "string",
                    "enum": ["pending", "in-progress", "done"],
                    "description": "New goal status.",
                },
            },
            ["goal", "status"],
        ),
    ),
    ToolSpec(
        name=REMINDER_TOOL,
        description="Re-read .ai/SHORTTERM.md to recover the plan, goal progress and findings.",
        parameters=_schema({}, []),
    ),
    ToolSpec(
        name=REMEMBER_TOOL,
        description="Record a durable project fact in .ai/LONGTERM.md.",
        parameters=_schema(
            {"fact": {"type": "string", "description": "Durable project fact or decision."}},
            ["fact"],
        ),
        kind="memory",
    ),
    ToolSpec(
        name=FORGET_TOOL,
        description="Remove a durable project fact from .ai/LONGTERM.md.",
        parameters=_schema(
            {"query": {"type": "string", "description": "Fact text or a distinctive phrase."}},
            ["query"],
        ),
        kind="memory",
    ),
    ToolSpec(
        name=REMEMBER_USER_TOOL,
        description="Record a repository-agnostic standing user preference in USER_CARDINAL.md.",
        parameters=_schema(
            {"preference": {"type": "string", "description": "Standing user preference."}},
            ["preference"],
        ),
    ),
    ToolSpec(
        name=FORGET_USER_TOOL,
        description="Remove a standing user preference from USER_CARDINAL.md.",
        parameters=_schema(
            {"query": {"type": "string", "description": "Preference text or a distinctive phrase."}},
            ["query"],
        ),
    ),
    ToolSpec(
        name=SEMANTIC_SEARCH_TOOL,
        description=(
            "Rank workspace documents by semantic similarity to a natural-language query, "
            "returning path:line matches."
        ),
        parameters=_schema(
            {
                "query": {"type": "string", "description": "What to look for."},
                "path": {
                    "type": "string",
                    "description": "Optional file or directory to restrict the search.",
                },
            },
            ["query"],
        ),
        kind="memory",
    ),
    ToolSpec(
        name=TOOL_SEARCH_TOOL,
        description=(
            "Search deferred tools by intent and reveal the best matches for this session so "
            "their full schemas become available."
        ),
        parameters=_schema(
            {
                "query": {"type": "string", "description": "Intent or tool capability wanted."},
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 10,
                    "default": 5,
                    "description": "Maximum tools to reveal.",
                },
            },
            ["query"],
        ),
    ),
    ToolSpec(
        name=HUMANIZE_TOOL,
        description=(
            "Read-only humanization helper. mode=\"audit\" scans writing for AI-slop phrases, "
            "structure tells and preserved-fact gaps (pass original=<source> when checking a "
            "rewrite), or scans UI source for gradients, glows, emoji, bad spacing/type/copy and "
            "motion slop. mode=\"guide\" returns the writing+voice contract, the UI direction, "
            "pass order and tokens, or the voicing/audio/video/compositing guide. Pass text or a "
            "workspace path; medium auto-detects prose vs UI."
        ),
        parameters=_schema(
            {
                "mode": {
                    "type": "string",
                    "enum": ["audit", "guide"],
                    "default": "audit",
                    "description": "audit to scan text/source; guide for the full checklist and rules.",
                },
                "medium": {
                    "type": "string",
                    "enum": ["auto", "writing", "ui"],
                    "default": "auto",
                    "description": "What to audit or guide; auto detects prose vs UI source.",
                },
                "text": {
                    "type": "string",
                    "description": "Text or UI source to audit. Omit when passing path.",
                },
                "path": {
                    "type": "string",
                    "description": "Optional workspace file to read and audit instead of text.",
                },
                "original": {
                    "type": "string",
                    "description": "Original source for a writing rewrite, to report missing facts.",
                },
                "genre": {
                    "type": "string",
                    "enum": ["prose", "docs", "social"],
                    "description": "Writing genre for structure thresholds (default prose, or docs for markdown).",
                },
                "preset": {
                    "type": "string",
                    "enum": ["crisp", "warm", "expert", "story"],
                    "description": "Voice preset for writing guidance or task notes.",
                },
                "include_quoted": {
                    "type": "boolean",
                    "description": "Also scan quoted text and Markdown blockquotes (off by default).",
                },
            },
            [],
        ),
    ),
    ToolSpec(
        name=BURST_WAIT_TOOL,
        description=(
            "Wait briefly for Burst subagents to become terminal and summarize their state."
        ),
        parameters=_schema(
            {
                "ids": {
                    "type": "string",
                    "description": "Space-separated child session IDs; empty waits on live children.",
                    "default": "",
                },
                "timeout_s": {
                    "type": "number",
                    "minimum": 0,
                    "maximum": 60,
                    "default": 30,
                    "description": "Maximum seconds to wait.",
                },
            },
            [],
        ),
        kind="burst",
    ),
)

TOOL_BY_NAME = {spec.name: spec for spec in TOOL_SPECS}


def dispatch_tool(
    runtime: CardinalRuntime,
    key: str,
    name: str,
    args: Mapping[str, Any] | None,
    cwd: str | None = None,
) -> str:
    payload = dict(args or {})
    if cwd:
        runtime.root_for(key, cwd)
    if name == TASK_TOOL:
        return runtime.systemone_task_type(key, str(payload.get("summary", "")), cwd=cwd)
    if name == CONFIDENCE_TOOL:
        return runtime.systemone_check_confidence(
            key, str(payload.get("kind", "draft")), str(payload.get("thought", ""))
        )
    if name == PLAN_TOOL:
        goals = payload.get("goals")
        if isinstance(goals, str):
            goal_value: Any = goals
        elif isinstance(goals, list):
            goal_value = [str(item) for item in goals]
        else:
            goal_value = None
        return runtime.cardinal_plan(key, goal_value)
    if name == PROGRESS_TOOL:
        goal = payload.get("goal")
        if isinstance(goal, str) and goal.strip().isdigit():
            goal = int(goal.strip())
        return runtime.cardinal_progress(key, goal, str(payload.get("status", "")))
    if name == REMINDER_TOOL:
        return runtime.cardinal_reminder(key)
    if name == REMEMBER_TOOL:
        return runtime.cardinal_remember(key, str(payload.get("fact", "")), cwd=cwd)
    if name == FORGET_TOOL:
        return runtime.cardinal_forget(key, str(payload.get("query", "")), cwd=cwd)
    if name == REMEMBER_USER_TOOL:
        return runtime.cardinal_remember_user(str(payload.get("preference", "")), cwd=cwd)
    if name == FORGET_USER_TOOL:
        return runtime.cardinal_forget_user(str(payload.get("query", "")), cwd=cwd)
    if name == SEMANTIC_SEARCH_TOOL:
        path = payload.get("path")
        return runtime.cardinal_semantic_search(
            key,
            str(payload.get("query", "")),
            path=str(path) if isinstance(path, str) and path else None,
            cwd=cwd,
        )
    if name == TOOL_SEARCH_TOOL:
        try:
            limit = int(payload.get("limit", 5))
        except (TypeError, ValueError):
            limit = 5
        return runtime.run_tool_search(key, str(payload.get("query", "")), limit)
    if name == HUMANIZE_TOOL:
        return runtime.cardinal_humanize(key, payload, cwd=cwd)
    if name == BURST_WAIT_TOOL:
        try:
            timeout_s = float(payload.get("timeout_s", 30))
        except (TypeError, ValueError):
            timeout_s = 30.0
        return runtime.burst_wait(key, str(payload.get("ids", "")), timeout_s=timeout_s)
    return f"Unknown Cardinal tool: {name}"
