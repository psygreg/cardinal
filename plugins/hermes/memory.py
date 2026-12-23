"""Hermes-side memory files, task scratchpad and semantic answer cache.

Only the Python standard library is used; embedding and configuration concerns
live in :mod:`.embeddings` and :mod:`.config`. All persistence is bounded, and
memory reads never create files as a side effect.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from .config import EmbeddingsConfig
from .embeddings import EmbeddingClient, classify_candidate, cosine_similarity, select_relevant


# ---------------------------------------------------------------------------
# Durable-memory policy. Keep categories describe durable project knowledge;
# drop categories describe work performed during a session.
# ---------------------------------------------------------------------------

KEEP_CATEGORIES: dict[str, str] = {
    "architecture": "Architectural structure, module boundaries or a chosen design/approach",
    "convention": "Repository coding conventions, naming rules, style or workflow standards",
    "gotcha": "Known bugs, pitfalls, error causes or non-obvious constraints to honor",
    "environment": "Environment or configuration details — versions, paths, ports, env vars, dependencies",
    "contract": "Defined or changed APIs, data shapes, schemas, contracts or key signatures",
    "preference": "Stable user or project preference that guides future work",
}

DROP_CATEGORIES: dict[str, str] = {
    "intent": "A task goal, plan, intention or future action to perform",
    "progress": "Progress, completed work, status update or what was just done",
    "output": "Generated result, answer summary, tool output or verification message",
    "request": "A request, question, instruction or task prompt from the user",
    "observation": "A transient observation, reading, command output or exploratory note",
}

LONGTERM_REL = Path(".ai/LONGTERM.md")
LONGTERM_HEADER = (
    "# LONGTERM\n\n"
    "<!-- Project long-term memory read by Cardinal. Facts are appended automatically "
    "and can be edited by hand. -->\n"
)
MEMORY_CHUNK_MAX_CHARS = 2000
MEMORY_READ_MAX_BYTES = 2 * 1024 * 1024
MEMORY_RETRIEVE_MAX_UNITS = 400
MEMORY_RETRIEVE_MAX_LINES = 12
MEMORY_RETRIEVE_MAX_CHARS = 1800
MEMORY_CAPTURE_MAX_FACTS = 6
MEMORY_CANDIDATES_PER_PASS = 48

SHORTTERM_REL = Path(".ai/SHORTTERM.md")
SHORTTERM_HEADER = (
    "# SHORTTERM\n\n"
    "<!-- Short-term task memory read and written by Cardinal. It holds the plan, goal progress, "
    "user decisions and findings for the current task; it accumulates until a different session "
    "takes ownership. Durable project knowledge belongs in .ai/LONGTERM.md instead. -->\n"
)
MAX_GOALS = 24
GOAL_MAX_CHARS = 300
MAX_FINDINGS = 1000
FINDING_MAX_CHARS = 500
FINDINGS_TOTAL_CHARS = 512000
FINDINGS_PER_PASS = 24

_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_HEADING_RE = re.compile(r"^#{1,2}\s+(.+?)\s*$")
_ANY_HEADING_RE = re.compile(r"^#{1,6}\s+")
_BULLET_RE = re.compile(r"(?:[-*+]|\d+[.)])\s+")
_BRACKET_LABEL_RE = re.compile(r"^\[([^\]]{1,32})\]\s*")
_COLON_LABEL_RE = re.compile(r"^([a-z][a-z_-]{2,31}):\s+")
_WORD_TOKEN_RE = re.compile(r"[a-z0-9_./-]{4,}")
_NUMBER_RE = re.compile(r"\d+(?:\.\d+)?")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")

_PROSE_BUFFER_CHARS = 900
_PROSE_HARD_SPLIT_CHARS = 1800
_MEMORY_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "that", "this", "from", "into", "when", "where",
        "have", "has", "had", "are", "was", "were", "will", "would", "should", "could",
        "can", "may", "not", "but", "its", "their", "there", "them", "they", "you",
        "your", "our", "use", "uses", "used", "using", "now", "still", "only", "also",
        "than", "then", "over", "under", "after", "before", "between", "about",
        "default", "defaults", "changed", "change", "updated", "update",
    }
)
_MEMORY_CHANGE_RE = re.compile(
    r"\b(?:now|no longer|instead of|changed to|replaced|deprecated|updated|removed)\b", re.I
)
_MEMORY_POLARITY_RE = re.compile(r"\b(?:not|never|without|cannot|can't|no)\b", re.I)

# Durable-fact lexical gates. Imperative sentences are deliberately exempt from
# the progress gate so a durable instruction with a status word can still be
# sent to the semantic classifier.
_JUNK_SECRET_RE = re.compile(
    r"(?:api[_-]?key|access[_-]?token|secret|password|passwd|authorization|bearer)"
    r"[\s:=]+[A-Za-z0-9_./+-]{8,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{16,}\b",
    re.I,
)
_JUNK_NARRATION_RE = re.compile(
    r"\b(?:i|we|he|she|they)\s+(?:did|just|now|already|simply)\b"
    r"|\b(?:i|we|he|she|they)\s+(?:have|has|had|was|were)\s+(?:just|already)\b",
    re.I,
)
_JUNK_FUTURE_RE = re.compile(
    r"\b(?:will|shall|should|going to|plan to|plans to|next step|upcoming|later|tomorrow)\b", re.I
)
_JUNK_PROGRESS_RE = re.compile(
    r"\b(?:done|finished|completed|updated|started|committed|staged|verified|fixed|implemented|"
    r"launched|rewritten|just now)\b",
    re.I,
)
_JUNK_TASK_RE = re.compile(
    r"\b(?:the task is|this task is|goal is to|the request is|user asked|user wants|"
    r"we need to|i need to|next action)\b",
    re.I,
)
_JUNK_TOOL_RE = re.compile(
    r"\b(?:exit code|stdout|stderr|traceback|stack trace|http/1\.)\b"
    r"|\b(?:curl|wget)\s+"
    r"|^\s*(?:tool|command|output|log|debug)\s*:",
    re.I,
)
_JUNK_CODE_RE = re.compile(r"```|<[a-z][\w-]*[\s/>]|^\s*(?:def |class |import |from |const |let |fn )", re.I)
_JUNK_PATH_ONLY_RE = re.compile(r"^(?:[./~][\w./~+-]+|[\w.-]+/[\w./-]+)[,.;:]*$")
_JUNK_SHELL_RE = re.compile(r"^(?:\$|>|sudo\b|bun\s|npm\s|npx\s|pip\s|git\s|cargo\s|python3?\s)")
_JUNK_FRAGMENT_END_RE = re.compile(
    r"\b(?:of|to|in|for|with|and|or|the|a|an|from|by|as|at|on|into|that|which|when|where|via|per)\s*[.!?]*$",
    re.I,
)
_DURABLE_IMPERATIVE_RE = re.compile(
    r"^(?:use|keep|avoid|prefer|ensure|check|run|add|remove|update|change|set|write|read|"
    r"create|store|place|put|call|store|pass|serialize|route|initialize|configure)\b",
    re.I,
)
_SENTENCE_VERB_RE = re.compile(
    r"\b(?:is|are|was|were|be|been|has|have|had|do|does|can|could|may|might|must|use|uses|"
    r"used|run|runs|keep|keeps|kept|add|adds|remove|removes|prefer|prefers|avoid|avoids|"
    r"ensure|ensures|check|checks|update|updates|change|changes|set|sets|write|writes|read|"
    r"reads|create|creates|store|stores|contain|contains|need|needs|require|requires|"
    r"support|supports|allow|allows|provide|provides|work|works|belong|belongs|apply|"
    r"applies|follow|follows|return|returns|handle|handles|own|owns|target|targets|"
    r"live|lives|define|defines|depend|depends)\b",
    re.I,
)

_KNOWN_BUCKETS = frozenset(KEEP_CATEGORIES) | frozenset(DROP_CATEGORIES)


def _ws(value: object) -> str:
    """Collapse all whitespace runs to one space."""
    return re.sub(r"\s+", " ", "" if value is None else str(value)).strip()


def _clip(value: object, limit: int) -> str:
    text = _ws(value)
    return text if len(text) <= limit else text[:limit].rstrip()


def _norm(text: object) -> str:
    return _ws(text).lower()


def _strip_leading_bullet(text: str) -> str:
    value = text.strip()
    match = _BULLET_RE.match(value)
    return value[match.end():].strip() if match else value


def _strip_bucket_label(text: str) -> str:
    """Remove digest bucket labels such as ``architecture:`` or ``[gotcha]``."""
    value = text.strip()
    bracket = _BRACKET_LABEL_RE.match(value)
    if bracket and re.fullmatch(r"[A-Za-z][A-Za-z _-]*", bracket.group(1)):
        value = value[bracket.end():].strip()
    else:
        colon = _COLON_LABEL_RE.match(value)
        if colon and colon.group(1).lower() in _KNOWN_BUCKETS:
            value = value[colon.end():].strip()
    return value


def _content_tokens(text: str) -> set[str]:
    tokens: set[str] = set()
    for raw in _WORD_TOKEN_RE.findall(_norm(text)):
        token = raw.strip("./-_")
        if len(token) >= 4 and token not in _MEMORY_STOPWORDS:
            tokens.add(token)
    return tokens


def _jaccard(left: set[str], right: set[str]) -> float:
    if not left or not right:
        return 0.0
    return len(left & right) / len(left | right)


# ---------------------------------------------------------------------------
# Long-term project memory (.ai/LONGTERM.md)
# ---------------------------------------------------------------------------


@dataclass
class MemoryChunk:
    title: str
    text: str


@dataclass
class _MemoryUnit:
    text: str
    start: int
    end: int
    bullet: bool


def parse_memory_chunks(text: str) -> list[MemoryChunk]:
    """Split a Markdown memory file into deduplicated, bounded retrieval units."""
    clean = _COMMENT_RE.sub("", text)
    title = "General"
    paragraph: list[str] = []
    blocks: list[str] = []
    buffer = ""
    chunks: list[MemoryChunk] = []
    seen: set[tuple[str, str]] = set()

    def push(chunk_title: str, value: str) -> None:
        value = value.strip()
        if not value:
            return
        key = (_norm(chunk_title), _norm(value))
        if key in seen:
            return
        seen.add(key)
        chunks.append(MemoryChunk(chunk_title, value))

    def flush_paragraph() -> None:
        value = "\n".join(paragraph).strip()
        paragraph.clear()
        if value:
            blocks.append(value)

    def flush_buffer() -> None:
        nonlocal buffer
        if buffer.strip():
            push(title, buffer.strip())
        buffer = ""

    for raw in clean.splitlines():
        line = raw.strip()
        if not line:
            flush_paragraph()
            continue
        heading = _HEADING_RE.match(line)
        if heading:
            flush_paragraph()
            flush_buffer()
            title = _ws(heading.group(1)) or "General"
            continue
        bullet = _BULLET_RE.match(line)
        if bullet:
            flush_paragraph()
            flush_buffer()
            fact = _strip_bucket_label(line[bullet.end():].strip())
            if fact:
                push(title, fact)
            continue
        paragraph.append(line)
    flush_paragraph()

    for block in blocks:
        if buffer and len(buffer) + len(block) + 2 > _PROSE_BUFFER_CHARS:
            flush_buffer()
        if len(block) > _PROSE_HARD_SPLIT_CHARS:
            flush_buffer()
            for start in range(0, len(block), _PROSE_HARD_SPLIT_CHARS):
                push(title, block[start:start + _PROSE_HARD_SPLIT_CHARS])
            continue
        buffer = f"{buffer}\n{block}" if buffer else block
        while len(buffer) > _PROSE_HARD_SPLIT_CHARS:
            push(title, buffer[:_PROSE_HARD_SPLIT_CHARS])
            buffer = buffer[_PROSE_HARD_SPLIT_CHARS:]
    flush_buffer()
    return chunks[:2000]


def _parse_memory_units(text: str) -> list[_MemoryUnit]:
    """Locate removable bullets and prose paragraphs by line index."""
    lines = text.splitlines()
    units: list[_MemoryUnit] = []
    paragraph: list[str] = []
    paragraph_start = 0
    in_comment = False

    def flush_paragraph() -> None:
        if paragraph:
            value = _ws("\n".join(paragraph))
            if value:
                units.append(_MemoryUnit(value, paragraph_start, paragraph_start + len(paragraph), False))
            paragraph.clear()

    for index, raw in enumerate(lines):
        line = raw.strip()
        if in_comment:
            if "-->" in line:
                in_comment = False
            continue
        if "<!--" in line:
            flush_paragraph()
            if "-->" not in line.split("<!--", 1)[1]:
                in_comment = True
            continue
        if not line:
            flush_paragraph()
            continue
        if _ANY_HEADING_RE.match(line):
            flush_paragraph()
            continue
        bullet = _BULLET_RE.match(line)
        if bullet:
            flush_paragraph()
            value = _strip_bucket_label(line[bullet.end():].strip())
            if value:
                units.append(_MemoryUnit(value, index, index + 1, True))
            continue
        if not paragraph:
            paragraph_start = index
        paragraph.append(line)
    flush_paragraph()
    return units


def _remove_memory_lines(text: str, units: Sequence[_MemoryUnit]) -> str:
    remove: set[int] = set()
    for unit in units:
        remove.update(range(unit.start, unit.end))
    newline = "\r\n" if "\r\n" in text else "\n"
    kept = [line for index, line in enumerate(text.splitlines()) if index not in remove]
    while kept and not kept[-1].strip():
        kept.pop()
    return newline.join(kept) + newline


def _longterm_duplicate(new: str, old: str) -> bool:
    left, right = _norm(new), _norm(old)
    if not left or not right:
        return False
    if left == right:
        return True
    new_tokens, old_tokens = _content_tokens(left), _content_tokens(right)
    if new_tokens and old_tokens:
        if len(new_tokens & old_tokens) / min(len(new_tokens), len(old_tokens)) >= 0.85:
            return True
    if len(left) >= 24 and left in right:
        return True
    if len(right) >= 24 and right in left:
        return True
    return False


class ProjectMemory:
    """Manages ``.ai/LONGTERM.md`` for one project root."""

    def __init__(self, root: str | Path) -> None:
        self._root = Path(root)
        self._lock = threading.RLock()
        self._chunk_stat: tuple[int, int] | None = None
        self._chunks: list[MemoryChunk] = []

    @property
    def root(self) -> Path:
        return self._root

    @property
    def ai_directory(self) -> Path:
        return self._root / ".ai"

    @property
    def enabled(self) -> bool:
        return self.ai_directory.is_dir()

    @property
    def path(self) -> Path:
        return self._root / LONGTERM_REL

    @property
    def exists(self) -> bool:
        return self.path.is_file()

    def ensure_file(self) -> bool:
        if not self.enabled:
            return False
        with self._lock:
            if self.path.is_file():
                return True
            try:
                with self.path.open("x", encoding="utf-8") as handle:
                    handle.write(LONGTERM_HEADER)
            except FileExistsError:
                return True
            except OSError:
                return False
            self.invalidate_cache()
            return True

    def invalidate_cache(self) -> None:
        self._chunk_stat = None
        self._chunks = []

    def load_chunks(self) -> list[MemoryChunk]:
        if not self.enabled or not self.exists:
            return []
        try:
            stat = self.path.stat()
        except OSError:
            return []
        if stat.st_size > MEMORY_READ_MAX_BYTES:
            return []
        signature = (stat.st_mtime_ns, stat.st_size)
        if signature == self._chunk_stat:
            return self._chunks
        try:
            text = self.path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return []
        chunks = parse_memory_chunks(text)
        self._chunk_stat = signature
        self._chunks = chunks
        return chunks

    def retrieve(
        self,
        client: EmbeddingClient,
        query: str,
        *,
        top_k: int | None = None,
        min_score: float | None = None,
    ) -> str | None:
        if not self.enabled or not query or not query.strip():
            return None
        chunks = self.load_chunks()[-MEMORY_RETRIEVE_MAX_UNITS:]
        if not chunks:
            return None
        documents = [f"{chunk.title}\n{chunk.text}" for chunk in chunks]
        try:
            matches = select_relevant(
                client,
                query.strip(),
                documents,
                top_k=4 if top_k is None else top_k,
                min_score=0.3 if min_score is None else min_score,
                task="search",
                stable=True,
            )
        except Exception:
            return None
        if not matches:
            return None

        lines: list[str] = []
        used = 0
        for index, _score in matches:
            if not 0 <= index < len(chunks):
                continue
            if len(lines) >= MEMORY_RETRIEVE_MAX_LINES:
                break
            chunk = chunks[index]
            text = _ws(chunk.text)
            room = MEMORY_RETRIEVE_MAX_CHARS - used
            if room <= 0:
                break
            prefix = f"- [{chunk.title}] "
            allowance = room - len(prefix) - 1
            if allowance <= 0:
                break
            if len(text) > allowance:
                text = text[:allowance].rstrip()
            line = prefix + text
            lines.append(line)
            used += len(line) + 1
        if not lines:
            return None
        intro = (
            "[Project long-term memory] Relevant facts from .ai/LONGTERM.md "
            "(the file remains available to read and edit):\n"
        )
        suffix = (
            "\nUse cardinal_forget if a fact is obsolete; semantic similarity alone never deletes it."
        )
        return intro + "\n".join(lines) + suffix

    def _prune_units(
        self, client: EmbeddingClient, fact: str, units: Sequence[_MemoryUnit]
    ) -> tuple[list[_MemoryUnit], str]:
        """Return (facts to delete, error). Called with the write lock held."""
        candidates = [unit for unit in units if unit.bullet and unit.text][-MEMORY_RETRIEVE_MAX_UNITS:]
        texts = [unit.text for unit in candidates]
        try:
            vectors = client.embed(
                [fact] + texts,
                task="search",
                roles=["query"] + ["document"] * len(texts),
                stable=False,
            )
        except Exception:
            return [], "Embeddings unavailable; fact was not stored because pruning could not be checked."
        if not vectors or len(vectors) != len(texts) + 1 or not vectors[0] or any(not vector for vector in vectors[1:]):
            return [], "Embeddings unavailable; fact was not stored because pruning could not be checked."

        scored: list[tuple[float, _MemoryUnit]] = []
        for unit, vector in zip(candidates, vectors[1:]):
            score = cosine_similarity(vectors[0], vector)
            if score >= 0.55:
                scored.append((score, unit))
        scored.sort(key=lambda item: item[0], reverse=True)
        selected = [item for item in scored if item[0] >= 0.6][:8]

        change_cue = bool(_MEMORY_CHANGE_RE.search(fact))
        new_polarity = bool(_MEMORY_POLARITY_RE.search(fact))
        new_tokens = _content_tokens(fact)
        removed: list[_MemoryUnit] = []
        for _score, unit in selected:
            if len(removed) >= 3:
                break
            if not new_tokens or not (_content_tokens(unit.text) & new_tokens):
                continue
            opposite = new_polarity != bool(_MEMORY_POLARITY_RE.search(unit.text))
            if not change_cue and not opposite:
                continue
            if unit.start not in {existing.start for existing in removed}:
                removed.append(unit)
        return removed, ""

    def _append_facts(
        self,
        facts: Sequence[str],
        *,
        session_id: str,
        prune: bool,
        client: EmbeddingClient | None,
        now: datetime | None,
    ) -> dict[str, object]:
        result: dict[str, object] = {"written": [], "skipped": [], "pruned": [], "error": ""}
        if not self.enabled:
            result["error"] = "Project memory is disabled because this project has no .ai/ directory."
            return result
        prepared: list[str] = []
        for raw in facts:
            fact = _clip(_strip_bucket_label(raw), 900)
            if fact and fact not in prepared:
                prepared.append(fact)
        if not prepared:
            return result

        timestamp = (now or datetime.now()).strftime("%Y-%m-%d %H:%M")
        session = (session_id or "").strip()[:8] or "unknown"
        with self._lock:
            existing = ""
            try:
                if self.path.is_file():
                    existing = self.path.read_text(encoding="utf-8", errors="replace")
            except OSError as exc:
                result["error"] = str(exc)
                return result

            units = _parse_memory_units(existing)
            stored = [unit.text for unit in units]
            stored.extend(chunk.text for chunk in self.load_chunks())
            written: list[str] = []
            skipped: list[str] = []
            for fact in prepared:
                if any(_longterm_duplicate(fact, old) for old in stored):
                    skipped.append(fact)
                    continue
                written.append(fact)
                stored.append(fact)
            result["skipped"] = skipped
            if not written:
                return result

            # Pruning is checked only for facts that will really be written; a
            # failed embedding check fails closed instead of losing the fact.
            if prune:
                if client is None:
                    result["error"] = "Embeddings unavailable; fact was not stored because pruning could not be checked."
                    result["written"] = []
                    return result
                all_units = _parse_memory_units(existing)
                pruned: list[_MemoryUnit] = []
                for fact in written:
                    to_remove, error = self._prune_units(client, fact, all_units)
                    if error:
                        result["error"] = error
                        result["written"] = []
                        return result
                    pruned.extend(to_remove)
                if pruned:
                    existing = _remove_memory_lines(existing, pruned)
                    result["pruned"] = [unit.text for unit in pruned]

            base = existing.rstrip()
            if not base:
                base = LONGTERM_HEADER.rstrip()
            section = f"\n## {timestamp} — session {session}\n" + "".join(f"- {fact}\n" for fact in written)
            try:
                self.path.write_text(base + section, encoding="utf-8")
            except OSError as exc:
                result["error"] = str(exc)
                result["written"] = []
                return result
            self.invalidate_cache()
            result["written"] = written
            return result

    def remember(
        self,
        client: EmbeddingClient,
        fact: str,
        *,
        session_id: str = "",
        prune: bool = False,
        now: datetime | None = None,
    ) -> dict[str, object]:
        return self._append_facts(
            [fact], session_id=session_id, prune=prune, client=client, now=now
        )

    def forget(self, client: EmbeddingClient | None, query: str) -> dict[str, object]:
        result: dict[str, object] = {"removed": [], "candidates": [], "error": ""}
        needle = _norm(query)
        if not self.enabled:
            result["error"] = "Project memory is disabled because this project has no .ai/ directory."
            return result
        if not self.exists:
            result["error"] = "Project memory file does not exist."
            return result
        if not needle:
            result["error"] = "No fact was supplied."
            return result

        with self._lock:
            try:
                text = self.path.read_text(encoding="utf-8", errors="replace")
            except OSError as exc:
                result["error"] = str(exc)
                return result
            units = _parse_memory_units(text)
            if not units:
                return result

            matches = [unit for unit in units if _norm(unit.text) == needle]
            if not matches:
                partial = [
                    unit for unit in units
                    if (len(needle) >= 8 and needle in _norm(unit.text))
                    or (len(_norm(unit.text)) >= 16 and _norm(unit.text) in needle)
                ]
                if len(partial) == 1:
                    matches = partial
                elif len(partial) > 1:
                    result["candidates"] = [unit.text for unit in partial[:5]]
                    return result

            if matches:
                try:
                    self.path.write_text(_remove_memory_lines(text, matches), encoding="utf-8")
                except OSError as exc:
                    result["error"] = str(exc)
                    return result
                self.invalidate_cache()
                result["removed"] = [unit.text for unit in matches]
                return result

            scan = units[-500:]
            if client is None:
                result["error"] = "Embeddings unavailable; no matching fact was found."
                return result
            try:
                vectors = client.embed(
                    [query.strip()] + [unit.text for unit in scan],
                    task="search",
                    roles=["query"] + ["document"] * len(scan),
                    stable=True,
                )
            except Exception:
                result["error"] = "Embeddings unavailable; no matching fact was found."
                return result
            if not vectors or len(vectors) != len(scan) + 1 or not vectors[0]:
                result["error"] = "Embeddings unavailable; no matching fact was found."
                return result
            scored: list[tuple[float, str]] = []
            for unit, vector in zip(scan, vectors[1:]):
                if not vector:
                    continue
                score = cosine_similarity(vectors[0], vector)
                if score >= 0.55:
                    scored.append((score, unit.text))
            scored.sort(key=lambda item: item[0], reverse=True)
            seen: set[str] = set()
            candidates: list[str] = []
            for _score, label in scored:
                if label in seen:
                    continue
                seen.add(label)
                candidates.append(label)
                if len(candidates) >= 5:
                    break
            result["candidates"] = candidates
            return result

    def capture(
        self,
        client: EmbeddingClient | None,
        messages: Sequence[Mapping[str, Any]],
        *,
        session_id: str = "",
        now: datetime | None = None,
    ) -> int | None:
        if not self.enabled:
            return 0
        facts = extract_durable_facts(client, messages, max_facts=MEMORY_CAPTURE_MAX_FACTS)
        if facts is None:
            return None
        if not facts:
            return 0
        outcome = self._append_facts(
            facts, session_id=session_id, prune=False, client=client, now=now
        )
        if outcome["error"]:
            return None
        return len(outcome["written"])


def is_junk_fact(text: str) -> bool:
    """Deterministically reject session-bound or malformed fact candidates."""
    value = _strip_bucket_label(_strip_leading_bullet(_ws(text)))
    if len(value) < 30 or len(value) > 500:
        return True
    if value.endswith("?") or _JUNK_SECRET_RE.search(value):
        return True
    if _JUNK_NARRATION_RE.search(value) or _JUNK_FUTURE_RE.search(value):
        return True
    if _JUNK_TASK_RE.search(value) or _JUNK_TOOL_RE.search(value):
        return True
    if _JUNK_CODE_RE.search(value) or _JUNK_PATH_ONLY_RE.match(value) or _JUNK_SHELL_RE.match(value):
        return True
    imperative = bool(_DURABLE_IMPERATIVE_RE.match(value))
    if not imperative and _JUNK_PROGRESS_RE.search(value):
        return True
    if _JUNK_FRAGMENT_END_RE.search(value):
        return True
    words = value.split()
    if len(words) < 6 or (not imperative and not _SENTENCE_VERB_RE.search(value)):
        return True
    return False


def _collect_message_text(messages: Sequence[Mapping[str, Any]]) -> list[str]:
    collected: list[str] = []
    for message in messages:
        if isinstance(message, str):
            collected.append(message[:6000])
            continue
        if not isinstance(message, Mapping):
            continue
        content = message.get("content", "")
        parts: list[str] = []
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, Sequence) and not isinstance(content, (bytes, bytearray)):
            for part in content:
                if isinstance(part, str):
                    parts.append(part)
                elif isinstance(part, Mapping):
                    kind = str(part.get("type", ""))
                    if kind == "text" or "text" in part:
                        parts.append(str(part.get("text", "")))
        if parts:
            collected.append("\n".join(parts)[:6000])
    return collected


def extract_durable_facts(
    client: EmbeddingClient | None,
    messages: Sequence[Mapping[str, Any]],
    *,
    max_facts: int = MEMORY_CAPTURE_MAX_FACTS,
) -> list[str] | None:
    """Select durable facts via a lexical gate followed by semantic adjudication."""
    if client is None:
        return None
    candidates: list[str] = []
    seen: set[str] = set()
    for text in _collect_message_text(messages):
        for raw in _SENTENCE_SPLIT_RE.split(text):
            value = _clip(_strip_bucket_label(_strip_leading_bullet(raw)), FINDING_MAX_CHARS)
            if not value or is_junk_fact(value):
                continue
            key = _norm(value)
            if key in seen:
                continue
            seen.add(key)
            candidates.append(value)
    if not candidates:
        return []
    candidates = candidates[:max(1, MEMORY_CANDIDATES_PER_PASS)]

    attempts = 0
    classified = 0
    kept: list[str] = []
    for candidate in candidates:
        try:
            verdict = classify_candidate(
                client,
                candidate,
                KEEP_CATEGORIES,
                DROP_CATEGORIES,
                keep_threshold=0.6,
                margin=0.02,
                top_n=2,
            )
        except Exception:
            verdict = None
        attempts += 1
        if verdict is None:
            continue
        classified += 1
        if verdict and len(kept) < max(0, max_facts):
            kept.append(candidate)
    if classified == 0 and attempts > 0:
        return None
    return kept


# ---------------------------------------------------------------------------
# Short-term task memory (.ai/SHORTTERM.md)
# ---------------------------------------------------------------------------

STATUS_ALIASES: dict[str, str] = {
    "pending": "pending", "todo": "pending", "open": "pending",
    "in-progress": "in-progress", "in progress": "in-progress",
    "doing": "in-progress", "active": "in-progress", "started": "in-progress",
    "done": "done", "complete": "done", "completed": "done", "finished": "done", "x": "done",
    "blocked": "blocked", "block": "blocked", "stuck": "blocked",
}
STATUS_MARKERS: dict[str, str] = {
    "pending": " ",
    "in-progress": "~",
    "done": "x",
    "blocked": "!",
}
MARKER_STATUSES: dict[str, str] = {
    " ": "pending", "~": "in-progress", "x": "done", "X": "done", "!": "blocked",
}
_SUPPORTED_STATUSES = "pending, in-progress, done, blocked"

_OWNER_RE = re.compile(
    r"<!--\s*cardinal-short-term:\s*session=(\S+)\s+task=(\S+)(?:\s+plan=(\S+))?\s*-->", re.I
)
_GOAL_RE = re.compile(r"^\s*[-*]\s+\[([ xX~!])\]\s+(.+?)\s*$")
_GOAL_NOTE_RE = re.compile(r"^(.*?)\s+\(note:\s*(.*)\)\s*$", re.S)
_SECTION_RE = re.compile(r"^##\s+Plan\s*$", re.I | re.M)
_FINDINGS_RE = re.compile(r"^##\s+Findings\s*$", re.I | re.M)

_ST_NOISE_FUTURE_RE = re.compile(
    r"\b(?:i'll|i will|i'm going to|i am going to|let me|we'll|we will|next i|then i|now let|"
    r"i\s+(?:should|need|can|could|have to|want|plan)|we\s+(?:should|need|can|could|must|have to|want|plan)|"
    r"need to|needs to)\b", re.I
)
_ST_NOISE_PLANNING_RE = re.compile(
    r"^(?:need|needs|should|could|would|can|will|must|may|might|maybe|perhaps|likely|probably|"
    r"better|also|then|now|next|but|so|and|or|given|since|avoid|still|just|per|use|call|read|"
    r"launch|run|check|inspect|find|search|open|edit|write|split|mark|record|wait|ask|verify|"
    r"test|confirm|review|remove|delete|update|add|create|try|consider)\b", re.I
)
_ST_NOISE_STATUS_RE = re.compile(
    r"\b(?:staged|uncommitted|not committed|all tests pass|tests pass|the build passes|"
    r"build passes|type check passes)\b|"
    r"^(?:done|fixed|implemented|updated|added|removed|renamed|patched|confirmed|verified|"
    r"restored|staged|completed|finished|almost there)\b", re.I
)
_ST_NOISE_TASK_RE = re.compile(
    r"\b(?:(?:the|this) task\s+(?:is|was|seems|appears|needs|requires|involves|consists)\b|"
    r"the request|this request|user request|user's request|user wants|user asked|"
    r"key user|existing architecture|issue\s+\d+|problem\s+\d+)\b", re.I
)
_ST_NOISE_SPECULATION_RE = re.compile(
    r"\b(?:maybe|perhaps|probably|likely|possibly|might be|could be|may be|unclear|not sure|"
    r"i think|we think|it seems|seems like|i wonder)\b", re.I
)
_ST_NOISE_TOOL_RE = re.compile(
    r"\b(?:launch|call|use|using|read|run|inspect|check|open|search|grep|wait on|find|split|"
    r"record|mark|review|verify)\s+(?:(?:the|a|an|our|your|their|this|that|one|two|both|"
    r"several)\s+)?(?:explorers?|workers?|fetchers?|subagents?|tools?|cardinal_[\w-]+|"
    r"burst[\w-]+|systemone_[\w-]+|directory|files?|code|tests?|diff|commands?)\b", re.I
)
_ST_NOISE_LABEL_RE = re.compile(
    r"^(?:explorer|worker|fetcher|agent|subagent|task|workflow|plan|writes?|reads?|web|"
    r"launch|wait|issue|problem|status|note|requirement)\s*:\s*", re.I
)
_ST_NOISE_AGENT_RE = re.compile(
    r"^(?:explorer|worker|fetcher|agent|subagent|the main session|main session)\b|^line\s+\d+\b", re.I
)
_ST_NOISE_FILLER_RE = re.compile(
    r"^(?:wow|ok(?:ay)?|yes|no|well|hmm|great|good|fine|sure|right|alright|anyway|"
    r"basically|actually|wait)\b", re.I
)
_ST_NOISE_VAGUE_RE = re.compile(r"^(?:it|that|these|those|they|there|here)\b|^this\b(?!\s+\w+)", re.I)
_ST_NOISE_IMPERATIVE_RE = re.compile(
    r"^(?:run|execute|check|read|open|inspect|verify|test|build|install|call|try|look|"
    r"search|grep|list|show|print|write|edit|apply|commit|stage|revert|delete|remove|"
    r"use|using|launch|find|update|add|create|mark|record|review|confirm|split|wait|consider)\b",
    re.I,
)
_ST_CUE_RE = re.compile(
    r"\b(?:root cause|because|since|therefore|so that|caused by|causes?|fails?|error|bug|"
    r"issue|fix|patch|decided|decision|chose|instead of|must|requires?|depends? on|"
    r"contract|schema|api|defaults?|missing|breaks?|evicts?|truncat\w*|caps?)\b", re.I
)
_ST_CONCRETE_RE = re.compile(
    r"[\w./-]+\.(?:ts|tsx|js|jsx|py|md|json|jsonc|sh|go|rs|toml|yaml|yml)\b|\b\d[\d.]*\b|[`'\"][^`'\"]{3,}[`'\"]"
)
_ST_FRAGMENT_END_RE = re.compile(r"[,;:]\s*$")


@dataclass
class ShortTermGoal:
    text: str
    status: str = "pending"
    note: str = ""


@dataclass
class ShortTermState:
    session_id: str = ""
    task_type: str = "general"
    goals: list[ShortTermGoal] = field(default_factory=list)
    findings: list[str] = field(default_factory=list)
    plan_draft: bool = False


_NORMALIZE_STATUS_RE = re.compile(r"[\s_]+")


def _normalize_status(value: object) -> str | None:
    text = str(value or "").strip().lower()
    if not text:
        return None
    normalized = _NORMALIZE_STATUS_RE.sub("-", text)
    return STATUS_ALIASES.get(text) or STATUS_ALIASES.get(normalized)


def _normalize_goal(value: object) -> str:
    text = _ws(value)
    for _ in range(3):
        cleaned = _strip_leading_bullet(text)
        if cleaned == text:
            break
        text = cleaned
    return text[:GOAL_MAX_CHARS]


def _clean_short_line(value: object, limit: int) -> str:
    return _normalize_goal(value)[:limit]


def _section_body(text: str, heading: str) -> str:
    match = re.search(rf"^##\s+{heading}\s*$", text, re.I | re.M)
    if not match:
        return ""
    rest = text[match.end():]
    next_heading = re.search(r"^##\s+", rest, re.I | re.M)
    return rest[:next_heading.start()] if next_heading else rest


def _render_short_term(state: ShortTermState) -> str:
    plan_part = " plan=draft" if state.plan_draft else ""
    out = SHORTTERM_HEADER + "\n"
    out += f"<!-- cardinal-short-term: session={state.session_id} task={state.task_type}{plan_part} -->\n\n"
    out += "## Plan\n\n"
    if state.goals:
        rows: list[str] = []
        for goal in state.goals[:MAX_GOALS]:
            marker = STATUS_MARKERS.get(goal.status, " ")
            text = _clean_short_line(goal.text, GOAL_MAX_CHARS)
            note = f" (note: {_clean_short_line(goal.note, GOAL_MAX_CHARS)})" if goal.note else ""
            rows.append(f"- [{marker}] {text}{note}")
        out += "\n".join(rows) + "\n"
    else:
        out += "<!-- No plan recorded yet. -->\n"
    out += "\n## Findings\n\n"
    if state.findings:
        out += "\n".join(f"- {_clean_short_line(item, FINDING_MAX_CHARS)}" for item in state.findings) + "\n"
    else:
        out += "<!-- No findings recorded yet. -->\n"
    return out


def _parse_short_term(text: str, session_id: str, task_type: str) -> tuple[ShortTermState, bool]:
    """Parse a file. Second result reports whether this session owns it."""
    owner = _OWNER_RE.search(text)
    owns = bool(owner and owner.group(1) == session_id)
    state = ShortTermState(
        session_id=session_id,
        task_type=owner.group(2) if owner and owner.group(2) else task_type,
        plan_draft=bool(owner and owner.group(3) == "draft"),
    )
    if not owns:
        return state, False

    for line in _section_body(text, "Plan").splitlines():
        match = _GOAL_RE.match(line)
        if not match:
            continue
        text_value = match.group(2).strip()
        note = ""
        note_match = _GOAL_NOTE_RE.match(text_value)
        if note_match:
            text_value = note_match.group(1).strip()
            note = _clean_short_line(note_match.group(2), GOAL_MAX_CHARS)
        goal_text = _clean_short_line(text_value, GOAL_MAX_CHARS)
        if not goal_text:
            continue
        state.goals.append(ShortTermGoal(goal_text, MARKER_STATUSES.get(match.group(1), "pending"), note))
    state.goals = state.goals[:MAX_GOALS]

    for line in _section_body(text, "Findings").splitlines():
        match = re.match(r"^\s*[-*]\s+(.+?)\s*$", line)
        if not match:
            continue
        value = _clean_short_line(match.group(1), FINDING_MAX_CHARS)
        if value and not value.startswith("<!--"):
            state.findings.append(value)
    state.findings = _trim_findings(state.findings)
    return state, True


def _trim_findings(findings: Sequence[str]) -> list[str]:
    kept: list[str] = []
    chars = 0
    for value in reversed(list(findings)):
        if not value:
            continue
        cost = len(value) + 2
        if len(kept) >= MAX_FINDINGS or chars + cost > FINDINGS_TOTAL_CHARS:
            break
        kept.insert(0, value)
        chars += cost
    return kept


_SHORT_TERM_IGNORE_FILES = frozenset(
    {".ai/SHORTTERM.md", "/.ai/SHORTTERM.md", "SHORTTERM.md", "**/SHORTTERM.md", "**/.ai/SHORTTERM.md"}
)
_SHORT_TERM_IGNORE_DIRS = frozenset(
    {".ai", ".ai/", "/.ai", "/.ai/", ".ai/*", ".ai/**", "/.ai/*", "/.ai/**"}
)
_GITIGNORE_LOCK = threading.Lock()


def ensure_short_term_gitignored(root: str | Path) -> bool:
    """Add only the ephemeral SHORTTERM.md file to .gitignore, never all of .ai/."""
    base = Path(root)
    if not (base / ".git").exists() or not (base / ".ai").is_dir():
        return False
    ignore = base / ".gitignore"
    entry = ".ai/SHORTTERM.md"
    with _GITIGNORE_LOCK:
        try:
            raw = ignore.read_bytes() if ignore.is_file() else b""
        except OSError:
            return False
        text = raw.decode("utf-8", errors="surrogateescape")
        lines = [line.strip() for line in text.splitlines()]
        effective = [line for line in lines if line and not line.startswith("#")]
        negated = any(line.startswith("!") for line in effective)
        for line in effective:
            if line in _SHORT_TERM_IGNORE_FILES:
                return True
            if not negated and line in _SHORT_TERM_IGNORE_DIRS:
                return True
        newline = "\r\n" if "\r\n" in text else "\n"
        prefix = "" if not text else ("" if text.endswith(("\n", "\r")) else newline)
        addition = (
            f"{prefix}# Per-task agent memory (ephemeral; recreated by the plugin){newline}"
            f"{entry}{newline}"
        )
        try:
            ignore.write_bytes((text + addition).encode("utf-8", errors="surrogateescape"))
        except OSError:
            return False
        return True


class ShortTermMemory:
    """Owns the per-session plan and findings in ``.ai/SHORTTERM.md``."""

    def __init__(self, root: str | Path, session_id: str, task_type: str = "general") -> None:
        self._root = Path(root)
        self._session_id = str(session_id)
        self._task_type = str(task_type) or "general"
        self._lock = threading.RLock()
        self._ignore_checked = False

    @property
    def enabled(self) -> bool:
        return (self._root / ".ai").is_dir()

    @property
    def path(self) -> Path:
        return self._root / SHORTTERM_REL

    @property
    def session_id(self) -> str:
        return self._session_id

    @property
    def task_type(self) -> str:
        return self._task_type

    @property
    def plan_draft(self) -> bool:
        return self.load().plan_draft

    def load(self) -> ShortTermState:
        if not self.enabled or not self.path.is_file():
            return ShortTermState(self._session_id, self._task_type, [], [])
        try:
            text = self.path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ShortTermState(self._session_id, self._task_type, [], [])
        state, _owns = _parse_short_term(text, self._session_id, self._task_type)
        return state

    def render(self) -> str:
        return _render_short_term(self.load())

    def _write(self, state: ShortTermState) -> bool:
        with self._lock:
            if not self.enabled:
                return False
            if not self._ignore_checked:
                ensure_short_term_gitignored(self._root)
                self._ignore_checked = True
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                self.path.write_text(_render_short_term(state), encoding="utf-8")
            except OSError:
                return False
            return True

    def ensure_file(self) -> bool:
        if not self.enabled:
            return False
        with self._lock:
            if self.path.is_file():
                try:
                    text = self.path.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    return False
                if _OWNER_RE.search(text) and _OWNER_RE.search(text).group(1) == self._session_id:
                    return True
            return self._write(ShortTermState(self._session_id, self._task_type, [], []))

    def plan(self, goals: Sequence[str], *, draft: bool = False) -> str:
        normalized: list[str] = []
        seen: set[str] = set()
        for raw in goals:
            text = _normalize_goal(raw)
            key = _norm(text)
            if not text or not key or key in seen:
                continue
            seen.add(key)
            normalized.append(text)
            if len(normalized) >= MAX_GOALS:
                break
        state = self.load()
        if not normalized:
            return self.format_plan()
        if draft and not self._draft_replaceable(state):
            return self.format_plan()

        previous = {_norm(goal.text): goal for goal in state.goals}
        merged: list[ShortTermGoal] = []
        for text in normalized:
            prior = previous.get(_norm(text))
            merged.append(
                ShortTermGoal(text, prior.status if prior else "pending", prior.note if prior else "")
            )
        state.goals = merged
        state.plan_draft = draft
        state.session_id = self._session_id
        state.task_type = self._task_type
        self._write(state)
        return self.format_plan()

    @staticmethod
    def _draft_replaceable(state: ShortTermState) -> bool:
        if not state.goals:
            return True
        if all(goal.status == "done" for goal in state.goals):
            return True
        return all(
            goal.status == "pending" and not goal.note.strip() for goal in state.goals
        )

    def capture_draft_plan(self, goals: Sequence[str]) -> str | None:
        if not any(_normalize_goal(goal) for goal in goals):
            return None
        if not self._draft_replaceable(self.load()):
            return None
        result = self.plan(goals, draft=True)
        return result

    def progress(self, goal: int | str, status: str, note: str | None = None) -> str:
        new_status = _normalize_status(status)
        if new_status is None:
            raise ValueError(f"Unsupported status: {status!r}; use {_SUPPORTED_STATUSES}.")
        state = self.load()
        if isinstance(goal, int) and not isinstance(goal, bool):
            if goal < 1 or goal > len(state.goals):
                raise ValueError(f"Goal number out of range: {goal}.")
            position = goal - 1
        else:
            needle = _norm(str(goal))
            positions = [index for index, item in enumerate(state.goals) if _norm(item.text) == needle]
            if not positions:
                positions = [
                    index for index, item in enumerate(state.goals) if needle and needle in _norm(item.text)
                ]
            if not positions:
                raise ValueError(f"Unknown goal: {goal!r}.")
            if len(positions) > 1:
                raise ValueError(f"Ambiguous goal: {goal!r}; use its 1-based number.")
            position = positions[0]
        state.goals[position].status = new_status
        if note is not None:
            state.goals[position].note = _clean_short_line(note, GOAL_MAX_CHARS)
        self._write(state)
        return self.format_plan()

    def _duplicates_exist(self, value: str, references: Sequence[str], similarity: float | None) -> bool:
        text = _norm(value)
        numbers = set(_NUMBER_RE.findall(text))
        tokens = _content_tokens(text) or set(re.findall(r"\b\w+\b", text))
        for reference in references:
            other = _norm(reference)
            if text == other:
                return True
            if (len(text) >= 24 and text in other) or (len(other) >= 24 and other in text):
                return True
            other_numbers = set(_NUMBER_RE.findall(other))
            if numbers != other_numbers:
                continue
            other_tokens = _content_tokens(other) or set(re.findall(r"\b\w+\b", other))
            if _jaccard(tokens, other_tokens) >= 0.9:
                return True
            if similarity is not None and similarity >= 0.94:
                return True
        return False

    def add_findings(self, candidates: Sequence[str], client: EmbeddingClient | None = None) -> list[str]:
        if not self.enabled:
            return []
        accepted_inputs = filter_short_term_findings(candidates, limit=FINDINGS_PER_PASS)
        if not accepted_inputs:
            return []
        state = self.load()
        references: list[str] = []
        for goal in state.goals:
            references.extend((goal.text, goal.note))
        references.extend(state.findings)

        similarities: list[float | None] = [None] * len(accepted_inputs)
        if client is not None and references:
            try:
                vectors = client.embed(
                    list(references) + list(accepted_inputs), task="clustering"
                )
            except Exception:
                vectors = None
            if vectors and len(vectors) == len(references) + len(accepted_inputs):
                if all(vector for vector in vectors):
                    similarities = []
                    for offset, _candidate in enumerate(accepted_inputs):
                        candidate_vector = vectors[len(references) + offset]
                        similarity = max(
                            (cosine_similarity(candidate_vector, ref) for ref in vectors[:len(references)]),
                            default=-1.0,
                        )
                        similarities.append(float(similarity))

        accepted: list[str] = []
        for value, similarity in zip(accepted_inputs, similarities):
            if self._duplicates_exist(value, references, similarity):
                continue
            accepted.append(value)
            references.append(value)
        if not accepted:
            return []
        state.findings = _trim_findings(state.findings + accepted)
        state.session_id = self._session_id
        state.task_type = self._task_type
        self._write(state)
        return accepted

    def record_decision(self, label: str, answer: str) -> str:
        line = _clip(f"User decision - {label} Chosen: {answer}.", FINDING_MAX_CHARS)
        state = self.load()
        state.findings = _trim_findings(state.findings + [line])
        state.session_id = self._session_id
        state.task_type = self._task_type
        self._write(state)
        return line

    def format_reminder(self) -> str:
        if not self.enabled:
            return "Short-term task memory is unavailable because this project has no .ai/ directory."
        state = self.load()
        body = "\n".join(f"- {item}" for item in state.findings) if state.findings else "- No findings recorded yet."
        intro = (
            "[Short-term task memory] Findings for .ai/SHORTTERM.md "
            "(use cardinal_plan/cardinal_progress for the plan):\n"
        )
        return intro + body + "\n"

    def format_plan(self, *, summary: bool = False) -> str:
        if not self.enabled:
            return "Short-term task memory is unavailable because this project has no .ai/ directory."
        state = self.load()
        if summary:
            return self.plan_summary()
        lines = ["[Short-term task memory] Plan for .ai/SHORTTERM.md:"]
        for index, goal in enumerate(state.goals, start=1):
            note = f" (note: {goal.note})" if goal.note else ""
            lines.append(f"{index}. [{goal.status}] {goal.text}{note}")
        lines.append("Update with cardinal_progress(goal, status, note); record plan changes with cardinal_plan.")
        if state.goals and self.no_goal_in_progress():
            lines.append("No goal is marked in progress. Mark the goal you are working on before continuing.")
        return "\n".join(lines)

    def plan_summary(self) -> str:
        state = self.load()
        total = len(state.goals)
        if not total:
            return ""
        done = sum(1 for goal in state.goals if goal.status == "done")
        if done == total:
            return (
                f"Plan status: all {total} {'goal' if total == 1 else 'goals'} are marked done; "
                "do not redo or re-review them unless the user asks for changes."
            )
        open_goals = [goal for goal in state.goals if goal.status != "done"][:8]
        rendered: list[str] = []
        for index, goal in enumerate(open_goals, start=1):
            text = goal.text[:100].rstrip() + ("…" if len(goal.text) > 100 else "")
            rendered.append(f"{index}.[{goal.status}] {text}")
        extra = total - done - len(open_goals)
        suffix = f" (+{extra} more)" if extra > 0 else ""
        return (
            f"Plan status ({done}/{total} done): {'; '.join(rendered)}{suffix}. "
            "Mark a finished goal done with cardinal_progress immediately; do not redo goals already marked done."
        )

    def no_goal_in_progress(self) -> bool:
        goals = self.load().goals
        return bool(goals) and not any(goal.status == "in-progress" for goal in goals)

    def format_findings(self) -> str:
        return self.format_reminder()


def _short_term_noise(text: str) -> str | None:
    if len(text) < 24 or len(text) > 1000:
        return "bad length"
    if _JUNK_SECRET_RE.search(text):
        return "credential"
    if text.endswith("?"):
        return "question"
    if _ST_NOISE_FUTURE_RE.search(text):
        return "future intent"
    if _ST_NOISE_STATUS_RE.search(text):
        return "status update"
    if _ST_NOISE_PLANNING_RE.match(text):
        return "planning opener"
    if _ST_NOISE_TASK_RE.search(text):
        return "task commentary"
    if _ST_NOISE_SPECULATION_RE.search(text):
        return "speculation"
    if _ST_NOISE_TOOL_RE.search(text):
        return "tool narration"
    if _ST_NOISE_LABEL_RE.match(text) or _ST_NOISE_AGENT_RE.match(text):
        return "process narration"
    if _ST_NOISE_FILLER_RE.match(text) or _ST_NOISE_VAGUE_RE.match(text):
        return "filler"
    if _ST_NOISE_IMPERATIVE_RE.match(text) and not re.search(r"\b(?:because|since|so that|otherwise)\b", text, re.I):
        return "instruction"
    if _JUNK_CODE_RE.search(text) or _JUNK_PATH_ONLY_RE.match(text) or _JUNK_SHELL_RE.match(text):
        return "fragment"
    if re.match(r"^\w[\w.-]*\s*(?:=|\+=|:=)", text):
        return "assignment"
    if _ST_FRAGMENT_END_RE.search(text):
        return "sentence fragment"
    words = text.split()
    if len(words) < 6 or (not _SENTENCE_VERB_RE.search(text) and not _ST_NOISE_IMPERATIVE_RE.match(text)):
        return "not a sentence"
    return None


def filter_short_term_findings(candidates: Sequence[str], limit: int = FINDINGS_PER_PASS) -> list[str]:
    """Rank finding-shaped text; the filter is idempotent for extraction output."""
    scored: list[tuple[int, str]] = []
    seen: set[str] = set()
    for raw in candidates:
        value = _clean_short_line(raw, FINDING_MAX_CHARS)
        if not value or _short_term_noise(value):
            continue
        key = _norm(value)
        if key in seen:
            continue
        seen.add(key)
        priority = 0
        if _ST_CUE_RE.search(value):
            priority += 3
        if _ST_CONCRETE_RE.search(value):
            priority += 2
        if 60 <= len(value) <= 320:
            priority += 1
        scored.append((priority, value))
    scored.sort(key=lambda item: item[0], reverse=True)
    return [value for _priority, value in scored[:max(0, limit)]]


def extract_short_term_findings(messages: Sequence[Mapping[str, Any]]) -> list[str]:
    """Flat sentence extraction for task-relevant reasoning and tool text."""
    candidates: list[str] = []
    for text in _collect_message_text(messages):
        for raw in _SENTENCE_SPLIT_RE.split(text):
            value = _clip(_strip_bucket_label(_strip_leading_bullet(raw)), FINDING_MAX_CHARS)
            if value:
                candidates.append(value)
    return filter_short_term_findings(candidates)


# ---------------------------------------------------------------------------
# Semantic answer cache
# ---------------------------------------------------------------------------


@dataclass
class CacheEntry:
    scope: str
    query: str
    vector: list[float]
    answer: str
    created_at: float


def build_answer_cache_scope(
    provider: str,
    model: str,
    *,
    system: str = "",
    sampling: Mapping[str, Any] | None = None,
    tools: Sequence[Mapping[str, Any]] | None = None,
) -> str:
    """Hash the request attributes that change the meaning of an answer."""
    try:
        sampling_json = json.dumps(
            dict(sampling or {}), sort_keys=True, separators=(",", ":"), default=str
        )
    except (TypeError, ValueError):
        sampling_json = ""
    descriptors: list[str] = []
    for tool in tools or []:
        if isinstance(tool, Mapping):
            name = str(tool.get("name", ""))
            description = str(tool.get("description", ""))
        else:
            name, description = str(tool), ""
        descriptors.append(f"{name}:{description}")
    payload = "\n".join(
        ["project", str(provider), str(model), str(system), sampling_json, "\n".join(sorted(descriptors))]
    )
    return hashlib.sha256(payload.encode("utf-8", errors="replace")).hexdigest()


class AnswerCache:
    """Small in-process nearest-neighbour cache keyed by a request scope."""

    def __init__(
        self,
        client: EmbeddingClient,
        config: EmbeddingsConfig,
        now: Callable[[], float] = time.time,
    ) -> None:
        self.client = client
        self.config = config
        self.now = now
        self.entries: list[CacheEntry] = []
        self._lock = threading.RLock()

    def _prune_locked(self) -> None:
        ttl = max(0.0, float(getattr(self.config, "cache_ttl_hours", 0))) * 3600.0
        cutoff = self.now() - ttl
        self.entries = [entry for entry in self.entries if entry.created_at >= cutoff]
        maximum = max(0, int(getattr(self.config, "cache_max_entries", 0)))
        while len(self.entries) > maximum:
            self.entries.pop(0)

    def _embed_query(self, query: str) -> list[float] | None:
        try:
            vectors = self.client.embed([query], task="clustering", roles=["query"])
        except Exception:
            return None
        if not vectors or not vectors[0]:
            return None
        return vectors[0]

    def lookup(self, scope: str, query: str) -> str | None:
        if not query or not query.strip():
            return None
        with self._lock:
            self._prune_locked()
            scoped = [entry for entry in self.entries if entry.scope == scope]
            if not scoped:
                return None
            vector = self._embed_query(query)
            if vector is None:
                return None
            threshold = float(getattr(self.config, "cache_threshold", 1.0))
            best_score = -2.0
            best_entry: CacheEntry | None = None
            for entry in scoped:
                score = cosine_similarity(vector, entry.vector)
                if score >= threshold and score > best_score:
                    best_score = score
                    best_entry = entry
            return best_entry.answer if best_entry is not None else None

    def store(self, scope: str, query: str, answer: str) -> None:
        text = answer.strip()
        if not text or not query or not query.strip():
            return
        vector = self._embed_query(query)
        if vector is None:
            return
        with self._lock:
            self.entries.append(CacheEntry(scope, query, vector, text, self.now()))
            self._prune_locked()

    def reset(self) -> None:
        with self._lock:
            self.entries = []
