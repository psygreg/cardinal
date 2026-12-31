"""Tiny local-model enhancer for Hermes.

Stdlib-only adaptation of the OpenCode enhancer: a local-model gate, a
deterministic task router, compact prompt contracts, aggressive compaction and
extractive compression for web/shell tool output. Remote or unknown models are
left untouched, and every failure path fails open.
"""

from __future__ import annotations

import re
import shlex
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

TINY_MODEL_DEFAULT_CONTEXT = 8192
TINY_MODEL_MAX_USEFUL_CONTEXT = 16384
TINY_ENHANCER_MARKER = "[Tiny model mode]"
TINY_ENHANCER_COMPACT_MARKER = "[Tiny model]"
ENHANCER_MARKER = "[Tiny enhancer]"

MIN_CONTEXT = 2048
MAX_CONTEXT = 131072

_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "0.0.0.0"})
_LOCAL_PROVIDERS = (
    "ollama",
    "llama.cpp",
    "llamacpp",
    "lm studio",
    "lmstudio",
    "local",
)
_CTX_KB_RE = re.compile(r"(?<![0-9A-Za-z])([0-9]{1,4}(?:\.[0-9]+)?)\s*k(?![A-Za-z0-9])", re.I)
_CTX_DIGITS_RE = re.compile(r"(?<![0-9.])([0-9]{4,6})(?![0-9.])")
_SIZE_RE = re.compile(r"(?:^|[-_:/ ])([1-9][0-9]*(?:\.[0-9]+)?)\s*b(?![A-Za-z])", re.I)
_SMALL_NAMES = ("tinyllama", "smollm", "phi", "mini", "tiny", "small")

_TASK_TERMS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "code",
        (
            "code", "function", "bug", "error", "refactor", "implement", "test",
            "compile", "type check", "repository", "file", "edit", "patch", "git",
            "build", "lint", "class", "module", "api endpoint", "fix", "source",
        ),
    ),
    (
        "docs",
        (
            "documentation", "docs", "readme", "write guide", "guide", "explain",
            "tutorial", "reference", "changelog", "comment", "markdown", "summarize",
        ),
    ),
    (
        "web",
        (
            "web", "search online", "url", "fetch", "browse", "website", "page",
            "scrape", "latest news", "http", "https", "online",
        ),
    ),
    (
        "tools",
        (
            "tool", "terminal", "command", "shell", "run", "install", "configure",
            "settings", "plugin", "mcp", "debug tool", "execute",
        ),
    ),
)
_TASK_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (kind, re.compile(r"\b(?:" + "|".join(re.escape(t) for t in terms) + r")\b", re.I))
    for kind, terms in _TASK_TERMS
)
_TASK_KINDS = frozenset({"code", "docs", "web", "tools", "general"})

_UNIVERSAL = (
    "Work in one clear step at a time. Use one tool at a time with exact schema arguments. "
    "Never invent files, APIs, URLs, numbers or facts. Read a file before editing it and "
    "verify the result. Keep replies concise; no long preamble."
)
_UNIVERSAL_COMPACT = (
    "One step at a time. One tool at a time, exact schema arguments. Invent no files, APIs "
    "or URLs. Read before edit; verify after. Be concise; skip the preamble."
)
_GUIDANCE = {
    "code": (
        "For code work: name the exact file or command, give the smallest working change, "
        "show commands in one fenced block with no placeholders, and state how you verified it. "
        "For UI work use a quiet tinted neutral palette with one accent, a 4px spacing grid, one "
        "line icon set and no emoji or gradients/glows; keep real copy and data."
    ),
    "docs": (
        "For writing: follow the requested format and length, keep names, numbers and dates "
        "exact, and say what is missing instead of filling gaps. Write plain direct prose: cut "
        "stock AI phrases, filler, forced triads, binary contrasts and exaggerated claims; keep "
        "facts, quotations and code unchanged."
    ),
    "web": (
        "For web work: use a short query, prefer authoritative sources, note dates, cite only "
        "URLs from the results, and report conflicting sources."
    ),
    "tools": (
        "For tool use: copy argument names from the schema exactly, include every required "
        "argument, use paths as given, and read each result before choosing the next call."
    ),
    "general": "Answer the question directly; do not add unrelated advice.",
}
_FINAL_RULE = {
    "code": "Final rule: give one solution and one verification line; no alternatives.",
    "docs": "Final rule: output only the requested text; no restatement or commentary.",
    "web": "Final rule: cite only URLs from the input; never invent a URL or source.",
    "tools": "Final rule: call a tool only when needed, then give the concise answer.",
    "general": "Final rule: call tools only when needed, then give the concise answer.",
}
_COMPACT_GUIDANCE = {
    "code": "Exact paths/commands; smallest change; quiet neutral UI, 4px grid, no emoji/glows; verify.",
    "docs": "Requested format; exact names/numbers; plain direct prose, no AI filler or buzzwords; invent nothing.",
    "web": "Cite result URLs and dates; flag conflicts.",
    "tools": "Exact schema arguments; one tool at a time; read results.",
    "general": "Direct answer only.",
}
_COMPACT_FINAL = {
    "code": "Final rule: one fix, verified, no alternatives.",
    "docs": "Final rule: requested text only.",
    "web": "Final rule: cite only result URLs.",
    "tools": "Final rule: tool only if needed, then short answer.",
    "general": "Final rule: tool only if needed, then short answer.",
}
_REMINDER_HINT = {
    "code": "keep the change minimal and verify it",
    "docs": "keep the requested format and preserve exact facts",
    "web": "cite only URLs from the results",
    "tools": "copy exact schema arguments and read each result",
    "general": "answer directly",
}

_VOID_TYPES = frozenset({"tool_use", "tool_call", "tool_result", "thinking", "redacted_thinking"})
_READ_SHELL_COMMANDS = frozenset(
    {"cat", "head", "tail", "less", "more", "sed", "awk", "rg", "grep", "find",
     "ls", "tree", "stat", "file", "wc", "diff"}
)
_SKIP_TOOLS = frozenset(
    {"read", "read_file", "readfile", "edit", "write", "write_file", "patch",
     "apply_patch", "glob", "grep", "search_files", "semantic_search", "skill_view",
     "todo", "todo_write", "question", "task"}
)
_WEB_TOOLS = frozenset(
    {"web", "webfetch", "web_fetch", "websearch", "web_search", "search_web",
     "search", "google_search", "bing_search", "fetch", "curl", "wget", "browser",
     "browser_navigate", "browser_snapshot", "scrape", "url", "http"}
)
_SHELL_TOOLS = frozenset(
    {"terminal", "shell", "bash", "sh", "zsh", "exec", "execute", "command", "run",
     "run_command", "cmd"}
)

_STOPWORDS = frozenset(
    {"the", "and", "for", "with", "that", "this", "from", "your", "you", "are",
     "was", "were", "can", "could", "would", "should", "have", "has", "had",
     "not", "but", "into", "about", "what", "when", "where", "which", "who",
     "how", "why", "all", "any", "use", "using", "its"}
)
_TOKEN_RE = re.compile(r"[A-Za-z0-9_./:\\-]{2,}")
_SALIENT_RE = re.compile(
    r"\b(?:error|errors|fail|failed|failure|exception|warning|warn|traceback|panic|"
    r"denied|not found|timeout|timed out|refused|fatal)\b",
    re.I,
)
_LOCATION_RE = re.compile(r"(?:https?://|(?:^|\s)[~./][\w./-]+|/[\w./-]+|--[a-z][\w-]*|\$\s)", re.I)
_NUMBER_RE = re.compile(r"\b\d+(?:\.\d+)?\b")
_FACT_RE = re.compile(
    r"\b(?:decision|decided|agreed|chose|chosen|requirement|constraint|defaults?\s+to|"
    r"must\s+(?:run|use|stay|remain|be|keep)|(?:we|will)\s+use)\b",
    re.I,
)


# --- Locality and context ----------------------------------------------------


def is_local_host(url: str | None) -> bool:
    """True only for loopback-ish URLs; invalid or empty URLs are remote."""
    if not url or not isinstance(url, str):
        return False
    raw = url.strip()
    if not raw:
        return False
    try:
        parsed = urlsplit(raw)
        if not parsed.netloc:
            parsed = urlsplit("//" + raw)
        host = (parsed.hostname or "").lower().rstrip(".")
    except ValueError:
        return False
    if not host:
        return False
    return (
        host in _LOCAL_HOSTS
        or host.startswith("127.")
        or host.endswith(".local")
    )


def is_local_provider(provider: str | None) -> bool:
    """Recognize common local-server provider names."""
    if not provider or not isinstance(provider, str):
        return False
    lowered = provider.lower()
    return any(hint in lowered for hint in _LOCAL_PROVIDERS)


def detect_context_window(model: str | None, provider: str | None = None) -> int:
    """Deterministic window read from the model name; no network probe."""
    del provider  # Reserved for future provider hints.
    name = model.strip() if isinstance(model, str) else ""
    kb = _CTX_KB_RE.search(name)
    if kb:
        return min(MAX_CONTEXT, max(MIN_CONTEXT, int(float(kb.group(1)) * 1024)))
    for match in _CTX_DIGITS_RE.finditer(name):
        value = int(match.group(1))
        if MIN_CONTEXT <= value <= MAX_CONTEXT:
            return value
    return TINY_MODEL_DEFAULT_CONTEXT


def is_tiny_model(
    model: str | None,
    provider: str | None = None,
    base_url: str | None = None,
    route_locality: str | None = None,
    context_window: int | None = None,
) -> bool:
    """Gate the enhancer: local, named models only; remote models stay inert."""
    local = (
        route_locality == "loopback"
        or is_local_host(base_url)
        or is_local_provider(provider)
    )
    if not local:
        return False
    name = model.strip() if isinstance(model, str) else ""
    if not name:
        return False

    lowered = name.lower()
    effective = (
        detect_context_window(model, provider)
        if context_window is None
        else context_window
    )
    size_match = _SIZE_RE.search(lowered)
    if size_match:
        billions = float(size_match.group(1))
        if billions >= 14:
            return False
        if billions <= 9:
            return True
    if any(word in lowered for word in _SMALL_NAMES):
        return True
    # An unnamed size with a modest local window is treated as small.
    return effective <= 32768


# --- Routing -----------------------------------------------------------------


def task_kind_from_text(text: str) -> str:
    """Lexical router with a fixed code > docs > web > tools > general order."""
    value = text if isinstance(text, str) else ""
    if not value.strip():
        return "general"
    best_kind = "general"
    best_score = 0
    for kind, pattern in _TASK_PATTERNS:
        score = len(pattern.findall(value))
        if score > best_score:
            best_kind, best_score = kind, score
    return best_kind


def route_task_kind(task: str) -> str:
    """Accept a canonical kind verbatim, otherwise classify its text."""
    value = (task or "").strip().lower()
    if value in _TASK_KINDS:
        return value
    return task_kind_from_text(value)


# --- Prompt contracts --------------------------------------------------------


def build_tiny_enhancer_block(task_kind: str, *, compact: bool = False) -> str:
    """Build one short, task-specific rules block for a small model."""
    kind = task_kind if task_kind in _TASK_KINDS else "general"
    if compact:
        guidance = _COMPACT_GUIDANCE.get(kind, _COMPACT_GUIDANCE["general"])
        final = _COMPACT_FINAL.get(kind, _COMPACT_FINAL["general"])
        return f"{TINY_ENHANCER_COMPACT_MARKER}: {_UNIVERSAL_COMPACT} {guidance} {final}"
    guidance = _GUIDANCE.get(kind, _GUIDANCE["general"])
    final = _FINAL_RULE.get(kind, _FINAL_RULE["general"])
    return f"{TINY_ENHANCER_MARKER}: {_UNIVERSAL} {guidance} {final}"


def build_tiny_reminder(task_kind: str) -> str:
    """Two-sentence continuation reminder anchored to the marker."""
    kind = task_kind if task_kind in _TASK_KINDS else "general"
    hint = _REMINDER_HINT.get(kind, _REMINDER_HINT["general"])
    return (
        f"{TINY_ENHANCER_MARKER} Reminder: {hint}. "
        "Use only facts from the conversation, files and tool results; "
        "never invent files, APIs or URLs."
    )


def _message_text(message: Mapping[str, Any]) -> str:
    """Best-effort plain text from a string or list-of-parts message content."""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, Sequence) and not isinstance(content, (str, bytes)):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, Mapping):
                for key in ("text", "content", "value"):
                    value = part.get(key)
                    if isinstance(value, str):
                        parts.append(value)
                        break
        return "\n".join(parts)
    return ""


def ensure_tiny_prompt(
    messages: Sequence[Mapping[str, Any]],
    task_kind: str,
    *,
    compact: bool = False,
) -> list[dict[str, Any]]:
    """Inject the rules once, leaving already-marked conversations untouched."""
    copies: list[dict[str, Any]] = [dict(message) for message in messages]
    for message in copies:
        text = _message_text(message)
        if TINY_ENHANCER_MARKER in text or TINY_ENHANCER_COMPACT_MARKER in text:
            return copies

    block = build_tiny_enhancer_block(task_kind, compact=compact)
    for index, message in enumerate(copies):
        if str(message.get("role", "")).lower() != "system":
            continue
        content = message.get("content")
        if isinstance(content, list):
            updated = list(content)
            updated.append({"type": "text", "text": block})
        elif isinstance(content, str):
            updated = content + "\n\n" + block
        else:
            updated = block
        copies[index]["content"] = updated
        return copies
    copies.insert(0, {"role": "system", "content": block})
    return copies


# --- Compaction plan ---------------------------------------------------------


@dataclass
class TinyCompactionPlan:
    trigger_messages: int
    recent_messages: int
    tool_output_limit: int
    max_output_chars: int
    max_chars_per_message: int


def tiny_compaction_plan(context_window: int | None = None) -> TinyCompactionPlan:
    """Pick a tier from the model window; defaults to the 8k conservative plan."""
    try:
        raw = int(context_window) if context_window is not None else TINY_MODEL_DEFAULT_CONTEXT
    except (TypeError, ValueError):
        raw = TINY_MODEL_DEFAULT_CONTEXT
    effective = min(max(raw, MIN_CONTEXT), 65536)
    if effective <= 16384:
        return TinyCompactionPlan(16, 14, 1200, 4000, 4000)
    if effective <= 32768:
        return TinyCompactionPlan(24, 22, 2400, 6000, 6000)
    if effective <= 65536:
        return TinyCompactionPlan(28, 26, 3600, 8000, 8000)
    return TinyCompactionPlan(40, 36, 6000, 12000, 12000)


def _is_tool_part(part: Any) -> bool:
    return isinstance(part, Mapping) and str(part.get("type", "")).lower() in _VOID_TYPES


def is_structural_message(message: Mapping[str, Any]) -> bool:
    """Tool results and tool-only assistant turns can be discarded when aged out."""
    role = str(message.get("role", "")).lower()
    if role == "tool":
        return True
    if role != "assistant":
        return False
    content = message.get("content")
    has_tools = bool(message.get("tool_calls")) or bool(message.get("tool_invocations"))
    if not has_tools and isinstance(content, Sequence) and not isinstance(content, (str, bytes)):
        has_tools = any(_is_tool_part(part) for part in content)
    if not has_tools:
        return False
    if content is None:
        return True
    if isinstance(content, str):
        return not content.strip()
    if isinstance(content, Sequence) and not isinstance(content, (str, bytes)):
        return all(_is_tool_part(part) for part in content)
    return False


def _summary_line(message: Mapping[str, Any]) -> str:
    role = str(message.get("role", "unknown"))
    text = " ".join(_message_text(message).split())
    line = f"- {role}: {text or '(no content)'}"
    return line if len(line) <= 160 else line[:157] + "..."


def _clip_string(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    suffix = f"\n{ENHANCER_MARKER} Truncated long content."
    room = max_chars - len(suffix)
    if room < 16:
        return text[:max_chars]
    return text[:room] + suffix


def _clip_content_list(parts: Sequence[Any], max_chars: int) -> list[Any]:
    """Copy content parts, trimming text so one message stays bounded."""
    result: list[Any] = []
    remaining = max_chars
    for part in parts:
        if isinstance(part, str):
            if len(part) > remaining:
                part = part[: max(0, remaining - 3)] + "... "
                remaining = 0
            else:
                remaining -= len(part)
            result.append(part)
        elif isinstance(part, Mapping):
            copied = dict(part)
            for key in ("text", "content"):
                value = copied.get(key)
                if not isinstance(value, str):
                    continue
                if len(value) > remaining:
                    copied[key] = value[: max(0, remaining - 3)] + "..." 
                    remaining = 0
                else:
                    remaining -= len(value)
            result.append(copied)
        else:
            result.append(part)
    return result


def compact_request_messages(
    messages: Sequence[Mapping[str, Any]],
    plan: TinyCompactionPlan,
    *,
    client: Any = None,
    query: str | None = None,
) -> list[dict[str, Any]]:
    """Bound a tiny model's request: fold old prose, drop old tool noise, clip text."""
    if not messages:
        return []

    kept: list[Mapping[str, Any]]
    if len(messages) > plan.trigger_messages and plan.recent_messages > 0:
        cut = len(messages) - plan.recent_messages
        older, recent = list(messages[:cut]), list(messages[cut:])
        instructions = [
            m for m in older
            if str(m.get("role", "")).lower() in ("system", "developer")
        ]
        folded = [
            m for m in older
            if str(m.get("role", "")).lower() not in ("system", "developer")
            and not is_structural_message(m)
        ]
        kept = instructions
        if folded:
            lines = "\n".join(_summary_line(m) for m in folded[:12])
            summary = (
                f"[Tiny model compacted context] {len(folded)} earlier messages "
                f"summarized:\n{lines}"
            )
            limit = max(160, plan.max_output_chars)
            if len(summary) > limit:
                summary = summary[: limit - 3] + "..."
            kept.append({"role": "system", "content": summary})
        kept.extend(recent)
    else:
        kept = list(messages)

    output: list[dict[str, Any]] = []
    for message in kept:
        copied = dict(message)
        role = str(copied.get("role", "")).lower()
        content = copied.get("content")
        if isinstance(content, str):
            if role == "tool" and len(content) > plan.tool_output_limit:
                target = min(plan.tool_output_limit, plan.max_chars_per_message)
                try:
                    content = compress_tool_output(
                        content, max_chars=target, query=query, client=client
                    )
                except Exception:
                    pass  # Fail open: the clip below still bounds the result.
            if len(content) > plan.max_chars_per_message:
                content = _clip_string(content, plan.max_chars_per_message)
            copied["content"] = content
        elif isinstance(content, list):
            copied["content"] = _clip_content_list(content, plan.max_chars_per_message)
        output.append(copied)
    return output


# --- Tool-output compression -------------------------------------------------


def _hard_clip(text: str, max_chars: int) -> str:
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    if max_chars <= 20:
        return text[:max_chars]
    return text[: max_chars - 4] + " ..."


def _tokens(text: str) -> frozenset[str]:
    result: set[str] = set()
    for match in _TOKEN_RE.findall(text.lower()):
        if any(char.isalnum() for char in match) and match not in _STOPWORDS:
            result.add(match)
    return frozenset(result)


def _split_passages(text: str) -> list[str]:
    """Prefer lines for logs, paragraphs for prose; drop exact duplicates."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = [line.strip() for line in normalized.split("\n") if line.strip()]
    raw = lines if len(lines) > 24 else [
        block.strip() for block in re.split(r"\n\s*\n", normalized) if block.strip()
    ]
    passages: list[str] = []
    seen: set[str] = set()
    for value in raw:
        cleaned = re.sub(r"[ \t]+", " ", value).strip()
        if not cleaned or len(cleaned) < 8 or cleaned in seen:
            continue
        seen.add(cleaned)
        for start in range(0, len(cleaned), 2000):
            if len(passages) >= 400:
                return passages
            passages.append(cleaned[start : start + 2000])
    return passages


def _lexical_score(passage: str, query_tokens: frozenset[str]) -> float:
    tokens = _tokens(passage)
    overlap = len(query_tokens & tokens)
    denominator = max(1, min(len(query_tokens), len(tokens)))
    score = overlap / denominator
    if _SALIENT_RE.search(passage):
        score += 1.2
    if "http://" in passage or "https://" in passage:
        score += 0.8
    if _LOCATION_RE.search(passage):
        score += 0.4
    score += min(len(_NUMBER_RE.findall(passage)), 6) * 0.12
    return score


def _cosine(left: Sequence[float], right: Sequence[float]) -> float:
    if len(left) != len(right) or not left:
        return 0.0
    dot = sum(a * b for a, b in zip(left, right))
    norm_left = sum(a * a for a in left) ** 0.5
    norm_right = sum(b * b for b in right) ** 0.5
    if norm_left == 0 or norm_right == 0:
        return 0.0
    return dot / (norm_left * norm_right)


def _as_float_vectors(value: Any) -> list[list[float]]:
    if value is None:
        return []
    if hasattr(value, "tolist"):
        value = value.tolist()
    return [[float(number) for number in vector] for vector in list(value)]


def _semantic_scores(client: Any, query: str, passages: list[str]) -> list[float] | None:
    """Duck-typed embedder; any error falls back to lexical scoring."""
    try:
        query_vectors = _as_float_vectors(
            client.embed([query], task="search", roles=["query"])
        )
        doc_vectors = _as_float_vectors(
            client.embed(passages, task="search", roles=["document"] * len(passages))
        )
        if not query_vectors or len(doc_vectors) != len(passages):
            return None
        query_vector = query_vectors[0]
        return [_cosine(query_vector, vector) for vector in doc_vectors]
    except Exception:
        return None


def compress_tool_output(
    output: str,
    *,
    max_chars: int = 1800,
    query: str | None = None,
    client: Any = None,
) -> str:
    """Extractively compress a long tool result; never raise."""
    text = output if isinstance(output, str) else str(output or "")
    before = len(text)
    try:
        limit = max(120, int(max_chars))
    except (TypeError, ValueError):
        limit = 1800
    if before <= limit:
        return text

    try:
        passages = _split_passages(text)
        if not passages:
            return _hard_clip(text, limit)
        query_tokens = _tokens(query or "")
        semantic = None
        if client is not None and query and query.strip():
            semantic = _semantic_scores(client, query.strip(), passages)
        scores = [
            (semantic[index] if semantic is not None else 0.0)
            + _lexical_score(passage, query_tokens) * (0.1 if semantic else 1.0)
            for index, passage in enumerate(passages)
        ]

        reserve = len(
            f"\n{ENHANCER_MARKER} Long output compressed from {before} to {before} chars."
        )
        budget = max(80, limit - reserve)
        head_cap = int(budget * 0.25)
        tail_cap = int(budget * 0.25)
        chosen: dict[int, str] = {}
        used = 0

        def take(index: int, cap: int) -> int:
            nonlocal used
            if index in chosen or used >= cap:
                return used
            piece = passages[index]
            room = cap - used
            if len(piece) + 1 > room:
                if room < 20:
                    return used
                piece = piece[: room - 4] + "..."
            chosen[index] = piece
            used += len(piece) + 1
            return used

        for index in range(len(passages)):
            if used >= head_cap:
                break
            take(index, head_cap)
        for index in range(len(passages) - 1, -1, -1):
            if used >= head_cap + tail_cap:
                break
            take(index, head_cap + tail_cap)
        for index in sorted(range(len(passages)), key=lambda i: scores[i], reverse=True):
            if used >= budget:
                break
            take(index, budget)

        ordered = sorted(chosen)
        body_parts: list[str] = []
        previous = -1
        for index in ordered:
            if previous >= 0 and index > previous + 1:
                body_parts.append("...")
            body_parts.append(chosen[index])
            previous = index
        body = "\n".join(body_parts)
        if len(body) > budget:
            body = body[: max(0, budget - 3)] + "..."

        size = len(body)
        for _ in range(2):
            suffix = f"\n{ENHANCER_MARKER} Long output compressed from {before} to {size} chars."
            actual = len(body) + len(suffix)
            if actual == size:
                break
            size = actual
        result = body + suffix
        return _hard_clip(result, limit) if len(result) > limit else result
    except Exception:
        return _hard_clip(text, limit)


def is_file_reading_shell(command: str) -> bool:
    """True for simple read-only shell pipelines; these skip compression."""
    if not isinstance(command, str) or not command.strip():
        return False
    segments = re.split(r"\|+|&&+|;+", command.strip())
    found = False
    for segment in segments:
        segment = segment.strip()
        if not segment:
            continue
        try:
            tokens = shlex.split(segment)
        except ValueError:
            tokens = segment.split()
        if not tokens:
            continue
        first = tokens[0].rsplit("/", 1)[-1].lower()
        if first not in _READ_SHELL_COMMANDS:
            return False
        found = True
    return found


def should_compress_tool_output(
    tool_name: str,
    args: Mapping[str, Any] | None = None,
) -> bool:
    """Compress web and nontrivial shell results; protect local file tools."""
    name = " ".join((tool_name or "").strip().lower().replace("-", "_").split())
    if not name or name in _SKIP_TOOLS or name.startswith(("cardinal_", "skill_")):
        return False
    if name in _WEB_TOOLS:
        return True
    if name not in _SHELL_TOOLS:
        return False
    if isinstance(args, Mapping):
        for key in ("command", "cmd", "script", "code", "input", "text"):
            value = args.get(key)
            if isinstance(value, str) and value.strip():
                return not is_file_reading_shell(value.strip())
    return True


def enhance_tool_result(
    tool_name: str,
    args: Mapping[str, Any] | None,
    output: str,
    *,
    max_chars: int = 1800,
    query: str | None = None,
    client: Any = None,
) -> str:
    """Compress an eligible tool result, leaving everything else byte-identical."""
    if not should_compress_tool_output(tool_name, args) or len(output) <= max_chars:
        return output
    if isinstance(args, Mapping):
        for key in ("command", "cmd", "script", "code", "input", "text"):
            value = args.get(key)
            if isinstance(value, str) and is_file_reading_shell(value.strip()):
                return output
    return compress_tool_output(output, max_chars=max_chars, query=query, client=client)


def extract_fact_lines(text: str, limit: int = 8) -> list[str]:
    """Recover explicit decisions, constraints and defaults from prose."""
    lines: list[str] = []
    seen: set[str] = set()
    for raw in re.split(r"(?<=[.!?])\s+|\n+", text if isinstance(text, str) else ""):
        sentence = re.sub(r"^\s*\[(?:user|assistant|system|tool)\]:\s*", "", raw)
        sentence = " ".join(sentence.split())
        if len(sentence) < 20 or len(sentence) > 400 or not _FACT_RE.search(sentence):
            continue
        key = sentence.lower()
        if key in seen:
            continue
        seen.add(key)
        lines.append("- " + (sentence[:237] + "..." if len(sentence) > 240 else sentence))
        if len(lines) >= limit:
            break
    return lines
