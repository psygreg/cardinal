"""Embedding-backed semantic features for the Hermes Cardinal plugin.

A stdlib-only, fail-open port of the OpenCode helpers: one small OpenAI-compatible
embeddings client, retrieval/classification helpers, and an incremental semantic
search index over project files.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import threading
import time
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator, Mapping, Sequence

from .config import (
    AUTO_EMBEDDING_MODELS,
    EMBEDDINGS_DEFAULT_BASE_URL,
    SEMANTIC_SEARCH_TOOL,
    EmbeddingsConfig,
    HttpTransport,
    default_http_transport,
)

# Client-wide bounds. Stable documents live in a larger cache than transient
# prompts so indexing and retrieval traffic cannot evict reused metadata.
DEFAULT_MAX_INPUT_CHARS = 8192
DEFAULT_BATCH_SIZE = 32
MIN_CLIPPED_CHARS = 32
MIN_RETRY_CHARS = 256
TRANSIENT_CACHE_CAPACITY = 2_000
STABLE_CACHE_CAPACITY = 8_000
RETRY_COOLDOWN_SECONDS = 30.0
MODEL_DISCOVERY_TIMEOUT_SECONDS = 5.0
BATCH_SENTINEL = "."

# Semantic search bounds.
SEARCH_MAX_TOP_K = 20
SEARCH_DEFAULT_TOP_K = 6
SEARCH_CHUNK_CHARS = 1_800
SEARCH_CHUNK_OVERLAP_LINES = 8
SEARCH_FILE_CHARS = 900
SEARCH_TOTAL_OUTPUT_CHARS = 12_000
SEARCH_TTL_SECONDS = 60
SEARCH_MAX_FILES = 8_000
SEARCH_NEW_CHUNKS_PER_REFRESH = 48
SEARCH_CODE_PRIOR = 0.08
SEARCH_FILE_MAX_BYTES = 512 * 1024
SEARCH_TOTAL_INDEX_BYTES = 6 * 1024 * 1024
SEARCH_MAX_LINE_CHARS = SEARCH_CHUNK_CHARS * 2
SEARCH_UNAVAILABLE_MESSAGE = (
    "Semantic search is unavailable because the embeddings endpoint could not be reached. "
    "Use grep/read instead."
)

_WHITESPACE_RE = re.compile(r"\s+")
_WORD_RE = re.compile(r"[A-Za-zÀ-ÿ0-9_]{2,}")
_STOPWORDS = frozenset(
    {
        "the", "and", "for", "that", "with", "from", "this", "are", "was", "were",
        "into", "your", "you", "our", "their", "its", "has", "have", "had", "can",
        "not", "but", "how", "why", "what", "when", "where", "which", "does", "did",
        "use", "using", "about", "than", "then", "also", "any", "all", "each", "more",
    }
)
_SKIP_DIRS = frozenset(
    {
        ".git", "node_modules", "vendor", "dist", "build", "target", "out", "coverage",
        ".next", ".nuxt", ".cache", ".turbo", ".venv", "venv", "env", "__pycache__",
        ".pytest_cache", ".mypy_cache", ".gradle", ".idea", ".vscode-test", "Pods",
    }
)
_ALLOWED_HIDDEN_DIRS = frozenset({".github", ".ai", ".agents", ".claude", ".cursor"})
_LOCKFILE_NAMES = frozenset(
    {
        "package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml",
        "cargo.lock", "poetry.lock", "composer.lock", "gemfile.lock", "go.sum",
    }
)
_MEMORY_FILE_NAMES = frozenset({"longterm.md", "shortterm.md", "user_cardinal.md"})
_SECRET_NAME_RE = re.compile(
    r"^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.pgpass$|id_(?:rsa|dsa|ecdsa|ed25519)"
    r"|(?:credentials|secrets?|kubeconfig)(?:\.|$))",
    re.IGNORECASE,
)
_CERT_EXTENSIONS = frozenset({".pem", ".key", ".p12", ".pfx", ".crt", ".cer", ".jks", ".keystore"})
_BINARY_EXTENSIONS = frozenset(
    {
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".psd",
        ".svg", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt",
        ".ods", ".zip", ".gz", ".tar", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war",
        ".mp3", ".mp4", ".wav", ".ogg", ".flac", ".webm", ".mov", ".avi", ".mkv",
        ".woff", ".woff2", ".ttf", ".otf", ".eot", ".exe", ".dll", ".so", ".dylib",
        ".bin", ".class", ".o", ".a", ".obj", ".lib", ".pyc", ".pyo", ".db",
        ".sqlite", ".sqlite3", ".parquet", ".arrow", ".gguf", ".safetensors", ".wasm",
    }
)
_CODE_EXTENSIONS = frozenset(
    {
        ".py", ".pyi", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs",
        ".java", ".kt", ".kts", ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".cs",
        ".rb", ".php", ".swift", ".scala", ".sh", ".bash", ".zsh", ".fish", ".sql",
        ".lua", ".ex", ".exs", ".clj", ".cljs", ".vue", ".svelte", ".astro",
        ".dart", ".zig", ".hs", ".erl", ".r", ".m", ".mm",
    }
)
_OVERSIZED_HINT_RE = re.compile(
    r"too long|too large|token|context|maximum input|max input|exceed|batch size",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Text and vector helpers
# ---------------------------------------------------------------------------


def prepare_embedding_text(text: object, max_chars: int | None = None) -> str:
    """Collapse whitespace, trim, and clip text to a stable embedding input."""
    limit = max(MIN_CLIPPED_CHARS, int(max_chars or DEFAULT_MAX_INPUT_CHARS))
    collapsed = _WHITESPACE_RE.sub(" ", str(text if text is not None else "")).strip()
    return collapsed[:limit]


def hash_embedding_text(text: str) -> str:
    """Content-addressed cache key (sha256 avoids accidental collisions)."""
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()


def normalize_vector(vector: Sequence[object] | None) -> list[float] | None:
    """Convert to floats and L2-normalize; zero vectors stay zero, invalid ones fail."""
    if not vector:
        return None
    values: list[float] = []
    for item in vector:
        try:
            value = float(item)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            return None
        if not math.isfinite(value):
            return None
        values.append(value)
    norm = math.sqrt(math.fsum(value * value for value in values))
    if norm == 0.0:
        return values
    return [value / norm for value in values]


def cosine_similarity(a: Sequence[float] | None, b: Sequence[float] | None) -> float:
    """Plain dot product for normalized vectors; safe on empty/odd-length input."""
    if not a or not b or len(a) != len(b):
        return 0.0
    return math.fsum(left * right for left, right in zip(a, b))


# Short alias used by some callers and tests.
cosine = cosine_similarity


def keyword_terms(text: str) -> set[str]:
    """Lower-cased lexical tokens, useful for cheap prefilters and diagnostics."""
    terms: set[str] = set()
    for match in _WORD_RE.finditer(str(text or "")):
        term = match.group(0).lower()
        if term not in _STOPWORDS:
            terms.add(term)
    return terms


def embedding_task_prefix(model_id: str | None, task: str | None, role: str | None) -> str:
    """Model-family instruction prefix; unknown models receive their input verbatim."""
    if not model_id or not task:
        return ""
    model = model_id.lower()
    if "lfm" in model:
        return "query: " if role == "query" else "document: "
    if "nomic" not in model:
        return ""
    if task == "classification":
        return "classification: "
    if task == "clustering":
        return "clustering: "
    return "search_query: " if role == "query" else "search_document: "


# ---------------------------------------------------------------------------
# Small HTTP shim. The config module owns the real transport; accepting the usual
# call shapes keeps fake transports in tests simple and avoids a hard dependency
# on one HTTP library.
# ---------------------------------------------------------------------------


@dataclass
class _HttpResponse:
    status: int
    body: Any
    text: str


class _EmbeddingRequestError(Exception):
    def __init__(self, message: str, oversized: bool = False) -> None:
        super().__init__(message)
        self.oversized = oversized


def _body_text(value: Any) -> str:
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace")
    if isinstance(value, str):
        return value
    if value is None:
        return ""
    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        return str(value)


def _as_json(value: Any) -> Any:
    if isinstance(value, (str, bytes, bytearray)):
        try:
            return json.loads(bytes(value) if isinstance(value, (bytes, bytearray)) else value)
        except (TypeError, ValueError):
            return None
    return value


def _request_bytes(payload: dict[str, Any] | None) -> bytes | None:
    if payload is None:
        return None
    return json.dumps(payload).encode("utf-8")


def _call_transport(
    transport: Any,
    method: str,
    url: str,
    headers: dict[str, str],
    payload: dict[str, Any] | None,
    timeout: float,
) -> Any:
    """Invoke a transport with whichever compatible signature it exposes."""
    targets: list[Any] = [transport]
    request_method = getattr(transport, "request", None)
    if callable(request_method) and request_method is not transport:
        targets.append(request_method)
    mismatch = (
        "unexpected keyword", "positional argument", "takes ", "multiple values", "missing 1 required"
    )
    last_error: Exception | None = None
    for target in targets:
        forms = (
            # The config module's canonical signature: bytes body, positional.
            lambda: target(method, url, headers, _request_bytes(payload), timeout),
            lambda: target(method, url, headers=headers, json=payload, timeout=timeout),
            lambda: target(method, url, headers=headers, body=_request_bytes(payload), timeout=timeout),
            lambda: target(method, url, headers=headers, data=_request_bytes(payload), timeout=timeout),
            lambda: target(method, url, headers, payload),
            lambda: target(method, url, headers, payload, timeout),
            lambda: target(url, method=method, headers=headers, json=payload, timeout=timeout),
            lambda: target(
                urllib.request.Request(
                    url, data=_request_bytes(payload), headers=headers, method=method
                ),
                timeout=timeout,
            ),
        )
        for form in forms:
            try:
                return form()
            except TypeError as exc:
                message = str(exc).lower()
                if any(hint in message for hint in mismatch):
                    last_error = exc
                    continue
                raise
    if last_error is not None:
        raise last_error
    raise RuntimeError("embeddings HTTP transport is not callable")


def _http_response(raw: Any) -> _HttpResponse:
    """Normalize tuple, mapping, or response-object transports to one shape."""
    if isinstance(raw, _HttpResponse):
        return raw
    status: Any = None
    body: Any = None
    if isinstance(raw, (tuple, list)) and raw:
        status = raw[0]
        body = raw[1] if len(raw) > 1 else None
    elif isinstance(raw, dict):
        status = raw.get("status", raw.get("status_code"))
        for key in ("json", "body", "data", "text"):
            if key in raw:
                body = raw[key]
                break
    else:
        for key in ("status_code", "status", "code"):
            if hasattr(raw, key):
                status = getattr(raw, key)
                break
        reader = getattr(raw, "read", None)
        if callable(reader):
            try:
                body = reader()
            except OSError:
                body = None
        if body is None:
            for key in ("json", "body", "content", "text"):
                value = getattr(raw, key, None)
                if callable(value):
                    try:
                        value = value()
                    except (TypeError, ValueError):
                        value = None
                if value is not None:
                    body = value
                    break
    try:
        status_code = int(status) if status is not None else 200
    except (TypeError, ValueError):
        status_code = 0
    return _HttpResponse(status_code, body, _body_text(body))


def _parse_embedding_rows(body: Any, expected: int) -> list[list[float] | None] | None:
    """Accept OpenAI `data`, `embeddings`, or bare arrays; flatten llama.cpp rows."""
    payload = _as_json(body)
    if isinstance(payload, dict):
        rows = payload.get("data") if isinstance(payload.get("data"), list) else None
        if rows is None:
            rows = payload.get("embeddings") if isinstance(payload.get("embeddings"), list) else None
    elif isinstance(payload, list):
        rows = payload
    else:
        rows = None
    if not isinstance(rows, list):
        return None
    ordered = list(rows)
    if ordered and all(isinstance(row, dict) and "index" in row for row in ordered):
        try:
            ordered.sort(key=lambda row: int(row["index"]))
        except (TypeError, ValueError):
            pass
    vectors: list[list[float] | None] = []
    for row in ordered[:expected]:
        raw = row.get("embedding") if isinstance(row, dict) else row
        if isinstance(raw, (list, tuple)) and raw and isinstance(raw[0], (list, tuple)):
            raw = raw[0]  # native llama.cpp wraps each vector one level deeper
        vectors.append(normalize_vector(raw))
    while len(vectors) < expected:
        vectors.append(None)
    return vectors


# ---------------------------------------------------------------------------
# Embedding client
# ---------------------------------------------------------------------------


class EmbeddingClient:
    """Fail-open embeddings client with two-tier, thread-safe vector caches."""

    def __init__(self, config: EmbeddingsConfig, transport: HttpTransport | None = None) -> None:
        self.config = config
        self._transport: HttpTransport = transport if transport is not None else default_http_transport
        self._lock = threading.RLock()
        self._transient: OrderedDict[str, list[float]] = OrderedDict()
        self._stable: OrderedDict[str, list[float]] = OrderedDict()
        declared = str(getattr(config, "model", "") or "").strip().lower()
        self._model: str | None = None if declared in {"", "auto", "cheapest"} else str(config.model)
        self._base_url = str(getattr(config, "base_url", "") or EMBEDDINGS_DEFAULT_BASE_URL).rstrip("/")
        self._timeout = max(0.05, float(getattr(config, "timeout_ms", 10_000) or 10_000) / 1000.0)
        self._batch_size = max(1, int(getattr(config, "batch_size", DEFAULT_BATCH_SIZE) or DEFAULT_BATCH_SIZE))
        self._max_input_chars = max(
            MIN_CLIPPED_CHARS, int(getattr(config, "max_input_chars", DEFAULT_MAX_INPUT_CHARS) or DEFAULT_MAX_INPUT_CHARS)
        )
        self._effective_input_chars = self._max_input_chars
        self._unavailable_until = 0.0
        self._discovery_failed_until = 0.0

    @property
    def config(self) -> EmbeddingsConfig:  # type: ignore[no-redef]
        return self._config

    @config.setter
    def config(self, value: EmbeddingsConfig) -> None:
        self._config = value

    @property
    def model(self) -> str | None:
        with self._lock:
            return self._model

    @property
    def model_name(self) -> str | None:
        return self.model

    def reset_caches(self) -> None:
        """Clear cached vectors and cooldowns (primarily for tests)."""
        with self._lock:
            self._transient.clear()
            self._stable.clear()
            self._effective_input_chars = self._max_input_chars
            self._unavailable_until = 0.0
            self._discovery_failed_until = 0.0

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        api_key = getattr(self._config, "api_key", None)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        return headers

    def _http(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
        timeout: float | None = None,
    ) -> _HttpResponse:
        url = f"{self._base_url}{path}"
        raw = _call_transport(
            self._transport, method, url, self._headers(), payload, timeout or self._timeout
        )
        return _http_response(raw)

    def _cache_get(self, key: str, stable: bool) -> list[float] | None:
        with self._lock:
            if key in self._stable:
                self._stable.move_to_end(key)
                return self._stable[key]
            if key in self._transient:
                vector = self._transient.pop(key)
                if stable:
                    self._stable[key] = vector  # promote repeatedly reused text
                else:
                    self._transient[key] = vector
                return vector
        return None

    def _cache_put(self, key: str, vector: list[float], stable: bool) -> None:
        cache = self._stable if stable else self._transient
        capacity = STABLE_CACHE_CAPACITY if stable else TRANSIENT_CACHE_CAPACITY
        with self._lock:
            cache[key] = vector
            cache.move_to_end(key)
            while len(cache) > capacity:
                cache.popitem(last=False)

    def _mark_unavailable(self) -> None:
        with self._lock:
            self._unavailable_until = time.monotonic() + RETRY_COOLDOWN_SECONDS

    def _cooling_down(self) -> bool:
        with self._lock:
            return time.monotonic() < self._unavailable_until

    def _resolve_model(self) -> str | None:
        """Resolve an explicit model once, probing /models with a short timeout."""
        with self._lock:
            if self._model:
                return self._model
            if time.monotonic() < self._discovery_failed_until:
                return None
        model: str | None = None
        try:
            response = self._http("GET", "/models", None, min(self._timeout, MODEL_DISCOVERY_TIMEOUT_SECONDS))
            if response.status == 200:
                payload = _as_json(response.body)
                if isinstance(payload, dict):
                    entries = payload.get("data") or payload.get("models")
                    if isinstance(entries, list) and entries and isinstance(entries[0], dict):
                        for key in ("id", "model", "name"):
                            candidate = entries[0].get(key)
                            if isinstance(candidate, str) and candidate.strip():
                                model = candidate.strip()
                                break
                    if not model:
                        for key in ("model", "name", "id"):
                            candidate = payload.get(key)
                            if isinstance(candidate, str) and candidate.strip():
                                model = candidate.strip()
                                break
                elif isinstance(payload, list) and payload and isinstance(payload[0], dict):
                    for key in ("id", "model", "name"):
                        candidate = payload[0].get(key)
                        if isinstance(candidate, str) and candidate.strip():
                            model = candidate.strip()
                            break
            if not model:
                provider = getattr(self._config, "provider", "")
                preset = AUTO_EMBEDDING_MODELS.get(provider, "") or str(provider or "")
                fallback = AUTO_EMBEDDING_MODELS.get(preset, "") if preset else ""
                model = str(fallback).strip() or None
        except Exception:
            model = None
        with self._lock:
            if model:
                self._model = model
            else:
                self._discovery_failed_until = time.monotonic() + RETRY_COOLDOWN_SECONDS
        return model

    def _request_once(self, inputs: list[str]) -> list[list[float] | None]:
        model = self._resolve_model()
        if not model:
            raise _EmbeddingRequestError("no embeddings model available")
        # Match llama.cpp numerics: one-text requests travel through a real batch.
        sent = list(inputs) + ([BATCH_SENTINEL] if len(inputs) == 1 else [])
        response = self._http("POST", "/embeddings", {"model": model, "input": sent})
        if response.status != 200:
            oversized = response.status == 413 or bool(_OVERSIZED_HINT_RE.search(response.text))
            raise _EmbeddingRequestError(f"embeddings HTTP {response.status}", oversized)
        vectors = _parse_embedding_rows(response.body, len(sent))
        if vectors is None:
            raise _EmbeddingRequestError("invalid embeddings response")
        return vectors[: len(inputs)]

    def _request_batch(self, inputs: list[str]) -> list[list[float] | None] | None:
        """Send a batch, retrying oversized inputs with progressively shorter text."""
        try:
            return self._request_once(inputs)
        except _EmbeddingRequestError as exc:
            if not exc.oversized:
                self._mark_unavailable()
                return None
        except Exception:
            self._mark_unavailable()
            return None

        results: list[list[float] | None] = []
        for text in inputs:
            current = text
            vector: list[float] | None = None
            for _attempt in range(4):
                try:
                    resolved = self._request_once([current])
                    vector = resolved[0] if resolved else None
                    break
                except _EmbeddingRequestError as retry_exc:
                    if not retry_exc.oversized:
                        self._mark_unavailable()
                        return None
                    shortened = max(MIN_RETRY_CHARS, int(len(current) * 0.8))
                    if shortened >= len(current):
                        break
                    current = current[:shortened]
                    with self._lock:
                        self._effective_input_chars = min(self._effective_input_chars, shortened)
                except Exception:
                    self._mark_unavailable()
                    return None
            results.append(vector)
        return results

    def embed(
        self,
        texts: Sequence[str],
        *,
        task: str = "search",
        roles: Sequence[str] | None = None,
        stable: bool = False,
    ) -> list[list[float]] | None:
        """Embed texts, returning cached vectors where possible or None if offline."""
        items = list(texts)
        if not items:
            return []
        model_id = self._resolve_model()
        with self._lock:
            cap = self._effective_input_chars
            batch_size = self._batch_size
        keys: list[str] = []
        unique: dict[str, str] = {}
        stable_by_key: dict[str, bool] = {}
        for index, text in enumerate(items):
            role = (
                ("query" if len(items) == 1 else "document")
                if roles is None
                else (roles[index] if index < len(roles) and roles[index] is not None else "document")
            )
            prepared = prepare_embedding_text(text, cap) or BATCH_SENTINEL
            prefixed = embedding_task_prefix(model_id, task, role) + prepared
            key = hash_embedding_text(f"{task}|{role}|{prefixed}")
            keys.append(key)
            unique.setdefault(key, prefixed)
            stable_by_key[key] = bool(stable) or stable_by_key.get(key, False)
        hits: dict[str, list[float] | None] = {
            key: self._cache_get(key, stable_by_key[key]) for key in unique
        }
        misses = [(key, unique[key]) for key in unique if hits[key] is None]
        failed = False
        if misses:
            if self._cooling_down():
                failed = True
            else:
                for offset in range(0, len(misses), batch_size):
                    batch = misses[offset : offset + batch_size]
                    vectors = self._request_batch([text for _key, text in batch])
                    if vectors is None or len(vectors) != len(batch):
                        failed = True
                        continue
                    for (key, _text), vector in zip(batch, vectors):
                        if vector is not None:
                            self._cache_put(key, vector, stable_by_key[key])
                            hits[key] = vector
        result = [hits[key] for key in keys]
        if failed and all(vector is None for vector in result):
            return None
        return result  # type: ignore[return-value]


# ---------------------------------------------------------------------------
# Retrieval and classification helpers
# ---------------------------------------------------------------------------


def select_relevant(
    client: EmbeddingClient,
    query: str,
    documents: Sequence[str],
    *,
    top_k: int = 4,
    min_score: float = 0.3,
    task: str = "search",
    stable: bool = True,
) -> list[tuple[int, float]] | None:
    """Rank documents by cosine similarity; None means the endpoint failed."""
    query_text = str(query or "").strip()
    docs = list(documents)
    if not docs or not query_text:
        return []
    vectors = client.embed(
        [query_text, *docs],
        task=task,
        roles=["query", *["document"] * len(docs)],
        stable=stable,
    )
    if vectors is None or len(vectors) != len(docs) + 1 or vectors[0] is None:
        return None
    query_vector = vectors[0]
    scored: list[tuple[int, float]] = []
    for index, vector in enumerate(vectors[1:]):
        if vector is None:
            continue
        score = cosine_similarity(query_vector, vector)
        if score >= min_score:
            scored.append((index, score))
    scored.sort(key=lambda entry: (-entry[1], entry[0]))
    return scored[: max(0, top_k)]


def select_skills_semantically(
    client: EmbeddingClient,
    query: str,
    documents: Sequence[str],
    *,
    min_score: float = 0.2,
) -> list[tuple[int, float]] | None:
    """Description-only skill ranking; the caller decides how many to suggest."""
    docs = list(documents)
    return select_relevant(
        client,
        query,
        docs,
        top_k=len(docs),
        min_score=min_score,
        task="search",
        stable=True,
    )


def classify_candidate(
    client: EmbeddingClient,
    text: str,
    keep: Mapping[str, str],
    drop: Mapping[str, str],
    *,
    keep_threshold: float = 0.6,
    margin: float = 0.02,
    top_n: int = 2,
) -> bool | None:
    """Ask which side a text resembles most; None only on endpoint failure."""
    candidate = str(text or "").strip()
    categories: list[tuple[bool, str]] = [(True, desc) for desc in keep.values()]
    categories.extend((False, desc) for desc in drop.values())
    if not candidate or not categories:
        return False
    vectors = client.embed(
        [candidate, *(desc for _side, desc in categories)],
        task="classification",
        roles=["query", *["document"] * len(categories)],
        stable=True,
    )
    if vectors is None or not vectors or vectors[0] is None:
        return None
    query_vector = vectors[0]

    # A mapping entry holds one description per category, so its top-n average
    # is that single cosine; top_n stays in the signature for callers.
    best_keep = 0.0
    best_drop = 0.0
    for index, (side, _description) in enumerate(categories, start=1):
        vector = vectors[index] if index < len(vectors) else None
        if vector is None:
            continue
        score = cosine_similarity(query_vector, vector)
        if side:
            best_keep = max(best_keep, score)
        else:
            best_drop = max(best_drop, score)
    return bool(keep) and best_keep >= keep_threshold and best_keep - best_drop >= margin


# ---------------------------------------------------------------------------
# Incremental semantic search index
# ---------------------------------------------------------------------------


@dataclass
class SearchChunk:
    path: str
    start_line: int
    end_line: int
    text: str
    mtime_ns: int
    size: int
    vector: list[float] | None = None
    is_code: bool = False


@dataclass
class SearchResult:
    path: str
    start_line: int
    end_line: int
    similarity: float
    text: str


@dataclass
class _IndexedFile:
    mtime_ns: int
    size: int
    chunks: list[SearchChunk]


def _is_code_path(path: str) -> bool:
    suffix = Path(path).suffix.lower()
    return suffix in _CODE_EXTENSIONS


def _is_searchable_file(name: str) -> bool:
    lower = name.lower()
    if lower in _MEMORY_FILE_NAMES or lower in _LOCKFILE_NAMES:
        return False
    if _SECRET_NAME_RE.search(name) or lower.endswith(".map"):
        return False
    suffix = Path(lower).suffix
    if suffix in _CERT_EXTENSIONS or suffix in _BINARY_EXTENSIONS:
        return False
    return not lower.endswith((".min.js", ".min.css"))


def _directory_allowed(directory: Path, name: str) -> bool:
    if (directory / name).is_symlink() or name in _SKIP_DIRS:
        return False
    return not name.startswith(".") or name in _ALLOWED_HIDDEN_DIRS


def iter_indexable_files(root: Path) -> Iterator[Path]:
    """Yield bounded, readable text files; hidden/build/generated trees are skipped."""
    yielded = 0
    for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
        base = Path(dirpath)
        dirnames[:] = sorted(name for name in dirnames if _directory_allowed(base, name))
        for name in sorted(filenames):
            if yielded >= SEARCH_MAX_FILES:
                return
            candidate = base / name
            if candidate.is_symlink() or not _is_searchable_file(name):
                continue
            try:
                info = candidate.stat()
            except OSError:
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_size <= 0:
                continue
            if info.st_size > SEARCH_FILE_MAX_BYTES:
                continue
            yielded += 1
            yield candidate


def chunk_lines(relative_path: str, text: str) -> list[tuple[int, int, str]]:
    """Split into overlapping 1-based inclusive line ranges.

    ``relative_path`` is accepted for callers that chunk per file and may inform
    future per-language splitting; chunking itself depends only on the text.
    """
    del relative_path
    lines = str(text or "").splitlines()
    chunks: list[tuple[int, int, str]] = []
    start = 0
    while start < len(lines):
        end = start
        chars = 0
        while end < len(lines):
            length = min(len(lines[end]), SEARCH_MAX_LINE_CHARS) + 1
            if end > start and chars + length > SEARCH_CHUNK_CHARS:
                break
            chars += length
            end += 1
        body = "\n".join(line[:SEARCH_MAX_LINE_CHARS] for line in lines[start:end])
        if body.strip():
            chunks.append((start + 1, end, body))
        if end >= len(lines):
            break
        start = max(end - SEARCH_CHUNK_OVERLAP_LINES, start + 1)
    return chunks


def _chunk_bytes(text: str) -> int:
    return len(text.encode("utf-8", "replace"))


class SemanticSearchIndex:
    """Lazy project index with TTL and bounded incremental rebuilds."""

    def __init__(self, client: EmbeddingClient, config: EmbeddingsConfig, root: str | Path) -> None:
        self.client = client
        self.config = config
        self.root = Path(root).expanduser().resolve()
        self._files: dict[str, _IndexedFile] = {}
        self._built_at = 0.0
        self._incomplete = True
        self._refreshing = False
        self._lock = threading.RLock()
        self._total_limit = max(
            1, int(getattr(config, "search_max_total_bytes", SEARCH_TOTAL_INDEX_BYTES) or SEARCH_TOTAL_INDEX_BYTES)
        )
        self._file_limit = max(
            1, int(getattr(config, "search_max_file_bytes", SEARCH_FILE_MAX_BYTES) or SEARCH_FILE_MAX_BYTES)
        )

    def invalidate(self) -> None:
        """Drop all vectors so the next search rebuilds from disk."""
        with self._lock:
            self._files.clear()
            self._built_at = 0.0
            self._incomplete = True

    def refresh(self, force: bool = False) -> None:
        """Reuse unchanged files and embed only bounded new/changed chunks."""
        with self._lock:
            if self._refreshing:
                return
            fresh = time.monotonic() - self._built_at < SEARCH_TTL_SECONDS
            if not force and not self._incomplete and fresh:
                return
            self._refreshing = True
        try:
            next_files: dict[str, _IndexedFile] = {}
            pending: list[tuple[str, int, int, list[tuple[int, int, str]], bool]] = []
            total = 0
            pending_chunks = 0
            partial = False
            for absolute in iter_indexable_files(self.root):
                if total >= self._total_limit:
                    partial = True
                    break
                try:
                    relative = absolute.relative_to(self.root).as_posix()
                    info = absolute.stat()
                except (OSError, ValueError):
                    continue
                if info.st_size > self._file_limit:
                    continue
                cached = self._files.get(relative)
                if cached and cached.mtime_ns == info.st_mtime_ns and cached.size == info.st_size:
                    used = sum(_chunk_bytes(chunk.text) for chunk in cached.chunks)
                    if total + used > self._total_limit:
                        partial = True
                        continue
                    next_files[relative] = cached
                    total += used
                    continue
                try:
                    raw = absolute.read_bytes()
                except OSError:
                    continue
                if b"\0" in raw:
                    continue
                chunks = chunk_lines(relative, raw.decode("utf-8", "replace"))
                if not chunks:
                    continue
                if pending and pending_chunks + len(chunks) > SEARCH_NEW_CHUNKS_PER_REFRESH:
                    partial = True
                    break
                added = sum(_chunk_bytes(chunk[2]) for chunk in chunks)
                if total + added > self._total_limit:
                    partial = True
                    continue
                pending.append((relative, info.st_mtime_ns, info.st_size, chunks, _is_code_path(relative)))
                pending_chunks += len(chunks)
                total += added

            if pending:
                documents = [
                    f"{relative}\n{chunk[2]}"
                    for relative, _mtime, _size, chunks, _code in pending
                    for chunk in chunks
                ]
                vectors = self.client.embed(
                    documents, task="search", roles=["document"] * len(documents), stable=True
                )
                if vectors is None or len(vectors) != len(documents) or all(v is None for v in vectors):
                    # Keep the previous index and retry on a later search.
                    with self._lock:
                        self._built_at = time.monotonic()
                        self._incomplete = True
                    return
                cursor = 0
                for relative, mtime_ns, size, chunks, is_code in pending:
                    stored: list[SearchChunk] = []
                    for start_line, end_line, body in chunks:
                        vector = vectors[cursor] if cursor < len(vectors) else None
                        cursor += 1
                        stored.append(
                            SearchChunk(relative, start_line, end_line, body, mtime_ns, size, vector, is_code)
                        )
                    next_files[relative] = _IndexedFile(mtime_ns, size, stored)
            with self._lock:
                self._files = next_files
                self._built_at = time.monotonic()
                self._incomplete = partial
        except (OSError, TypeError, ValueError):
            with self._lock:
                self._built_at = time.monotonic()
                self._incomplete = True
        finally:
            with self._lock:
                self._refreshing = False

    def _scope(self, path: str | None) -> str | None:
        """Return a normalized relative scope, or None when path escapes root."""
        if not path:
            return ""
        candidate = Path(path).expanduser()
        if not candidate.is_absolute():
            candidate = self.root / candidate
        try:
            relative = candidate.resolve().relative_to(self.root).as_posix()
        except ValueError:
            return None
        return "" if relative in {".", ""} else relative.rstrip("/")

    def search(self, query: str, path: str | None = None, top_k: int | None = None) -> str:
        """Render the closest chunks with their exact file and line range."""
        text = str(query or "").strip()
        if not text:
            return "No search query provided."
        scope = self._scope(path)
        if scope is None:
            return "Path must be inside the project root."
        self.refresh()
        candidates: list[SearchChunk] = []
        with self._lock:
            files = list(self._files.values())
            incomplete = self._incomplete
        for indexed in files:
            for chunk in indexed.chunks:
                if chunk.vector is None:
                    continue
                if scope and chunk.path != scope and not chunk.path.startswith(f"{scope}/"):
                    continue
                candidates.append(chunk)
        if not candidates:
            return "No semantic matches found in the indexed project files."
        query_vectors = self.client.embed([text], task="search", roles=["query"])
        if query_vectors is None or not query_vectors or query_vectors[0] is None:
            return SEARCH_UNAVAILABLE_MESSAGE
        query_vector = query_vectors[0]
        scored: list[tuple[float, float, SearchChunk]] = []
        for chunk in candidates:
            raw_score = cosine_similarity(query_vector, chunk.vector)
            scored.append(
                (raw_score + (SEARCH_CODE_PRIOR if chunk.is_code else 0.0), raw_score, chunk)
            )
        scored.sort(key=lambda entry: (-entry[0], entry[2].path, entry[2].start_line))
        if top_k is None:
            desired = int(getattr(self.config, "search_top_k", SEARCH_DEFAULT_TOP_K) or SEARCH_DEFAULT_TOP_K)
        else:
            desired = int(top_k)
        limit = max(1, min(SEARCH_MAX_TOP_K, desired))

        blocks: list[str] = []
        used = 0
        for _boost, raw_score, chunk in scored[:limit]:
            header = (
                f"### {chunk.path}:{chunk.start_line}-{chunk.end_line} "
                f"(similarity {raw_score:.3f})"
            )
            snippet = chunk.text[:SEARCH_FILE_CHARS]
            if len(chunk.text) > SEARCH_FILE_CHARS:
                snippet += "\n… [chunk truncated]"
            block = f"{header}\n```\n{snippet}\n```"
            if used + len(block) > SEARCH_TOTAL_OUTPUT_CHARS:
                break
            blocks.append(block)
            used += len(block) + 2
        if not blocks:
            return "No semantic matches found in the indexed project files."
        result = "\n\n".join(blocks)
        notices: list[str] = []
        if incomplete:
            notices.append(
                f"The index is still being built; repeat {SEMANTIC_SEARCH_TOOL} later for full coverage."
            )
        if len(blocks) < min(limit, len(scored)) or used > SEARCH_TOTAL_OUTPUT_CHARS:
            notices.append(
                f"Output was truncated; retry {SEMANTIC_SEARCH_TOOL} with a narrower path."
            )
        if notices:
            notices.append("Use grep for exact identifiers or read for whole files.")
            result += "\n\n" + "\n\n".join(notices)
        return result
