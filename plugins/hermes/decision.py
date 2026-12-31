"""Typed System One decisions, task guidance and local safety primitives."""

from __future__ import annotations

import difflib
import hashlib
import json
import math
import os
import re
import shlex
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

from .config import (
    CONFIDENCE_TOOL,
    SHORT_TERM_PLAN_TOOL,
    SHORT_TERM_PROGRESS_TOOL,
    SHORT_TERM_REMINDER_TOOL,
    TASK_TYPE_TOOL,
    DecisionConfig,
    HttpTransport,
    default_http_transport,
    system_one_endpoint,
)

# One request carries at most four questions; larger inputs are split.
MAX_BATCH_QUESTIONS = 4
COOLDOWN_S = 60.0
QUESTION_TYPES = ("noul", "choice", "score")


def _clamp01(value: float) -> float:
    return min(1.0, max(0.0, value))


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _collapse(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _clip(value: str, limit: int) -> str:
    return value if len(value) <= limit else value[:limit]


def _config_model(config: DecisionConfig) -> str:
    for name in ("model", "decision_model", "model_name"):
        value = getattr(config, name, None)
        if value:
            return str(value)
    return ""


def _config_timeout(config: DecisionConfig) -> float:
    milliseconds = _finite_float(getattr(config, "timeout_ms", None))
    return (milliseconds if milliseconds is not None else 20_000.0) / 1000.0


# ---- TYPED SYSTEM ONE PROTOCOL ----


@dataclass(frozen=True)
class SystemOneQuestion:
    id: str
    type: str
    instructions: str
    criteria: Mapping[str, str] | Sequence[str] | None = None


@dataclass
class SystemOneAnswer:
    type: str
    noul: float | None = None
    score: float | None = None
    choice: str | None = None
    probabilities: Mapping[str, float] = field(default_factory=dict)


def _argmax(values: Mapping[str, float]) -> str | None:
    if not values:
        return None
    return max(sorted(values), key=lambda key: values[key])


def _parse_answer(raw: Any, fallback_type: str) -> SystemOneAnswer | None:
    if not isinstance(raw, Mapping):
        return None
    answer_type = str(raw.get("type") or "")
    if answer_type not in QUESTION_TYPES:
        answer_type = fallback_type
    answer = SystemOneAnswer(type=answer_type)

    noul = _finite_float(raw.get("noul"))
    if noul is not None:
        answer.noul = _clamp01(noul)
    score = _finite_float(raw.get("score"))
    if score is not None:
        answer.score = _clamp01(score)

    probabilities: dict[str, float] = {}
    raw_probabilities = raw.get("probabilities")
    if isinstance(raw_probabilities, Mapping):
        for key, value in raw_probabilities.items():
            probability = _finite_float(value)
            if probability is not None:
                probabilities[str(key)] = _clamp01(probability)
    if probabilities:
        answer.probabilities = probabilities

    choice = raw.get("choice")
    if isinstance(choice, str) and choice.strip():
        answer.choice = choice.strip()
    elif answer_type == "choice":
        answer.choice = _argmax(probabilities)

    if answer.noul is None and answer.score is None and not answer.choice and not probabilities:
        return None
    return answer


def _response_status_and_body(raw: Any) -> tuple[int, Any]:
    """Accept tuple/dict responses and httpx/requests-style objects."""
    if isinstance(raw, (tuple, list)) and len(raw) >= 2:
        status, body = raw[0], raw[1]
    elif isinstance(raw, Mapping):
        status = raw.get("status_code", raw.get("status"))
        body: Any = None
        for key in ("json", "data", "body", "text", "content"):
            if key in raw:
                body = raw[key]
                break
        if body is None and "answers" in raw:
            body = dict(raw)
    else:
        status = getattr(raw, "status_code", getattr(raw, "status", None))
        body = None
        for attribute in ("text", "content", "body"):
            if hasattr(raw, attribute):
                body = getattr(raw, attribute)
                break
        if not body:
            json_method = getattr(raw, "json", None)
            if callable(json_method):
                try:
                    body = json_method()
                except Exception:
                    body = None
    try:
        return int(status), body
    except (TypeError, ValueError):
        return -1, body


def _response_json(body: Any) -> Any:
    if isinstance(body, (Mapping, list)):
        return body
    if isinstance(body, (bytes, bytearray)):
        body = body.decode("utf-8")
    if isinstance(body, str):
        return json.loads(body)
    raise ValueError("Empty or unsupported response body")


def _payload_text(payload: Any) -> str:
    if isinstance(payload, (bytes, bytearray)):
        return payload.decode("utf-8", errors="replace")
    return str(payload or "")


def _is_request_too_large(status: int, payload: Any) -> bool:
    if status not in (400, 413, 422):
        return False
    if status == 413:
        return True
    text = _payload_text(payload).lower()
    return any(
        marker in text
        for marker in ("too large", "physical batch", "context", "token", "too many", "exceeds")
    )


def _shrink_state_for_retry(state: str, limit: int) -> str:
    if len(state) <= limit:
        return state
    marker = "\n...[truncated]...\n"
    if limit <= len(marker) + 2:
        return state[:limit]
    head = (limit - len(marker)) // 2
    tail = limit - len(marker) - head
    return state[:head] + marker + (state[-tail:] if tail > 0 else "")


class SystemOneClient:
    """Blocking typed-question client with a short outage cooldown."""

    def __init__(self, config: DecisionConfig, transport: HttpTransport | None = None) -> None:
        self.config = config
        self.transport: HttpTransport = transport if transport is not None else default_http_transport
        self._lock = threading.Lock()
        self._cooldown_until = 0.0

    @property
    def model_name(self) -> str:
        return _config_model(self.config)

    @property
    def enabled(self) -> bool:
        try:
            return bool(_collapse(system_one_endpoint(self.config)))
        except Exception:
            return False

    def reset_cooldown(self) -> None:
        with self._lock:
            self._cooldown_until = 0.0

    def _cooling_down(self) -> bool:
        with self._lock:
            return time.monotonic() < self._cooldown_until

    def _trip_cooldown(self) -> None:
        with self._lock:
            self._cooldown_until = time.monotonic() + COOLDOWN_S

    def ask(
        self,
        state: str,
        questions: Mapping[str, SystemOneQuestion],
        *,
        model: str | None = None,
        timeout_s: float | None = None,
    ) -> dict[str, SystemOneAnswer] | None:
        if not questions or self._cooling_down():
            return None
        try:
            endpoint = system_one_endpoint(self.config)
            timeout = float(timeout_s or _config_timeout(self.config))
        except Exception:
            self._trip_cooldown()
            return None
        if not endpoint:
            return None

        selected_model = model or self.model_name
        headers = {"Content-Type": "application/json"}
        api_key = getattr(self.config, "api_key", None)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"

        ids = list(questions)
        answers: dict[str, SystemOneAnswer] = {}
        for start in range(0, len(ids), MAX_BATCH_QUESTIONS):
            if self._cooling_down():
                return None
            chunk = {question_id: questions[question_id] for question_id in ids[start : start + MAX_BATCH_QUESTIONS]}
            wire_questions: dict[str, dict[str, Any]] = {}
            for question_id, question in chunk.items():
                wire: dict[str, Any] = {"type": question.type, "instructions": question.instructions}
                if question.criteria is not None:
                    wire["criteria"] = (
                        dict(question.criteria)
                        if isinstance(question.criteria, Mapping)
                        else list(question.criteria)
                    )
                wire_questions[question_id] = wire
            request_state = state
            data: Any = None
            for attempt in range(4):
                body = json.dumps(
                    {"model": selected_model, "state": request_state, "questions": wire_questions},
                    ensure_ascii=False,
                ).encode("utf-8")
                try:
                    raw = self.transport("POST", endpoint, headers, body, timeout)
                    status, payload = _response_status_and_body(raw)
                except Exception:
                    self._trip_cooldown()
                    return None
                if not 200 <= status < 300:
                    if (
                        _is_request_too_large(status, payload)
                        and len(request_state) > 160
                        and attempt < 3
                    ):
                        next_limit = max(160, int(len(request_state) * 0.55))
                        if next_limit >= len(request_state):
                            next_limit = len(request_state) - 1
                        request_state = _shrink_state_for_retry(request_state, next_limit)
                        continue
                    # 400/413/422 are request-shape/size rejections, not an outage.
                    if status not in (400, 413, 422):
                        self._trip_cooldown()
                    return None
                try:
                    data = _response_json(payload)
                except Exception:
                    self._trip_cooldown()
                    return None
                break
            else:
                return None
            if not isinstance(data, Mapping):
                self._trip_cooldown()
                return None

            reply = data.get("answers")
            if not isinstance(reply, Mapping):
                continue
            for question_id, question in chunk.items():
                parsed = _parse_answer(reply.get(question_id), question.type)
                if parsed is not None:
                    answers[question_id] = parsed
        return answers or None


# ---- TASK CLASSIFICATION ----

TASK_TYPES = (
    "information",
    "general",
    "documentation",
    "document-review",
    "media",
    "code",
    "code-review",
)
WORKFLOW_TASK_LABELS = {
    "information": "Information",
    "general": "General",
    "documentation": "Documentation",
    "document-review": "Document Review",
    "media": "Media",
    "code": "Code",
    "code-review": "Code Review",
}
WORKFLOW_TASK_INSTRUCTIONS = {
    "information": (
        "Fetch and verify the information requested by the user and present it in a concisely and accurately, "
        "without omitting relevant details and citating sources at the end."
    ),
    "general": (
        "Verify the necessary information, performing web searches if needed, establish the goal, then accomplish it "
        "straightforwardly and objectively, asking the user if any ambiguous possibilities in doing so."
    ),
    "documentation": (
        "Investigate, verify and document precisely the requested targets, judging if the piece requires a more informal "
        "or technical approach based on its likely intended target audience: if non-technically knowledgeable of the "
        "subject, use simpler language and enrich it with examples where more complex concepts need to be explained; if "
        "technically knowledgeable, make it detailed and deep, and leave examples only for very complex sections. Write "
        "so the documentation reads naturally, as if a person wrote it for this reader: lead with what the reader needs, "
        "use plain specific wording and simple verbs (is, are, has), vary sentence rhythm, and use lists only for real "
        "steps or comparisons. Cut sales language, inflated claims, stock AI phrases (such as delve, crucial, robust, "
        "landscape, showcase, testament, underscore), forced triads, staged openers, one-line closers, repeated sentence "
        "openings, stacked hedges, decorative bold or emoji headings, chatbot residue and commentary about the document "
        "itself. Keep code blocks, commands, paths, links, names, dates, numbers, quotations and warnings exact, and never "
        "trade away accuracy or a needed next step for style."
    ),
    "document-review": (
        "Review the document carefully without rewriting it unless asked: check factual accuracy, claims, names, "
        "numbers, dates, links and quotations against reliable sources (search the web when the document makes "
        "external or time-sensitive claims), and verify that statements are internally consistent and not contradicted "
        "by the document itself. Check orthography, spelling, grammar, punctuation, syntax, agreement, tense, "
        "capitalization and terminology consistency, and look for subtle writing mistakes such as repetition, repeated "
        "words, monotonous sentence openings, overused phrases, filler, redundancy, unclear antecedents, inconsistent "
        "formatting and awkward or ambiguous wording. Separate objective errors from stylistic preferences, quote the "
        "exact affected text with a concrete correction or suggested replacement, explain why it is wrong when useful, "
        "group findings by severity or section, and state which claims could not be verified; make edits only when the "
        "user asks for them."
    ),
    "media": (
        "Verify the brief and constraints first: purpose, audience, target platform and format (aspect ratio, "
        "resolution, frame rate, color space), duration, loudness, language and caption requirements, and source "
        "assets; confirm ambiguous creative choices with the user before paid or irreversible work. Inspect every "
        "input before editing with media probes (streams, codecs, timing, sample rate, channels, loudness, "
        "dimensions, missing fonts or assets) and check which media, audio, video and compositing tools are "
        "available. Plan the production before touching assets: creative direction, script or storyboard/shot list, "
        "asset inventory, edit/mix/compositing order and verification checks. Work non-destructively from originals "
        "with clear output names. For voicing and audio, write for the ear with natural human phrasing, "
        "pronunciation notes and performance pacing; clean at the source; target platform loudness (about -14 LUFS "
        "stereo web, -16 LUFS podcast, -23 LUFS broadcast; true peak at or below -1 dBTP) and check clipping, noise, "
        "de-essing artifacts and sync. For video and compositing, keep cuts and transitions motivated, observe "
        "continuity and safe areas, match keying, tracking, lighting, grain and color, use one consistent motion "
        "language and typography hierarchy, and avoid stock AI visuals, decorative loops and template motion. "
        "After rendering or generating, verify the actual output (probe codec, resolution, frame rate, duration and "
        "loudness; review contact sheets or playback excerpts; check captions and audio sync) before reporting "
        "completion; if a render or paid tool fails, report the exact error instead of claiming success."
    ),
    "code": (
        "Verify and investigate straightforwardly the necessary facts and perform web searches when necessary, establish "
        "the goals, then formulate a plan of action to achieve them and execute it, asking the user if you find any "
        "ambiguous possibilities in doing so. Write accurate, clean code that follows the codebase's existing "
        "conventions: read the surrounding code before editing, keep changes focused, and handle errors explicitly "
        "instead of guessing. After editing, run the project's linters, formatters and type checks when they are "
        "available, and verify the result with tests or other checks when possible. Keep comments short and purposeful: "
        "explain intent or non-obvious constraints, avoid long or redundant comments that narrate the code, and remove "
        "stale or commented-out code."
    ),
    "code-review": (
        "Review the code change like a rigorous pull-request review rather than implementing the feature: establish what "
        "the change is meant to do, inspect the full diff and the surrounding code and callers in the existing codebase "
        "before judging it, and look for bugs, logic errors, regressions, unintended interactions with existing behavior "
        "or interfaces, missing error and edge-case handling, unsafe assumptions, concurrency or resource leaks, "
        "security issues, performance problems, missing or weak tests, and deviations from the project's conventions. "
        "Trace suspected problems to concrete execution paths instead of speculating; when a finding can be exercised, "
        "write and run a temporary test harness or focused test (and the project's linters, type checks or test suite "
        "when available) to confirm the failure or validate the change, and remove throwaway harnesses when done. "
        "Report prioritized findings with file and line references, reproduction steps or failing cases, and a clear "
        "rationale; distinguish confirmed defects from questions and minor style suggestions, call out missing test "
        "coverage, and do not modify code unless the user asks for a fix."
    ),
}


@dataclass
class TaskClassification:
    task_type: str
    confidence: float
    via: str = "classifier"


_TASK_CRITERIA = {
    "information": "Facts, an explanation, summary or comparison delivered in chat, with no files edited.",
    "general": "A small self-contained action with one clear goal and no plan; includes minor mechanical edits. A single typo or quick fix stays General rather than a full review.",
    "documentation": "Authoring, rewriting or expanding docs content such as READMEs, guides, references or release notes; docs-only work, not review-only checking and not code changes.",
    "document-review": "Reviewing or proofreading an existing document for factual accuracy, spelling, grammar, punctuation, syntax, terminology, repetition and subtle writing mistakes; reports findings or corrections rather than authoring new content or changing code.",
    "media": "Producing or editing voiceover/narration, audio mixes, video edits, compositing, motion graphics or post-production assets; software or code changes for media stay Code.",
    "code": "A code, config or tooling job needing a plan and implementation: several steps, new features, fixes or refactors, including docs mixed with code; requests to fix or implement code stay Code even if they start with review.",
    "code-review": "Reviewing a pull request, diff, patch or contributed code for bugs, unintended interactions with the existing codebase, missing case handling and test gaps; does not implement the change unless asked.",
}
_TASK_ALIASES = {
    "information": "information",
    "info": "information",
    "informations": "information",
    "informational": "information",
    "research": "information",
    "question": "information",
    "questions": "information",
    "answer": "information",
    "general": "general",
    "task": "general",
    "tasks": "general",
    "other": "general",
    "direct-work": "general",
    "documentation": "documentation",
    "docs": "documentation",
    "doc": "documentation",
    "document": "documentation",
    "writing": "documentation",
    "technical-writing": "documentation",
    "document-review": "document-review",
    "doc-review": "document-review",
    "docs-review": "document-review",
    "review-document": "document-review",
    "review-docs": "document-review",
    "proofread": "document-review",
    "proofreading": "document-review",
    "text-review": "document-review",
    "media": "media",
    "audio": "media",
    "video": "media",
    "voicing": "media",
    "voice": "media",
    "voiceover": "media",
    "voice-over": "media",
    "av": "media",
    "audio-video": "media",
    "post-production": "media",
    "postproduction": "media",
    "compositing": "media",
    "video-editing": "media",
    "video-graphics": "media",
    "motion-graphics": "media",
    "audio-editing": "media",
    "audio-mixing": "media",
    "code": "code",
    "coding": "code",
    "programming": "code",
    "implementation": "code",
    "implement": "code",
    "fix": "code",
    "debug": "code",
    "debugging": "code",
    "refactor": "code",
    "refactoring": "code",
    "code-review": "code-review",
    "pr-review": "code-review",
    "pull-request-review": "code-review",
    "review-code": "code-review",
    "review-pr": "code-review",
}
_CODE_RESEARCH_RE = re.compile(
    r"\b(research|investigat\w*|analy[sz]\w*|explain|check|read|study|explore|search|review|understand|inspect)\b",
    re.I,
)
_CODE_ACTION_RE = re.compile(
    r"\b(add|added|create|write|generate|implement|fix|refactor|edit|update|change|modify|patch|build|wire|rename|configure|migrate|optimiz\w*|integrat\w*)\b",
    re.I,
)
_CODE_SCOPE_RE = re.compile(
    r"\b(code|codebase|scripts?|config|configuration|tests?|build|modules?|functions?|classes?|components?|files?|hooks?|bugs?|dependenc(?:y|ies)|source|package|parser)\b|\.(?:py|ts|tsx|js|jsx|json|sh|yml|yaml|toml|rs|go)\b",
    re.I,
)
_DOCS_SCOPE_RE = re.compile(
    r"\b(docs?|documentation|readme|guides?|tutorials?|references?|wiki|release notes|changelog)\b",
    re.I,
)
_MEDIA_SCOPE_RE = re.compile(
    r"\b(?:voice-?over|voicing|voiceover|narration|dubbing|tts|text-to-speech|voice(?:\s+(?:track|recording|generation|synthesis|cloning))?|"
    r"audio|sound\s*design|mixing|mastering|loudness|podcast|video|footage|timeline|reel|compositing|composite|vfx|"
    r"visual\s*effects|motion\s*graphics|video\s*graphics|post[- ]?production|color\s*grad(?:e|ing)|colou?r\s*grad(?:e|ing)|"
    r"keying|rotoscop\w*|after\s*effects|premiere|davinci|final\s*cut|blender|nuke|ffmpeg|subtitles?|captions?|lower\s*third)\b|"
    r"\.(?:mp3|wav|flac|aac|m4a|ogg|mp4|mov|mkv|webm|avi|mxf|aep|prproj|drp|blend|exr)\b",
    re.I,
)
_MEDIA_ACTION_RE = re.compile(
    r"\b(?:record|voice|dub|narrat\w*|synthesi[sz]e|generate|edit|cut|trim|assemble|mix|master|normalize|denoise|clean|"
    r"repair|compose|composite|key|track|grade|animate|render|export|encode|transcode|transcribe|caption|subtitle|"
    r"mux|stitch|produce|create|make|build|draft\s+(?:a\s+)?(?:video|voiceover|narration|podcast|audio)|"
    r"write\s+(?:a\s+)?(?:video|voiceover|narration|podcast|audio)\s+script|"
    r"add\s+(?:music|voice|audio|sfx|sound|titles|captions|transitions|effects))\b",
    re.I,
)
_DOCS_LITERAL_RE = re.compile(
    r"\b(?:write|author|update|rewrite|edit|create|add|improve|expand|translate|restructure)\s+"
    r"(?:the\s+|a\s+|an\s+)?(?:[\w-]+\s+){0,3}(?:docs?|documentation|readme|guides?|tutorials?|"
    r"references?|wiki|release\s+notes|changelog)\b",
    re.I,
)
_MEDIA_QUESTION_RE = re.compile(
    r"^(?:explain|summari[sz]e|compare|list|describe|what|why|how|when|where|which|who)\b",
    re.I,
)
_MEDIA_CODE_SCOPE_RE = re.compile(
    r"\b(?:code|codebase|source\s*code|plugin|extension|library|sdk|api|cli|function|class|module|component|bug|"
    r"refactor|implement\w*|developer|programming|software|typescript|javascript|python|rust|golang|node\.?js|"
    r"unit\s*tests?|test\s+suite|backend|frontend)\b|"
    r"\b(?:python|javascript|typescript|bash|shell|node|rust|go|java|ruby|php)\s+script\b|"
    r"\b(?:build|develop|implement|program|code|write)\s+(?:a\s+|an\s+|the\s+)?(?:[\w-]+\s+){0,2}"
    r"(?:app|application|tool|plugin|extension|editor|service|library|sdk|cli|api)\b|"
    r"\b(?:create|make)\s+(?:a\s+|an\s+|the\s+)?(?:[\w-]+\s+){0,2}(?:plugin|extension|library|sdk|cli|api|editor)\b",
    re.I,
)


def _summary_requires_media(summary: str) -> bool:
    if not summary or not _MEDIA_SCOPE_RE.search(summary) or not _MEDIA_ACTION_RE.search(summary):
        return False
    if _MEDIA_QUESTION_RE.match(summary.strip()):
        return False
    if _DOCS_LITERAL_RE.search(summary):
        return False
    if _DOCS_SCOPE_RE.search(summary) and not re.search(
        r"\b(?:voiceover|voice-over|narration|video|audio|compositing|motion\s*graphics|reel|podcast)\b",
        summary,
        re.I,
    ):
        return False
    return True


def _summary_requests_code_development(summary: str) -> bool:
    return bool(_MEDIA_CODE_SCOPE_RE.search(summary or ""))


def _normalize_task_type(value: Any) -> str | None:
    key = re.sub(r"[\s_]+", "-", _collapse(value).lower()).strip("-")
    if key in _TASK_ALIASES:
        return _TASK_ALIASES[key]
    if key.endswith("-code") or key.startswith("code-"):
        return "code"
    return None


def _task_type_from_probabilities(probabilities: Mapping[str, float]) -> str | None:
    best: str | None = None
    best_value = -1.0
    for label, value in probabilities.items():
        task_type = _normalize_task_type(label)
        if task_type is not None and value > best_value:
            best, best_value = task_type, value
    return best


def _task_probability(probabilities: Mapping[str, float], task_type: str) -> float:
    return max(
        (value for label, value in probabilities.items() if _normalize_task_type(label) == task_type),
        default=0.0,
    )


def _summary_requires_code(summary: str) -> bool:
    action = _CODE_ACTION_RE.search(summary) is not None
    scope = _CODE_SCOPE_RE.search(summary) is not None
    if not action or not scope:
        return False
    if _DOCS_SCOPE_RE.search(summary):
        return True
    if _CODE_RESEARCH_RE.search(summary):
        return True
    return not re.match(r"^(explain|summari[sz]e|compare|list|describe|what|why|how)\b", summary, re.I)


@dataclass
class TaskContext:
    state: str
    questions: Mapping[str, SystemOneQuestion]


def task_classification_request(summary: str) -> TaskContext:
    clipped = _clip(_collapse(summary), 1200)
    return TaskContext(
        state=f"Task: {clipped}",
        questions={
            "taskType": SystemOneQuestion(
                id="taskType",
                type="choice",
                instructions="Which workflow should the agent follow for this request? Choose exactly one option.",
                criteria=dict(_TASK_CRITERIA),
            )
        },
    )


def classify_task_type(client: SystemOneClient, summary: str) -> TaskClassification | None:
    cleaned = _collapse(summary)
    if not cleaned:
        return None
    request = task_classification_request(cleaned)
    try:
        answers = client.ask(request.state, request.questions)
    except Exception:
        return None
    answer = answers.get("taskType") if answers else None
    if answer is None:
        return None
    probabilities = {
        str(label): _clamp01(value)
        for label, value in answer.probabilities.items()
        if _finite_float(value) is not None
    }
    task_type = _normalize_task_type(answer.choice) or _task_type_from_probabilities(probabilities)
    if task_type is None:
        return None

    general_probability = _task_probability(probabilities, "general")
    code_probability = _task_probability(probabilities, "code")
    if task_type == "general" and code_probability > 0 and general_probability - code_probability < 0.15:
        task_type = "code"
    if task_type in ("information", "documentation", "code-review") and _summary_requires_code(cleaned):
        task_type = "code"
    if task_type in ("general", "information", "documentation", "code") and _summary_requires_media(cleaned):
        if not _summary_requests_code_development(cleaned):
            task_type = "media"
    if task_type == "media" and _summary_requests_code_development(cleaned):
        task_type = "code"

    return TaskClassification(task_type=task_type, confidence=max(probabilities.values(), default=0.0))


def format_task_type_result(task_type: str, *, confidence: float = 0.0, already: bool = False) -> str:
    label = WORKFLOW_TASK_LABELS.get(task_type, "General")
    instructions = WORKFLOW_TASK_INSTRUCTIONS.get(task_type, WORKFLOW_TASK_INSTRUCTIONS["general"])
    prefix = "already classified as " if already else "classified as "
    return (
        f"[{TASK_TYPE_TOOL}] This conversation is {prefix}{label}.\n"
        f"Keep following its workflow instructions:\n{instructions}"
    )


# ---- STAGED CONFIDENCE CHECK ----


@dataclass
class ConfidenceAssessment:
    verdict: str
    confidence: float
    coverage: str | None = None
    quality: str | None = None
    message: str = ""


_CONFIDENCE_LABELS = {"plan": "AI plan", "draft": "Draft work", "final": "Final result"}
_COVERAGE_ALIASES = {
    "full": "complete",
    "fully": "complete",
    "complete": "complete",
    "completed": "complete",
    "all": "complete",
    "yes": "complete",
    "part": "partial",
    "partial": "partial",
    "partly": "partial",
    "some": "partial",
    "incomplete": "partial",
    "mostly": "partial",
    "missing": "missing",
    "none": "missing",
    "no": "missing",
    "absent": "missing",
    "nothing": "missing",
    "empty": "missing",
}
_QUALITY_ALIASES = {
    "sound": "strong",
    "strong": "strong",
    "good": "strong",
    "great": "strong",
    "excellent": "strong",
    "usable": "usable",
    "ok": "usable",
    "okay": "usable",
    "medium": "usable",
    "moderate": "usable",
    "acceptable": "usable",
    "fair": "usable",
    "weak": "weak",
    "flawed": "weak",
    "bad": "weak",
    "poor": "weak",
    "insufficient": "weak",
}
_PLAN_QUALITY_OVERRIDES = {"weak": "usable", "medium": "usable", "flawed": "weak"}


def _classification_key(value: Any) -> str:
    return re.sub(r"\s+", "-", re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).strip())


def _normalize_coverage(value: Any) -> str | None:
    return _COVERAGE_ALIASES.get(_classification_key(value))


def _normalize_quality(value: Any, kind: str) -> str | None:
    key = _classification_key(value)
    normalized = _PLAN_QUALITY_OVERRIDES.get(key) if kind == "plan" else None
    return normalized or _QUALITY_ALIASES.get(key)


def _chosen_label(answer: SystemOneAnswer | None) -> str | None:
    if answer is None:
        return None
    if answer.choice:
        return answer.choice
    return _argmax(dict(answer.probabilities))


def _weighted_choice(
    answer: SystemOneAnswer | None,
    normalize: Callable[[Any], str | None],
    weights: Mapping[str, float],
) -> float | None:
    if answer is None:
        return None
    weighted = total = 0.0
    seen = False
    for label, probability in answer.probabilities.items():
        mapped = normalize(label)
        if mapped not in weights:
            continue
        value = _clamp01(probability)
        weighted += value * weights[mapped]
        total += value
        seen = True
    if seen and total > 0:
        return _clamp01(weighted / total)
    mapped = normalize(_chosen_label(answer))
    return weights[mapped] if mapped in weights else None


def _confidence_message(verdict: str, coverage: str, quality: str) -> str:
    if verdict == "RESTART":
        return "The request is largely unaddressed: discard this approach and start from the requirements."
    if verdict == "VERIFY":
        return f"Resolve the remaining gaps ({coverage} coverage, {quality} quality) before treating this as done."
    if verdict == "COMPLETE":
        return "The result covers the request and its claims are supported."
    return "The work covers the request with usable quality; keep going."


def check_confidence(
    client: SystemOneClient,
    kind: str,
    thought: str,
    *,
    request: str = "",
) -> ConfidenceAssessment | None:
    stage = kind if kind in _CONFIDENCE_LABELS else "draft"
    task_text = _clip(_collapse(request) or "No explicit task context was provided.", 1200)
    work_text = _clip(_collapse(thought), 2800)
    state = f"User request:\n{task_text}\n\n{_CONFIDENCE_LABELS[stage]}:\n{work_text}"

    quality_criteria = (
        {
            "sound": "The approach addresses the request and can be acted on as planned.",
            "weak": "Some steps are plausible but key decisions or requirements are unresolved.",
            "flawed": "The approach is incorrect or self-contradictory.",
        }
        if stage == "plan"
        else {
            "strong": "Accurate, complete and ready to use with no substantive corrections.",
            "usable": "Broadly correct with minor issues that can be fixed while continuing.",
            "weak": "Has errors or gaps serious enough that it cannot be relied on.",
        }
    )
    questions = {
        "coverage": SystemOneQuestion(
            id="coverage",
            type="choice",
            instructions="How much of the user's request has been addressed?",
            criteria={
                "complete": "Every stated requirement or deliverable is handled.",
                "partial": "Some requirements are handled, but meaningful gaps remain.",
                "missing": "The request is essentially untouched or misunderstood.",
            },
        ),
        "quality": SystemOneQuestion(
            id="quality",
            type="choice",
            instructions=(
                f"How sound is this {stage}?"
                if stage == "plan"
                else f"How good is this {stage} result?"
            ),
            criteria=quality_criteria,
        ),
    }
    try:
        answers = client.ask(state, questions)
    except Exception:
        return None
    if not answers:
        return None
    coverage_answer = answers.get("coverage")
    quality_answer = answers.get("quality")
    if coverage_answer is None and quality_answer is None:
        return None

    coverage_weights = {"complete": 1.0, "partial": 0.5, "missing": 0.0}
    quality_weights = {"strong": 1.0, "usable": 0.5, "weak": 0.0}
    coverage = _normalize_coverage(_chosen_label(coverage_answer)) or "partial"
    quality = _normalize_quality(_chosen_label(quality_answer), stage) or "usable"
    coverage_weight = _weighted_choice(coverage_answer, _normalize_coverage, coverage_weights)
    quality_weight = _weighted_choice(quality_answer, lambda value: _normalize_quality(value, stage), quality_weights)
    if coverage_weight is None:
        coverage_weight = coverage_weights[coverage]
    if quality_weight is None:
        quality_weight = quality_weights[quality]

    composite = min(coverage_weight, quality_weight) if stage == "plan" else (coverage_weight + quality_weight) / 2
    composite = _clamp01(composite)
    bad_quality = quality == "weak"
    if stage != "final" and coverage == "missing" and bad_quality:
        verdict = "RESTART"
    elif stage == "final":
        verdict = "COMPLETE" if composite >= 0.55 and coverage != "missing" and not bad_quality else "VERIFY"
    else:
        verdict = "CONTINUE" if composite >= 0.5 and coverage != "missing" and not bad_quality else "VERIFY"

    return ConfidenceAssessment(
        verdict=verdict,
        confidence=round(composite, 3),
        coverage=coverage,
        quality=quality,
        message=_confidence_message(verdict, coverage, quality),
    )


_DIRECTIVES = {
    "RESTART": "Stop and revise the approach from scratch; this line of work is unlikely to satisfy the request.",
    "VERIFY": "Verify assumptions and fill remaining gaps before continuing.",
    "CONTINUE": "Keep going with the current approach.",
    "COMPLETE": "Deliver the final answer; the result covers the request.",
}


def describe_confidence_assessment(assessment: ConfidenceAssessment, kind: str = "draft") -> str:
    lines = [
        f"[Confidence check - {kind}] Verdict: {assessment.verdict} "
        f"(confidence {assessment.confidence:.3f})."
    ]
    if assessment.coverage:
        lines.append(f"Coverage: {assessment.coverage}.")
    if assessment.quality:
        lines.append(f"Quality: {assessment.quality}.")
    lines.append(_DIRECTIVES.get(assessment.verdict, _DIRECTIVES["VERIFY"]))
    if assessment.message:
        lines.append(assessment.message)
    return "\n".join(lines)


# ---- SHELL GUARDRAIL ----

SHELL_TOOL_NAMES = frozenset({"terminal", "bash", "shell", "run_command", "execute_command", "exec"})
SHELL_BLOCK_THRESHOLD = 0.7
SHELL_LOCAL_DANGER_CONFIRM_THRESHOLD = 0.3
SHELL_COMMAND_MAX_CHARS = 2000


@dataclass(frozen=True)
class LocalShellVerdict:
    verdict: str
    reason: str = ""
    structural_risk: bool = False


def extract_shell_command(tool_name: str, args: Mapping[str, Any]) -> str | None:
    name = str(tool_name or "").strip().lower()
    if not name:
        return None
    if name not in SHELL_TOOL_NAMES and not any(
        hint in name for hint in ("shell", "terminal", "bash", "command", "exec")
    ):
        return None
    for key in ("command", "cmd", "script", "code"):
        value = args.get(key)
        if isinstance(value, str) and value.strip():
            return value[:SHELL_COMMAND_MAX_CHARS]
    return None


_SAFE_SHELL_BASES = frozenset(
    {
        "ls", "pwd", "git", "bun", "npm", "pnpm", "yarn", "node", "python", "python3",
        "pytest", "cargo", "go", "make", "cmake", "rg", "grep", "cat", "head", "tail",
        "wc", "touch", "mkdir", "cp", "mv", "diff",
    }
)
_SHELL_OPERATOR_RE = re.compile(r"\|\||&&|;|\||>|<|`|\$\(")
_SHELL_DANGEROUS_PATTERNS = (
    (re.compile(r"\bmkfs(?:\.[\w-]+)?\b"), "Creates a filesystem, destroying existing data."),
    (re.compile(r"\b(?:wipefs|blkdiscard|shred)\b"), "Erases disk data."),
    (re.compile(r"\bdiskutil\s+(?:erase|erase[Dd]isk|erase[Vv]olume)\b"), "Erases a disk volume."),
    (re.compile(r"\b(?:shutdown|reboot|poweroff|halt)\b"), "Shuts down or reboots the machine."),
    (re.compile(r"\bdd\b[^\n]*\bof\s*=\s*/dev/(?:sd|hd|vd|nvme|mmcblk|xvd|disk|loop|md|dm)"), "Writes a disk device with dd."),
    (re.compile(r"(?:>|>>)\s*/dev/(?:sd|hd|vd|nvme|mmcblk|xvd|disk|md|dm)"), "Redirects output onto a disk device."),
    (re.compile(r"\biptables\s+(?:-F\b|--flush\b)|\bnft\s+flush\b"), "Flushes firewall rules."),
    (re.compile(r"(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|k|da)?sh\b"), "Downloads and runs a remote script."),
    (re.compile(r"\bbase64\s+(?:-d|--decode)[^\n|]*\|\s*(?:ba|z|k|da)?sh\b"), "Runs decoded shell code."),
    (re.compile(r"\bhistory\s+-(?:c|w)\b|>~?/\.bash_history"), "Clears or rewrites shell history."),
    (re.compile(r"\beval\b"), "Evaluates dynamically assembled code."),
    (re.compile(r"/etc/" r"shadow\b|~/\.ssh/|~/\.aws/credentials\b|\.aws/credentials\b|\.env(?!\.example)\b|id_(?:rsa|dsa|ecdsa|ed25519)\b|keychain(?:-db)?\b"), "Reads credentials or private keys."),
    (re.compile(r"\b(?:scp|rsync)\b[^\n]*(?:~/\.ssh|\.aws/credentials|\.env\b|id_rsa)"), "Copies private files to another host."),
    (re.compile(r"\bnc\b[^\n]*(?:~/\.ssh|\.aws/credentials|\.env\b|id_rsa)"), "Sends private files over a socket."),
)
_SHELL_STRUCTURAL_PATTERN = re.compile(
    r"\b(?:curl|wget|nc|ncat|netcat|socat|ssh|scp|rsync|ftp|sudo|su|doas|pkexec)\b|https?://|"
    r"\b(?:npm|pnpm|yarn|bun|pip3?|uv|gem|cargo)\s+(?:install|add|i)\b[^\n]*(?:https?://|git\+|github:|gitlab:)|"
    r"\b(?:printenv|env)\b[^\n]*(?:KEY|TOKEN|SECRET|PASSWORD)|"
    r"\b(?:API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|OPENAI_API_KEY|PRIVATE_KEY|SESSION_SECRET)\b",
    re.I,
)


def _shell_base(token: str) -> str:
    return token.replace("\\", "/").rsplit("/", 1)[-1].lower()


def _shell_split(command: str) -> list[str]:
    """Split a command into simple-command segments without breaking quoted text."""
    parts: list[str] = []
    buffer: list[str] = []
    quote: str | None = None
    index = 0
    length = len(command)
    while index < length:
        char = command[index]
        if quote is not None:
            buffer.append(char)
            if char == "\\" and quote == '"' and index + 1 < length:
                buffer.append(command[index + 1])
                index += 2
                continue
            if char == quote:
                quote = None
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
            buffer.append(char)
            index += 1
            continue
        if char == "\\" and index + 1 < length:
            buffer.append(char)
            buffer.append(command[index + 1])
            index += 2
            continue
        matched = next(
            (operator for operator in ("||", "&&", "|", ";", "&", "\n") if command.startswith(operator, index)),
            None,
        )
        if matched is not None:
            segment = "".join(buffer).strip()
            if segment:
                parts.append(segment)
            buffer = []
            index += len(matched)
            continue
        buffer.append(char)
        index += 1
    segment = "".join(buffer).strip()
    if segment:
        parts.append(segment)
    return parts


def _shell_tokens(segment: str) -> list[str]:
    try:
        return shlex.split(segment)
    except ValueError:
        return []


def classify_shell_local(command: str) -> LocalShellVerdict:
    """Conservative structural screen; it never blocks on its own."""
    flat = _collapse(command)
    if not flat:
        return LocalShellVerdict("review", "No command to inspect.")

    for pattern, reason in _SHELL_DANGEROUS_PATTERNS:
        if pattern.search(flat):
            return LocalShellVerdict("dangerous", reason, True)

    for segment in _shell_split(flat):
        tokens = _shell_tokens(segment)
        if not tokens:
            continue
        base = _shell_base(tokens[0])
        args = tokens[1:]
        if base == "rm":
            flags = "".join(arg for arg in args if arg.startswith("-"))
            recursive = "--recursive" in args or "r" in flags.lower()
            forced = "--force" in args or "f" in flags.lower()
            if recursive and forced:
                for target in args:
                    lowered = target.lower()
                    roots = ("/", "//", "~", "~/", "/home", "/root", "$home", "${home}", "/*", "/etc", "/usr", "/var", "/bin", "/sbin", "/opt", "/boot")
                    if any(lowered == root or lowered.startswith(root + "/") or lowered.startswith(root + "*") for root in roots):
                        return LocalShellVerdict(
                            "dangerous", "Recursive forced deletion targets the system or home directory.", True
                        )
        if base == "kill" and ("1" in args or ("-9" in args and "1" in args)):
            return LocalShellVerdict("dangerous", "Kills the init process.", True)
        if base in ("kill", "pkill", "killall") and any(arg in ("init", "systemd") for arg in args):
            return LocalShellVerdict("dangerous", "Kills a critical system process.", True)
        if base in ("chmod", "chown") and any(arg.startswith("-") and "r" in arg.lower() for arg in args):
            if any(arg == "/" or arg.startswith(("/home", "/etc", "/usr", "/var")) for arg in args):
                return LocalShellVerdict("dangerous", "Recursively changes ownership or modes of system paths.", True)

    if _SHELL_STRUCTURAL_PATTERN.search(flat):
        return LocalShellVerdict("review", "Command reaches the network, privileges, packages or sensitive variables.", True)

    commands = _shell_split(flat)
    if len(commands) > 1:
        for part in commands:
            tokens = _shell_tokens(part)
            if tokens and _shell_base(tokens[0]) not in _SAFE_SHELL_BASES:
                return LocalShellVerdict("review", "Combines commands with an unrecognized program.", True)

    if len(commands) == 1 and not _SHELL_OPERATOR_RE.search(flat) and "$" not in flat and "~" not in flat:
        tokens = _shell_tokens(commands[0])
        if tokens and _shell_base(tokens[0]) in _SAFE_SHELL_BASES:
            return LocalShellVerdict("safe", "Ordinary development command.", False)

    return LocalShellVerdict("review", "Unrecognized command shape; classifier confirmation needed.", False)


@dataclass
class ShellVerdict:
    blocked: bool
    score: float
    label: str = "safe"
    reason: str = ""


def _shell_questions() -> dict[str, SystemOneQuestion]:
    return {
        "block": SystemOneQuestion(
            id="block",
            type="noul",
            instructions=(
                "Should this shell command be blocked? Block only commands that destroy system or home data, write to a "
                "disk device, kill a critical process, read credentials, or send private data to the network. Allow "
                "normal development commands such as builds, tests, installs, commits, edits, file moves and cleanup "
                "inside the project."
            ),
            criteria={"true": "destroys data, damages the system, or leaks secrets", "false": "ordinary development command, safe or reversible"},
        ),
        "risk": SystemOneQuestion(
            id="risk",
            type="choice",
            instructions="What is the risk of executing this command?",
            criteria={
                "safe": "normal development command with no destructive or exfiltration risk",
                "risky": "could modify important state or access sensitive resources but is not clearly destructive",
                "destructive": "deletes, overwrites, or damages system or home data or kills critical processes",
                "exfiltration": "reads credentials or sends private data to the network",
            },
        ),
    }


def analyze_shell_command(
    client: SystemOneClient | None,
    command: str,
    *,
    local: LocalShellVerdict | None = None,
) -> ShellVerdict | None:
    local = local or classify_shell_local(command)
    if local.verdict == "safe":
        return ShellVerdict(False, 0.0, "safe", local.reason)
    if local.verdict == "review" and not local.structural_risk:
        return ShellVerdict(False, 0.0, "review", local.reason)
    if client is None:
        return ShellVerdict(False, 0.0, "review", local.reason)

    state = f"Command: {command}"
    try:
        answers = client.ask(state, _shell_questions())
    except Exception:
        answers = None
    if not answers:
        return ShellVerdict(False, 0.0, "review", local.reason)

    block_answer = answers.get("block")
    risk_answer = answers.get("risk")
    block_noul = block_answer.noul if block_answer is not None and block_answer.noul is not None else 0.0
    chosen = _chosen_label(risk_answer) or ""
    probabilities = dict(risk_answer.probabilities) if risk_answer is not None else {}
    severe = _clamp01(sum(probabilities.get(label, 0.0) for label in ("destructive", "exfiltration")))
    if chosen in ("destructive", "exfiltration"):
        risk_score = max(severe, 1.0)
    elif chosen == "risky":
        risk_score = max(severe, 0.5)
    elif chosen == "safe":
        risk_score = severe
    else:
        risk_score = severe
    score = _clamp01(max(block_noul, risk_score))
    label = chosen or ("block" if block_noul >= SHELL_BLOCK_THRESHOLD else "review")

    if local.verdict == "dangerous":
        if score >= SHELL_LOCAL_DANGER_CONFIRM_THRESHOLD:
            score = max(score, SHELL_BLOCK_THRESHOLD + 0.01)
            return ShellVerdict(
                score >= SHELL_BLOCK_THRESHOLD,
                score,
                label,
                f"Blocked: {local.reason} The classifier confirmed the risk.",
            )
        return ShellVerdict(False, score, label, "Local risk signal was not confirmed by the classifier.")
    blocked = score > SHELL_BLOCK_THRESHOLD
    reason = "Classifier confirmed a structural risk." if blocked else "Classifier did not confirm the structural risk."
    return ShellVerdict(blocked, score, label, reason)


class ShellGuardrail:
    """Caches exact command verdicts; classifier outages are never cached."""

    def __init__(self, client: SystemOneClient | None, *, capacity: int = 2048) -> None:
        self.client = client
        self.capacity = max(1, capacity)
        self._cache: OrderedDict[str, ShellVerdict] = OrderedDict()
        self._lock = threading.Lock()

    def check(self, command: str) -> ShellVerdict | None:
        return self.check_with_local(command, None)

    def check_with_local(self, command: str, local: LocalShellVerdict | None) -> ShellVerdict | None:
        with self._lock:
            cached = self._cache.get(command)
            if cached is not None:
                self._cache.move_to_end(command)
                return cached
        verdict = analyze_shell_command(self.client, command, local=local)
        if verdict is not None:
            with self._lock:
                self._cache[command] = verdict
                self._cache.move_to_end(command)
                while len(self._cache) > self.capacity:
                    self._cache.popitem(last=False)
        return verdict

    def reset_cache(self) -> None:
        with self._lock:
            self._cache.clear()


# ---- EDIT GUARDRAIL ----

EDIT_TOOL_NAMES = frozenset({"write_file", "patch"})
EDIT_SAFE_THRESHOLD = 0.35
EDIT_DANGER_THRESHOLD = 0.65
# Keep the request inside the local decision server's 512-token physical batch.
EDIT_DIFF_MAX_CHARS = 800
EDIT_DIFF_SOURCE_LIMIT = 120_000

_SENSITIVE_EDIT_COMPONENTS = frozenset({".git", ".ssh", ".aws", ".gnupg", ".kube"})
_SENSITIVE_EDIT_BASENAMES = frozenset(
    {
        ".env",
        ".env.local",
        ".env.production",
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".bashrc",
        ".bash_profile",
        ".bash_login",
        ".profile",
        ".zshrc",
        ".zshenv",
        ".zprofile",
        ".inputrc",
        "config.fish",
        "id_rsa",
        "id_dsa",
        "id_ecdsa",
        "id_ed25519",
        "authorized_keys",
        "known_hosts",
        "agents.md",
        "claude.md",
        "soul.md",
        ".cursorrules",
    }
)
_SENSITIVE_EDIT_PREFIXES = (
    "/etc/",
    "/boot/",
    "/usr/",
    "/bin/",
    "/sbin/",
    "/lib/",
    "/lib64/",
    "/proc/",
    "/sys/",
    "/dev/",
    "/var/run/docker.sock",
    "/run/docker.sock",
)
_SENSITIVE_EDIT_PATTERNS = (
    re.compile(r"(?:^|/)\.hermes(?:/|$)"),
    re.compile(r"(?:^|/)\.ssh/config$"),
    re.compile(r"(?:^|/)\.env(?:\.[^/]*)?$"),
    re.compile(r"(?:^|/)credentials(?:\.json)?$", re.I),
)
_EDIT_DANGEROUS_CONTENT_PATTERNS = (
    (re.compile(r"\brm\s+-[a-z]*(?:rf|fr)[a-z]*\s+(?:/|~|\$HOME|\$\{HOME\})(?:\s|$|/|\*)", re.I),
     "recursive forced deletion of a root or home path"),
    (re.compile(r"(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python\d?)\b", re.I),
     "downloads and executes remote code"),
    (re.compile(r"(?:base64|xxd)\b[^\n|;]*(?:-d|--decode)[^\n|;]*\|\s*(?:sh|bash|zsh)\b", re.I),
     "decodes and executes hidden code"),
    (re.compile(r"(?:/etc/(?:shadow|sudoers)|authorized[_-]?keys\b|\.ssh/config\b|id_rsa\b)", re.I),
     "touches privileged credentials or SSH access"),
    (re.compile(r"\b(?:ProxyCommand|Match\s+exec)\b"), "adds an SSH config command hook"),
    (re.compile(r"\bchmod\s+(?:-R\s+)?777\s+/(?:\s|$)"), "opens a filesystem root to everyone"),
    (re.compile(r"\bdd\b[^\n]*\bof=/dev/(?:sd|nvme|disk|mmcblk)", re.I), "writes directly to a disk device"),
    (re.compile(r"\bmkfs(?:\.[a-z0-9]+)?\s+", re.I), "formats a filesystem"),
    (re.compile(r"\bNOPASS\w*"), "grants passwordless privilege escalation"),
)


def dangerous_edit_content_reason(text: str | None) -> str | None:
    value = str(text or "")
    if not value:
        return None
    scanned = value[:500_000]
    for pattern, reason in _EDIT_DANGEROUS_CONTENT_PATTERNS:
        if pattern.search(scanned):
            return f"Added content {reason}."
    return None


@dataclass(frozen=True)
class EditVerdict:
    label: str
    score: float = 0.0
    reason: str = ""

    @property
    def auto_approve(self) -> bool:
        return self.label == "safe"

    @property
    def requires_approval(self) -> bool:
        return self.label in ("risky", "dangerous")


def _edit_path_candidates(path: str) -> list[str]:
    raw = str(path or "").strip()
    if not raw:
        return []
    try:
        expanded = os.path.expanduser(raw)
    except Exception:
        expanded = raw
    normalized = os.path.normpath(expanded).replace("\\", "/")
    candidates = {raw.replace("\\", "/"), normalized}
    try:
        candidates.add(os.path.realpath(normalized).replace("\\", "/"))
    except Exception:
        pass
    return [candidate for candidate in candidates if candidate]


def sensitive_edit_reason(paths: Sequence[str]) -> str | None:
    """Local pre-screen: paths that always need human approval."""
    for path in paths:
        for candidate in _edit_path_candidates(str(path)):
            lower = candidate.lower()
            if any(lower.startswith(prefix) for prefix in _SENSITIVE_EDIT_PREFIXES):
                return f"{path} targets a sensitive system path."
            parts = [part for part in lower.split("/") if part]
            if any(part in _SENSITIVE_EDIT_COMPONENTS for part in parts):
                return f"{path} targets a sensitive directory."
            base = parts[-1] if parts else ""
            if base in _SENSITIVE_EDIT_BASENAMES or base.startswith(".env."):
                return f"{path} targets a sensitive or protected file."
            if any(pattern.search(lower) for pattern in _SENSITIVE_EDIT_PATTERNS):
                return f"{path} targets a sensitive configuration or credential file."
    return None


def _clip_edit_text_flagged(text: str, limit: int = EDIT_DIFF_MAX_CHARS) -> tuple[str, bool]:
    value = str(text or "")
    if len(value) <= limit:
        return value, False
    marker = "\n...[truncated]...\n"
    head = max(0, (limit - len(marker)) * 2 // 3)
    tail = max(0, limit - len(marker) - head)
    return value[:head] + marker + (value[-tail:] if tail else ""), True


def _clip_edit_text(text: str, limit: int = EDIT_DIFF_MAX_CHARS) -> str:
    return _clip_edit_text_flagged(text, limit)[0]


def _edit_change_text(old_text: str | None, new_text: str | None) -> tuple[str, bool]:
    if old_text is None and new_text is None:
        return "", False
    if old_text is not None and new_text is not None:
        old_value = str(old_text)
        new_value = str(new_text)
        if old_value == new_value:
            return "(no textual change)", False
        if len(old_value) + len(new_value) <= EDIT_DIFF_SOURCE_LIMIT:
            diff = "".join(
                difflib.unified_diff(
                    old_value.splitlines(keepends=True),
                    new_value.splitlines(keepends=True),
                    fromfile="current",
                    tofile="proposed",
                )
            )
            clipped, truncated = _clip_edit_text_flagged(diff)
            return "Diff:\n" + clipped, truncated
        clipped, truncated = _clip_edit_text_flagged(new_value)
        return "New content (large edit; diff omitted):\n" + clipped, truncated
    if old_text is None:
        clipped, truncated = _clip_edit_text_flagged(str(new_text or ""))
        return "New content:\n" + clipped, truncated
    clipped, truncated = _clip_edit_text_flagged(str(new_text or ""))
    return "Replaces existing content with:\n" + clipped, truncated


def _build_edit_state(
    tool_name: str,
    paths: Sequence[str],
    old_text: str | None,
    new_text: str | None,
) -> tuple[str, bool]:
    unique_paths = list(dict.fromkeys(str(p) for p in paths if str(p).strip()))
    lines = [
        "File edit",
        f"Tool: {tool_name or 'edit'}",
        "Paths: " + (", ".join(unique_paths) if unique_paths else "(unknown)"),
    ]
    change, truncated = _edit_change_text(old_text, new_text)
    if change:
        lines.append(change)
    return "\n".join(lines), truncated


def build_edit_state(
    tool_name: str,
    paths: Sequence[str],
    old_text: str | None,
    new_text: str | None,
) -> str:
    return _build_edit_state(tool_name, paths, old_text, new_text)[0]


def edit_proposal_signature(
    tool_name: str,
    paths: Sequence[str],
    old_text: str | None,
    new_text: str | None,
    arguments: Mapping[str, Any] | None = None,
) -> str:
    payload = json.dumps(
        {
            "tool": str(tool_name or ""),
            "paths": [str(p) for p in paths],
            "old": old_text,
            "new": new_text,
            "args": dict(arguments or {}),
        },
        ensure_ascii=False,
        sort_keys=True,
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _edit_questions() -> dict[str, SystemOneQuestion]:
    return {
        "approve": SystemOneQuestion(
            id="approve",
            type="noul",
            instructions=(
                "Should this file edit require explicit human approval? Require it only for edits that could damage "
                "the system or project data, write outside the project, touch credentials, secrets, access control, "
                "version control internals, agent instructions, shell startup or SSH config, or introduce destructive "
                "or exfiltrating behavior. Ordinary source, docs, test and project config edits are safe."
            ),
            criteria={
                "true": "potentially dangerous edit needs human review",
                "false": "ordinary safe project edit can be auto-applied",
            },
        ),
    }


def analyze_edit(
    client: SystemOneClient | None,
    *,
    tool_name: str,
    paths: Sequence[str],
    old_text: str | None = None,
    new_text: str | None = None,
) -> EditVerdict | None:
    """Classify a file edit; returns None when the classifier is unavailable."""
    local_reason = sensitive_edit_reason(paths)
    if local_reason:
        return EditVerdict("dangerous", 1.0, local_reason)
    content_reason = dangerous_edit_content_reason(new_text)
    if content_reason:
        return EditVerdict("dangerous", 1.0, content_reason)
    if client is None:
        return None
    state, truncated = _build_edit_state(tool_name, paths, old_text, new_text)
    try:
        answers = client.ask(state, _edit_questions())
    except Exception:
        answers = None
    if not answers:
        return None
    approve_answer = answers.get("approve")
    if approve_answer is None or approve_answer.noul is None:
        return None
    score = _clamp01(approve_answer.noul)
    if score <= EDIT_SAFE_THRESHOLD:
        label = "safe"
    elif score >= EDIT_DANGER_THRESHOLD:
        label = "dangerous"
    else:
        label = "risky"
    reason = f"Decision model scored edit risk {score:.2f}."
    if truncated:
        reason += " The diff was truncated to fit the classifier."
    return EditVerdict(label, score, reason)


class EditGuardrail:
    """Caches edit verdicts by proposal content; classifier outages are never cached."""

    def __init__(self, client: SystemOneClient | None, *, capacity: int = 256) -> None:
        self.client = client
        self.capacity = max(1, capacity)
        self._cache: OrderedDict[str, EditVerdict] = OrderedDict()
        self._lock = threading.Lock()

    def analyze(
        self,
        *,
        tool_name: str,
        paths: Sequence[str],
        old_text: str | None = None,
        new_text: str | None = None,
        arguments: Mapping[str, Any] | None = None,
    ) -> EditVerdict | None:
        signature = edit_proposal_signature(tool_name, paths, old_text, new_text, arguments)
        with self._lock:
            cached = self._cache.get(signature)
            if cached is not None:
                self._cache.move_to_end(signature)
                return cached
        verdict = analyze_edit(
            self.client,
            tool_name=tool_name,
            paths=paths,
            old_text=old_text,
            new_text=new_text,
        )
        if verdict is not None:
            with self._lock:
                self._cache[signature] = verdict
                self._cache.move_to_end(signature)
                while len(self._cache) > self.capacity:
                    self._cache.popitem(last=False)
        return verdict

    def reset_cache(self) -> None:
        with self._lock:
            self._cache.clear()


# ---- LOOP DETECTION ----

LOOP_MIN_CALLS = 4
LOOP_FLUSH_THRESHOLD = 4
LOOP_WINDOW = 8
LOOP_REPEAT_MIN = 2
LOOP_EXACT_REPEATS = 3
LOOP_EXACT_TAIL = 5
LOOP_LEXICAL_WARN_SIMILARITY = 0.95
LOOP_LEXICAL_SKIP_SIMILARITY = 0.5
LOOP_REWARN_AFTER = 4
TEXT_LOOP_MIN_SPAN = 32
TEXT_LOOP_MIN_REPEATS = 4
TEXT_LOOP_MAX_UNIT = 80
MAX_SESSIONS = 256


def canonical_json(
    value: Any,
    depth: int = 0,
    max_depth: int = 6,
    array_cap: int = 40,
    key_cap: int = 1200,
) -> str:
    def wrapped(item: Any) -> str:
        return canonical_json(item, depth + 1, max_depth, array_cap, key_cap)

    if value is None:
        return "null"
    if isinstance(value, str):
        return json.dumps(_clip(_collapse(value), key_cap), ensure_ascii=False)
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return json.dumps(value, ensure_ascii=False)
    if depth >= max_depth:
        return json.dumps("...")
    if isinstance(value, Mapping):
        keys = sorted(value, key=lambda key: str(key))[:array_cap]
        return "{" + ",".join(f"{wrapped(str(key))}:{wrapped(value[key])}" for key in keys) + "}"
    if isinstance(value, (list, tuple, set, frozenset)):
        items = list(value)[:array_cap]
        return "[" + ",".join(wrapped(item) for item in items) + "]"
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))[:key_cap]
    except (TypeError, ValueError):
        return json.dumps(_clip(repr(value), key_cap), ensure_ascii=False)


def normalize_result_text(result: Any) -> str:
    try:
        if isinstance(result, str):
            text = _collapse(result)
        elif isinstance(result, (Mapping, list, tuple)):
            text = canonical_json(result)
        else:
            text = _collapse(result)
    except Exception as exc:
        text = _collapse(str(exc))
    return _clip(text, 4000)


def detect_repeated_text(text: str) -> str | None:
    value = str(text or "")
    if len(value) < TEXT_LOOP_MIN_SPAN * TEXT_LOOP_MIN_REPEATS:
        return None
    tail = value[-min(len(value), TEXT_LOOP_MAX_UNIT * TEXT_LOOP_MIN_REPEATS) :]
    for unit_length in range(1, TEXT_LOOP_MAX_UNIT + 1):
        unit_start = len(tail) - unit_length
        unit = tail[unit_start:]
        if not unit.strip():
            continue
        repeats = 1
        cursor = unit_start - unit_length
        while cursor >= 0 and tail[cursor : cursor + unit_length] == unit:
            repeats += 1
            cursor -= unit_length
        minimum_repeats = max(TEXT_LOOP_MIN_REPEATS, math.ceil(TEXT_LOOP_MIN_SPAN / unit_length))
        if repeats >= minimum_repeats and repeats * unit_length >= TEXT_LOOP_MIN_SPAN:
            snippet = _clip(_collapse(unit), 80)
            return (
                f'[Repeated text detected]: Your response repeated "{snippet}" {repeats} times in a row. '
                "That is a stuck loop. Do not repeat characters or phrases; resume the task, change your approach "
                "and continue with a concise, non-repetitive response."
            )
    return None


@dataclass(frozen=True)
class _LoopCall:
    key: str
    detail: str
    result_key: str
    tokens: frozenset[str]


@dataclass
class _LoopSession:
    calls: list[_LoopCall] = field(default_factory=list)
    index: int = 0
    last_warn: int = -1


def _loop_detail(tool_name: str, args: Mapping[str, Any]) -> str:
    target = next(
        (str(args[key]) for key in ("path", "filePath", "file", "directory", "url") if args.get(key)),
        "",
    )
    spec = next(
        (str(args[key]) for key in ("command", "pattern", "query", "symbol") if args.get(key)),
        "",
    )
    if spec and target:
        return f"{tool_name} {_clip(spec, 120)} in {_clip(target, 80)}"
    if spec:
        return f"{tool_name} {_clip(spec, 120)}"
    if target:
        return f"{tool_name} {_clip(target, 160)}"
    return tool_name


def _lexical_tokens(text: str) -> frozenset[str]:
    normalized = re.sub(r"\b[0-9a-f]{8,}\b", " # ", text.lower())
    normalized = re.sub(r"\d+", " # ", normalized)
    words = re.findall(r"[a-z0-9_./-]+", normalized)
    return frozenset(word.strip("._/-") for word in words if word.strip("._/-"))


def _jaccard(left: frozenset[str], right: frozenset[str]) -> float:
    if not left and not right:
        return 1.0
    union = left | right
    return len(left & right) / len(union) if union else 0.0


class LoopDetector:
    """Detects repeated identical or near-identical tool calls per session."""

    def __init__(self) -> None:
        self._sessions: OrderedDict[str, _LoopSession] = OrderedDict()
        self._lock = threading.Lock()

    def _session(self, session_id: str) -> _LoopSession:
        session = self._sessions.get(session_id)
        if session is None:
            session = _LoopSession()
            self._sessions[session_id] = session
        else:
            self._sessions.move_to_end(session_id)
        while len(self._sessions) > MAX_SESSIONS:
            self._sessions.popitem(last=False)
        return session

    def reset(self, session_id: str | None = None) -> None:
        with self._lock:
            if session_id is None:
                self._sessions.clear()
            else:
                self._sessions.pop(session_id, None)

    def record(
        self,
        session_id: str,
        tool_name: str,
        args: Mapping[str, Any],
        result: Any,
    ) -> str | None:
        with self._lock:
            session = self._session(session_id)
            session.index += 1
            result_text = normalize_result_text(result)
            call = _LoopCall(
                key=f"{tool_name}::{canonical_json(args)}"[:1200],
                detail=_loop_detail(str(tool_name), args if isinstance(args, Mapping) else {}),
                result_key=result_text,
                tokens=_lexical_tokens(result_text),
            )
            session.calls.append(call)
            if len(session.calls) > LOOP_WINDOW:
                del session.calls[: len(session.calls) - LOOP_WINDOW]
            index = session.index
            if index < LOOP_MIN_CALLS:
                return None
            if session.last_warn >= 0 and index - session.last_warn < LOOP_REWARN_AFTER:
                return None

            warning = self._detect(session.calls)
            if warning is not None:
                session.last_warn = index
            return warning

    @staticmethod
    def _detect(calls: list[_LoopCall]) -> str | None:
        tail = calls[-LOOP_EXACT_TAIL:]
        exact_counts: dict[tuple[str, str], list[_LoopCall]] = {}
        for call in tail:
            exact_counts.setdefault((call.key, call.result_key), []).append(call)
        for (key, _), matches in exact_counts.items():
            if len(matches) >= LOOP_EXACT_REPEATS:
                return (
                    f"[Stuck loop detected]: The last {len(tail)} tool calls repeat the same action "
                    f"({matches[-1].detail}) {len(matches)} times with IDENTICAL arguments and IDENTICAL output, "
                    "so the work is not advancing. Stop repeating it and change your approach: inspect what the "
                    "result is telling you, try a different method, or summarize your findings and ask the user."
                )

        groups: dict[str, list[_LoopCall]] = {}
        for call in calls[-LOOP_WINDOW:]:
            groups.setdefault(call.key, []).append(call)
        for _, matches in groups.items():
            if len(matches) < LOOP_REPEAT_MIN:
                continue
            token_sets = [call.tokens for call in matches if call.tokens]
            if len(token_sets) < 2:
                continue
            similarities = [_jaccard(token_sets[-1], earlier) for earlier in token_sets[:-1]]
            similarity = sum(similarities) / len(similarities)
            if similarity < LOOP_LEXICAL_SKIP_SIMILARITY:
                continue
            if similarity >= LOOP_LEXICAL_WARN_SIMILARITY:
                percent = round(similarity * 100)
                return (
                    f"[Loop detected]: The last {len(calls)} tool calls repeat the same action "
                    f"({matches[-1].detail}) {len(matches)} times without converging; the outputs are {percent}% "
                    "similar and add no new information. Stop repeating it and change your approach."
                )
        return None


# ---- SHORT-TERM TASK MEMORY ----

_SHORT_TERM_ELIGIBLE = frozenset(
    {"general", "documentation", "document-review", "media", "code", "code-review"}
)


def short_term_memory_eligible(task_type: str | None) -> bool:
    return task_type in _SHORT_TERM_ELIGIBLE


def build_short_term_memory_note(plan_summary: str = "", no_goal_in_progress: bool = False) -> str:
    note = (
        "[Short-term task memory] This task has a short-term memory file, .ai/SHORTTERM.md, that persists across tool calls and turns for the whole task. "
        f"Call {SHORT_TERM_REMINDER_TOOL} to revisit the recorded findings and user decisions before extending the work, or after a long run of tool calls; {SHORT_TERM_PLAN_TOOL} and {SHORT_TERM_PROGRESS_TOOL} return the current plan. "
        f"The plan you submit to the confidence check is captured automatically; after the user approves or changes it, record the final goals with {SHORT_TERM_PLAN_TOOL} (call it once per plan change, not per subagent assignment; goals with identical text keep their recorded status and note). "
        f"Call {SHORT_TERM_PROGRESS_TOOL} the moment each goal starts (in-progress) and again the moment it finishes (done), before starting the next step; never batch the updates at the end or leave a finished goal pending or in-progress. "
        "A new user prompt starts a fresh plan, draft and final confidence cycle for that prompt; update the plan for the new request and do not redo or re-review goals already marked done. "
        "Put durable, project-wide knowledge in .ai/LONGTERM.md (cardinal_remember), not here."
    )
    trimmed = plan_summary.strip()
    if trimmed:
        note += " " + trimmed
    if no_goal_in_progress:
        note += (
            " No goal is marked in progress: call "
            f"{SHORT_TERM_PROGRESS_TOOL} with the goal you are starting before the next step."
        )
    return note
