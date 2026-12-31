from __future__ import annotations

import math
import os
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import TypeAlias

DECISION_TIMEOUT_MS = 20_000
EMBEDDINGS_DEFAULT_BASE_URL = "http://127.0.0.1:1118/v1"
EMBEDDINGS_TIMEOUT_MS = 20_000
EMBEDDINGS_LOCAL_MAX_BATCH = 4
EMBEDDINGS_MAX_BATCH = 16
EMBEDDINGS_LOCAL_MAX_INPUT_CHARS = 2_000
EMBEDDINGS_MAX_INPUT_CHARS = 8_000

DECISION_PRESET_BASE_URLS: dict[str, str] = {
    "openrouter": "https://openrouter.ai/api/v1",
    "opencode-go": "https://opencode.ai/zen/go/v1",
    "opencode": "https://opencode.ai/zen/v1",
    "llamacpp": "http://127.0.0.1:8080/v1",
    "lmstudio": "http://127.0.0.1:1234/v1",
    "ollama": "http://127.0.0.1:11434/v1",
    "custom": "",
}

EMBEDDINGS_PRESET_BASE_URLS: dict[str, str] = {
    "openrouter": "https://openrouter.ai/api/v1",
    "opencode-go": "https://opencode.ai/zen/go/v1",
    "opencode": "https://opencode.ai/zen/v1",
    "llamacpp": "http://127.0.0.1:8080/v1",
    "lmstudio": "http://127.0.0.1:1234/v1",
    "ollama": "http://127.0.0.1:11434/v1",
    "custom": "",
    "local": EMBEDDINGS_DEFAULT_BASE_URL,
}

AUTO_DECISION_MODELS: dict[str, str] = {
    "openrouter": "perplexity/pplx-decider-flash-v1.2",
    "opencode-go": "jev-1.14",
    "opencode": "jev-1.14",
}

AUTO_EMBEDDING_MODELS: dict[str, str] = {
    "openrouter": "perplexity/pplx-embed-v1-0.6b",
    "opencode-go": "qwen3-embedding-8b",
    "opencode": "qwen3-embedding-8b",
}

TASK_TYPE_TOOL = "systemone_task_type"
CONFIDENCE_TOOL = "systemone_check_confidence"
SEMANTIC_SEARCH_TOOL = "semantic_search"
MEMORY_REMEMBER_TOOL = "cardinal_remember"
MEMORY_FORGET_TOOL = "cardinal_forget"
SHORT_TERM_REMINDER_TOOL = "cardinal_reminder"
SHORT_TERM_PLAN_TOOL = "cardinal_plan"
SHORT_TERM_PROGRESS_TOOL = "cardinal_progress"
TOOL_SEARCH_TOOL = "cardinal_tool_search"

HttpTransport: TypeAlias = Callable[
    [str, str, Mapping[str, str], bytes | None, float], tuple[int, bytes]
]

_TRUE_STRINGS = frozenset({"1", "true", "yes", "on"})
_FALSE_STRINGS = frozenset({"0", "false", "no", "off"})
_OFF_VALUES = _FALSE_STRINGS | {"none", "null"}
_AUTO_MODEL_VALUES = frozenset({"auto", "cheapest"})
_LOCAL_PROVIDERS = frozenset({"local", "llamacpp", "lmstudio", "ollama"})

SETTINGS_KEYS: tuple[str, ...] = (
    "decision",
    "embeddings",
    "burst",
    "debug_log",
    "loop_detection",
    "agent_docs",
    "tiny_enhancer",
    "tool_search",
    "edit_guardrail",
    "humanizer",
    "humanizer_voice",
    "inference_concurrency",
    "decision_provider",
    "decision_model",
    "decision_base_url",
    "decision_timeout_ms",
    "decision_api_key",
    "embeddings_provider",
    "embeddings_model",
    "embeddings_base_url",
    "embeddings_timeout_ms",
    "embeddings_api_key",
    "embeddings_batch_size",
    "embeddings_max_input_chars",
    "embeddings_skill_min_score",
    "embeddings_memory_enabled",
    "embeddings_memory_top_k",
    "embeddings_memory_min_score",
    "embeddings_memory_prune",
    "embeddings_short_term_enabled",
    "embeddings_search_enabled",
    "embeddings_search_top_k",
    "embeddings_search_max_file_bytes",
    "embeddings_search_max_total_bytes",
    "embeddings_cache_enabled",
    "embeddings_cache_threshold",
    "embeddings_cache_max_entries",
    "embeddings_cache_ttl_hours",
    "burst_enabled",
    "burst_enforce",
    "burst_multi_limit",
    "burst_provider",
    "burst_base_url",
    "burst_model",
)

DECISION_FLAT_KEYS: dict[str, str] = {
    "provider": "decision_provider",
    "model": "decision_model",
    "baseURL": "decision_base_url",
    "timeoutMs": "decision_timeout_ms",
    "apiKey": "decision_api_key",
}

EMBEDDINGS_FLAT_KEYS: dict[str, str] = {
    "provider": "embeddings_provider",
    "model": "embeddings_model",
    "baseURL": "embeddings_base_url",
    "timeoutMs": "embeddings_timeout_ms",
    "apiKey": "embeddings_api_key",
    "batchSize": "embeddings_batch_size",
    "maxInputChars": "embeddings_max_input_chars",
    "skillMinScore": "embeddings_skill_min_score",
    "memoryEnabled": "embeddings_memory_enabled",
    "memoryTopK": "embeddings_memory_top_k",
    "memoryMinScore": "embeddings_memory_min_score",
    "memoryPrune": "embeddings_memory_prune",
    "shortTermEnabled": "embeddings_short_term_enabled",
    "searchEnabled": "embeddings_search_enabled",
    "searchTopK": "embeddings_search_top_k",
    "searchMaxFileBytes": "embeddings_search_max_file_bytes",
    "searchMaxTotalBytes": "embeddings_search_max_total_bytes",
    "cacheEnabled": "embeddings_cache_enabled",
    "cacheThreshold": "embeddings_cache_threshold",
    "cacheMaxEntries": "embeddings_cache_max_entries",
    "cacheTtlHours": "embeddings_cache_ttl_hours",
}

BURST_FLAT_KEYS: dict[str, str] = {
    "enabled": "burst_enabled",
    "enforce": "burst_enforce",
    "multiLimit": "burst_multi_limit",
    "provider": "burst_provider",
    "baseURL": "burst_base_url",
    "model": "burst_model",
}


def collect_settings_snapshot(getter: object) -> dict[str, object]:
    snapshot: dict[str, object] = {}
    if not callable(getter):
        return snapshot
    for key in SETTINGS_KEYS:
        try:
            value = getter(key, None)
        except TypeError:
            try:
                value = getter(key)
            except Exception:
                continue
        except Exception:
            continue
        if value is not None:
            snapshot[key] = value
    return snapshot


@dataclass(frozen=True)
class DecisionConfig:
    provider: str
    base_url: str
    model: str
    api_key: str = ""
    timeout_ms: int = DECISION_TIMEOUT_MS


@dataclass(frozen=True)
class EmbeddingsConfig:
    provider: str
    base_url: str
    model: str
    api_key: str = ""
    timeout_ms: int = EMBEDDINGS_TIMEOUT_MS
    batch_size: int = EMBEDDINGS_LOCAL_MAX_BATCH
    max_input_chars: int = EMBEDDINGS_LOCAL_MAX_INPUT_CHARS
    skill_min_score: float = 0.2
    memory_enabled: bool = True
    memory_top_k: int = 4
    memory_min_score: float = 0.3
    memory_prune: bool = False
    short_term_enabled: bool = True
    search_enabled: bool = True
    search_top_k: int = 6
    search_max_file_bytes: int = 512 * 1024
    search_max_total_bytes: int = 6 * 1024 * 1024
    cache_enabled: bool = False
    cache_threshold: float = 0.95
    cache_max_entries: int = 200
    cache_ttl_hours: float = 24.0


@dataclass(frozen=True)
class BurstConfig:
    enabled: bool = True
    enforce: str = "strict"
    multi_limit: int | None = None
    provider: str = ""
    base_url: str = ""
    model: str = ""


@dataclass(frozen=True)
class PluginConfig:
    decision: DecisionConfig | None
    embeddings: EmbeddingsConfig | None
    burst: BurstConfig | None
    debug_log: bool = False
    loop_detection: str = "auto"
    agent_docs: str = "auto"
    tiny_enhancer: bool = True
    tool_search: bool = True
    edit_guardrail: bool = True
    humanizer: bool = True
    humanizer_voice: str = "crisp"
    inference_concurrency: int = 4

    @property
    def decision_enabled(self) -> bool:
        return self.decision is not None

    @property
    def embeddings_enabled(self) -> bool:
        return self.embeddings is not None

    @property
    def memory_enabled(self) -> bool:
        return self.embeddings is not None and self.embeddings.memory_enabled

    @property
    def short_term_enabled(self) -> bool:
        return self.embeddings is not None and self.embeddings.short_term_enabled

    @property
    def search_enabled(self) -> bool:
        return self.embeddings is not None and self.embeddings.search_enabled

    @property
    def answer_cache_enabled(self) -> bool:
        return self.embeddings is not None and self.embeddings.cache_enabled


def _lookup(source: object, key: str, default: object = None) -> object:
    if source is None:
        return default
    if isinstance(source, Mapping):
        return source.get(key, default)
    getter = getattr(source, "get", None)
    if callable(getter):
        try:
            return getter(key, default)
        except TypeError:
            try:
                return getter(key)
            except Exception:
                return default
        except Exception:
            return default
    try:
        return getattr(source, key, default)
    except Exception:
        return default


def _pick(source: object, *keys: str) -> object:
    for key in keys:
        value = _lookup(source, key)
        if value is not None:
            return value
    return None


def _first_present(*values: object) -> object:
    for value in values:
        if value is not None:
            return value
    return None


def _env_text(env: Mapping[str, str], key: str) -> str:
    return coerce_str(_lookup(env, key))


def _numeric(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        try:
            number = float(value.strip())
        except (TypeError, ValueError):
            return None
    else:
        return None
    if not math.isfinite(number):
        return None
    return number


def coerce_int(value: object, default: int, minimum: int, maximum: int) -> int:
    number = _numeric(value)
    if number is None:
        return default
    return min(maximum, max(minimum, int(number)))


def coerce_float(value: object, default: float, minimum: float, maximum: float) -> float:
    number = _numeric(value)
    if number is None:
        return default
    return min(maximum, max(minimum, number))


def coerce_bool(value: object, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    if isinstance(value, (int, float)):
        number = _numeric(value)
        return bool(number) if number is not None else default
    if isinstance(value, str):
        text = value.strip().lower()
        if text in _TRUE_STRINGS:
            return True
        if text in _FALSE_STRINGS:
            return False
    return default


def coerce_str(value: object, default: str = "") -> str:
    if isinstance(value, str):
        return value.strip()
    return default


def _is_explicit_off(value: object) -> bool:
    if value is False:
        return True
    if isinstance(value, str):
        return value.strip().lower() in _OFF_VALUES
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value == 0
    return False


def _merged_section(
    root: object, block_key: str, flat_map: Mapping[str, str]
) -> object:
    nested = _lookup(root, block_key)
    if _is_explicit_off(nested):
        return nested
    source: dict[str, object] = {}
    if isinstance(nested, Mapping):
        source.update(nested)
    elif isinstance(nested, str) and nested.strip():
        source["baseURL"] = nested.strip()
    flat_present = False
    for target_key, flat_key in flat_map.items():
        value = _lookup(root, flat_key)
        if value is None:
            continue
        if isinstance(value, str) and not value.strip():
            continue
        flat_present = True
        if target_key not in source:
            source[target_key] = value
    if flat_present or source:
        return source
    return None


def _resolve_api_key(
    source: object, env: Mapping[str, str], env_key: str, provider: str
) -> str:
    raw = _pick(source, "apiKey", "api_key")
    if isinstance(raw, Mapping):
        raw = _env_text(env, coerce_str(_pick(raw, "env", "name")))
    key = coerce_str(raw)
    if key:
        return key
    key = _env_text(env, env_key)
    if key:
        return key
    if provider == "openrouter":
        return _env_text(env, "OPENROUTER_API_KEY")
    if provider in {"opencode", "opencode-go"}:
        return _env_text(env, "OPENCODE_GO_API_KEY") or _env_text(env, "OPENCODE_API_KEY")
    return ""


def resolve_decision_config(
    raw: object, env: Mapping[str, str] | None = None
) -> DecisionConfig | None:
    environ = os.environ if env is None else env
    if _is_explicit_off(raw):
        return None
    source: object
    if isinstance(raw, str):
        source = {"baseURL": raw}
    elif isinstance(raw, Mapping):
        source = raw
    else:
        source = {}

    provider = coerce_str(_pick(source, "provider"))
    if not provider:
        provider = _env_text(environ, "CARDINAL_DECISION_PROVIDER")
    if not provider:
        provider = "custom"
    provider_key = provider.lower()

    base_url = coerce_str(_pick(source, "baseURL", "base_url", "baseUrl", "endpoint"))
    if not base_url:
        base_url = _env_text(environ, "CARDINAL_DECISION_BASE_URL")
    if not base_url:
        base_url = DECISION_PRESET_BASE_URLS.get(provider_key, "")
    base_url = base_url.rstrip("/")

    model = coerce_str(_pick(source, "model", "decisionModel", "decision_model"))
    if not model:
        model = _env_text(environ, "CARDINAL_DECISION_MODEL")
    if not model or model.lower() in _AUTO_MODEL_VALUES:
        model = AUTO_DECISION_MODELS.get(provider_key, "")

    if not base_url or not model:
        return None

    timeout_ms = coerce_int(
        _pick(source, "timeoutMs", "timeout_ms", "timeout"),
        DECISION_TIMEOUT_MS,
        1_000,
        120_000,
    )
    return DecisionConfig(
        provider=provider,
        base_url=base_url,
        model=model,
        api_key=_resolve_api_key(source, environ, "CARDINAL_DECISION_API_KEY", provider_key),
        timeout_ms=timeout_ms,
    )


def _is_loopback(url: str) -> bool:
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").lower()
    except ValueError:
        return False
    return host in {"localhost", "::1"} or host.startswith("127.")


def _feature(value: object, default_enabled: bool) -> tuple[bool, object]:
    if value is None:
        return default_enabled, None
    if isinstance(value, Mapping):
        return coerce_bool(_lookup(value, "enabled"), True), value
    if isinstance(value, bool):
        return value, None
    if isinstance(value, str):
        text = value.strip().lower()
        if text in _TRUE_STRINGS:
            return True, None
        if text in _OFF_VALUES:
            return False, None
    return coerce_bool(value, default_enabled), None


def resolve_embeddings_config(
    raw: object, env: Mapping[str, str] | None = None
) -> EmbeddingsConfig | None:
    environ = os.environ if env is None else env
    if _is_explicit_off(raw):
        return None
    if raw is None:
        env_present = any(
            _env_text(environ, key)
            for key in (
                "CARDINAL_EMBEDDINGS_PROVIDER",
                "CARDINAL_EMBEDDINGS_BASE_URL",
                "CARDINAL_EMBEDDINGS_MODEL",
                "CARDINAL_EMBEDDINGS_API_KEY",
            )
        )
        if not env_present:
            return None
    source: object
    if isinstance(raw, str):
        source = {"baseURL": raw}
    elif isinstance(raw, Mapping):
        source = dict(raw)
    else:
        source = {}

    provider = coerce_str(_pick(source, "provider"))
    if not provider:
        provider = _env_text(environ, "CARDINAL_EMBEDDINGS_PROVIDER")
    if not provider:
        provider = "custom"
    provider_key = provider.lower()

    base_url = coerce_str(_pick(source, "baseURL", "base_url", "baseUrl", "endpoint"))
    if not base_url:
        base_url = _env_text(environ, "CARDINAL_EMBEDDINGS_BASE_URL")
    if not base_url:
        base_url = EMBEDDINGS_PRESET_BASE_URLS.get(
            provider_key, EMBEDDINGS_DEFAULT_BASE_URL
        )
    base_url = base_url.rstrip("/")

    model = coerce_str(_pick(source, "model", "embeddingModel", "embedding_model"))
    if not model:
        model = _env_text(environ, "CARDINAL_EMBEDDINGS_MODEL")
    if not model or model.lower() in _AUTO_MODEL_VALUES:
        model = AUTO_EMBEDDING_MODELS.get(provider_key, "")

    local = provider_key in _LOCAL_PROVIDERS or _is_loopback(base_url)
    timeout_ms = coerce_int(
        _pick(source, "timeoutMs", "timeout_ms", "timeout"),
        EMBEDDINGS_TIMEOUT_MS,
        1_000,
        120_000,
    )
    batch_size = coerce_int(
        _pick(source, "batchSize", "batch_size"),
        EMBEDDINGS_LOCAL_MAX_BATCH if local else EMBEDDINGS_MAX_BATCH,
        1,
        64,
    )
    max_input_chars = coerce_int(
        _pick(source, "maxInputChars", "max_input_chars"),
        EMBEDDINGS_LOCAL_MAX_INPUT_CHARS if local else EMBEDDINGS_MAX_INPUT_CHARS,
        256,
        32_000,
    )
    skill_min_score = coerce_float(
        _pick(source, "skillMinScore", "skill_min_score"), 0.2, 0.0, 1.0
    )

    memory_enabled, memory_details = _feature(
        _first_present(
            _pick(source, "memory"),
            _pick(source, "memoryEnabled", "memory_enabled"),
        ),
        True,
    )
    memory_top_k = coerce_int(
        _first_present(
            _pick(memory_details, "topK", "top_k"),
            _pick(source, "memoryTopK", "memory_top_k"),
        ),
        4,
        1,
        32,
    )
    memory_min_score = coerce_float(
        _first_present(
            _pick(memory_details, "minScore", "min_score"),
            _pick(source, "memoryMinScore", "memory_min_score"),
        ),
        0.3,
        0.0,
        1.0,
    )
    memory_prune = coerce_bool(
        _first_present(
            _pick(memory_details, "prune", "memoryPrune", "memory_prune"),
            _pick(source, "memoryPrune", "memory_prune"),
        ),
        False,
    )

    short_term_enabled, _ = _feature(
        _first_present(
            _pick(source, "shortTerm", "short_term"),
            _pick(source, "shortTermEnabled", "short_term_enabled"),
        ),
        True,
    )

    search_enabled, search_details = _feature(
        _first_present(
            _pick(source, "search"),
            _pick(source, "searchEnabled", "search_enabled"),
        ),
        True,
    )
    search_top_k = coerce_int(
        _first_present(
            _pick(search_details, "topK", "top_k"),
            _pick(source, "searchTopK", "search_top_k"),
        ),
        6,
        1,
        20,
    )
    search_max_file_bytes = coerce_int(
        _first_present(
            _pick(search_details, "maxFileBytes", "max_file_bytes"),
            _pick(source, "searchMaxFileBytes", "search_max_file_bytes"),
        ),
        512 * 1024,
        1,
        2**31 - 1,
    )
    search_max_total_bytes = coerce_int(
        _first_present(
            _pick(search_details, "maxTotalBytes", "max_total_bytes"),
            _pick(source, "searchMaxTotalBytes", "search_max_total_bytes"),
        ),
        6 * 1024 * 1024,
        1,
        2**31 - 1,
    )

    cache_enabled, cache_details = _feature(
        _first_present(
            _pick(source, "cache"),
            _pick(source, "cacheEnabled", "cache_enabled"),
        ),
        False,
    )
    cache_threshold = coerce_float(
        _first_present(
            _pick(cache_details, "threshold"),
            _pick(source, "cacheThreshold", "cache_threshold"),
        ),
        0.95,
        0.5,
        1.0,
    )
    cache_max_entries = coerce_int(
        _first_present(
            _pick(cache_details, "maxEntries", "max_entries"),
            _pick(source, "cacheMaxEntries", "cache_max_entries"),
        ),
        200,
        1,
        2_000,
    )
    cache_ttl_hours = coerce_float(
        _first_present(
            _pick(cache_details, "ttlHours", "ttl_hours"),
            _pick(source, "cacheTtlHours", "cache_ttl_hours"),
        ),
        24.0,
        0.1,
        720.0,
    )

    return EmbeddingsConfig(
        provider=provider,
        base_url=base_url,
        model=model,
        api_key=_resolve_api_key(
            source, environ, "CARDINAL_EMBEDDINGS_API_KEY", provider_key
        ),
        timeout_ms=timeout_ms,
        batch_size=batch_size,
        max_input_chars=max_input_chars,
        skill_min_score=skill_min_score,
        memory_enabled=memory_enabled,
        memory_top_k=memory_top_k,
        memory_min_score=memory_min_score,
        memory_prune=memory_prune,
        short_term_enabled=short_term_enabled,
        search_enabled=search_enabled,
        search_top_k=search_top_k,
        search_max_file_bytes=search_max_file_bytes,
        search_max_total_bytes=search_max_total_bytes,
        cache_enabled=cache_enabled,
        cache_threshold=cache_threshold,
        cache_max_entries=cache_max_entries,
        cache_ttl_hours=cache_ttl_hours,
    )


def resolve_burst_config(
    raw: object, env: Mapping[str, str] | None = None
) -> BurstConfig | None:
    environ = os.environ if env is None else env
    if _is_explicit_off(raw):
        return None
    source: object = dict(raw) if isinstance(raw, Mapping) else {}
    raw_enabled = _pick(source, "enabled")
    if _is_explicit_off(raw_enabled):
        return None

    env_enabled = coerce_bool(_env_text(environ, "CARDINAL_BURST_ENABLED"), False)
    env_values = {
        key: _env_text(environ, name)
        for key, name in (
            ("enforce", "CARDINAL_BURST_ENFORCE"),
            ("multi_limit", "CARDINAL_BURST_MULTI_LIMIT"),
            ("provider", "CARDINAL_BURST_PROVIDER"),
            ("base_url", "CARDINAL_BURST_BASE_URL"),
            ("model", "CARDINAL_BURST_MODEL"),
        )
    }
    env_fields_present = any(env_values.values())
    raw_fields_present = any(
        coerce_str(_pick(source, key))
        for key in ("provider", "baseURL", "base_url", "model")
    )
    enabled_true = coerce_bool(raw_enabled, False)
    if raw is True:
        enabled = True
    elif isinstance(raw, Mapping):
        enabled = (
            enabled_true or raw_fields_present or env_enabled or env_fields_present
        )
    else:
        enabled = env_enabled or env_fields_present
    if not enabled:
        return None

    enforce_text = coerce_str(
        _first_present(_pick(source, "enforce"), env_values["enforce"])
    ).lower()
    if enforce_text in {"strict", "writes", "off"}:
        enforce = enforce_text
    elif enforce_text in _TRUE_STRINGS:
        enforce = "strict"
    elif enforce_text in _FALSE_STRINGS or enforce_text in {"none", "null"}:
        enforce = "off"
    else:
        enforce = "strict"

    multi_limit_value = _first_present(
        _pick(source, "multiLimit", "multi_limit"), env_values["multi_limit"]
    )
    limit = coerce_int(multi_limit_value, 0, 0, 1_000_000)
    multi_limit = limit if limit >= 1 else None

    provider = coerce_str(
        _first_present(_pick(source, "provider"), env_values["provider"])
    )
    base_url = coerce_str(
        _first_present(
            _pick(source, "baseURL", "base_url", "baseUrl"), env_values["base_url"]
        )
    ).rstrip("/")
    model = coerce_str(_first_present(_pick(source, "model"), env_values["model"]))

    return BurstConfig(
        enabled=True,
        enforce=enforce,
        multi_limit=multi_limit,
        provider=provider,
        base_url=base_url,
        model=model,
    )


def load_plugin_config(
    settings: object = None, env: Mapping[str, str] | None = None
) -> PluginConfig:
    environ = os.environ if env is None else env
    plugins = _lookup(settings, "plugins")
    if plugins is None:
        root = {} if settings is None else settings
    else:
        entry = _lookup(_lookup(plugins, "entries"), "cardinal")
        if entry is None:
            entry = _lookup(plugins, "cardinal")
        section = _lookup(entry, "settings") if entry is not None else None
        root = section if section is not None else (entry if entry is not None else settings)

    debug_log = coerce_bool(
        _first_present(
            _lookup(root, "debugLog"),
            _lookup(root, "debug_log"),
            _env_text(environ, "CARDINAL_DEBUG_LOG") or None,
        ),
        False,
    )
    loop_detection = _normalize_mode(
        _first_present(
            _lookup(root, "loopDetection"),
            _lookup(root, "loop_detection"),
            _env_text(environ, "CARDINAL_LOOP_DETECTION") or None,
        )
    )
    agent_docs = _normalize_mode(
        _first_present(
            _lookup(root, "agentDocs"),
            _lookup(root, "agent_docs"),
            _env_text(environ, "CARDINAL_AGENT_DOCS") or None,
        )
    )
    tiny_enhancer = coerce_bool(
        _first_present(
            _lookup(root, "tinyEnhancer"),
            _lookup(root, "tiny_enhancer"),
            _env_text(environ, "CARDINAL_TINY_ENHANCER") or None,
        ),
        True,
    )
    tool_search = coerce_bool(
        _first_present(
            _lookup(root, "toolSearch"),
            _lookup(root, "tool_search"),
            _env_text(environ, "CARDINAL_TOOL_SEARCH") or None,
        ),
        True,
    )
    edit_guardrail = coerce_bool(
        _first_present(
            _lookup(root, "editGuardrail"),
            _lookup(root, "edit_guardrail"),
            _env_text(environ, "CARDINAL_EDIT_GUARDRAIL") or None,
        ),
        True,
    )
    humanizer = coerce_bool(
        _first_present(
            _lookup(root, "humanizer"),
            _lookup(root, "humanizer_enabled"),
            _env_text(environ, "CARDINAL_HUMANIZER") or None,
        ),
        True,
    )
    humanizer_voice = coerce_str(
        _first_present(
            _lookup(root, "humanizerVoice"),
            _lookup(root, "humanizer_voice"),
            _env_text(environ, "CARDINAL_HUMANIZER_VOICE") or None,
        )
    ).lower()
    if humanizer_voice not in {"crisp", "warm", "expert", "story"}:
        humanizer_voice = "crisp"
    inference_concurrency = coerce_int(
        _first_present(
            _lookup(root, "inferenceConcurrency"),
            _lookup(root, "inference_concurrency"),
            _env_text(environ, "CARDINAL_INFERENCE_CONCURRENCY") or None,
        ),
        4,
        1,
        8,
    )

    return PluginConfig(
        decision=resolve_decision_config(
            _merged_section(root, "decision", DECISION_FLAT_KEYS), environ
        ),
        embeddings=resolve_embeddings_config(
            _merged_section(root, "embeddings", EMBEDDINGS_FLAT_KEYS), environ
        ),
        burst=resolve_burst_config(
            _merged_section(root, "burst", BURST_FLAT_KEYS), environ
        ),
        debug_log=debug_log,
        loop_detection=loop_detection,
        agent_docs=agent_docs,
        tiny_enhancer=tiny_enhancer,
        tool_search=tool_search,
        edit_guardrail=edit_guardrail,
        humanizer=humanizer,
        humanizer_voice=humanizer_voice,
        inference_concurrency=inference_concurrency,
    )


def _normalize_mode(value: object, default: str = "auto") -> str:
    if value is None:
        return default
    if isinstance(value, bool):
        return "on" if value else "off"
    if isinstance(value, (int, float)):
        return "on" if value else "off"
    text = coerce_str(value).lower()
    if text in {"auto", "on", "off"}:
        return text
    if text in _TRUE_STRINGS:
        return "on"
    if text in _FALSE_STRINGS:
        return "off"
    return default


def system_one_endpoint(config: DecisionConfig) -> str:
    base = str(config.base_url or "").rstrip("/")
    base_lower = base.lower()
    is_openrouter = config.provider.lower() == "openrouter"
    if not is_openrouter:
        try:
            host = (urllib.parse.urlsplit(base).hostname or "").lower()
        except ValueError:
            host = ""
        is_openrouter = "openrouter.ai" in host
    if not is_openrouter:
        if base_lower.endswith("/systemone"):
            return base
        return f"{base}/systemone"
    if base_lower.endswith("/api/alpha/decisions"):
        return base
    if base_lower.endswith("/api/alpha"):
        return f"{base}/decisions"
    if base_lower.endswith("/api/v1"):
        return f"{base[: -len('/api/v1')]}/api/alpha/decisions"
    try:
        path = urllib.parse.urlsplit(base).path
    except ValueError:
        path = ""
    if path in {"", "/"}:
        return f"{base}/api/alpha/decisions"
    return f"{base}/decisions"


def default_http_transport(
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: bytes | str | bytearray | None,
    timeout_s: float,
) -> tuple[int, bytes]:
    data = body.encode("utf-8") if isinstance(body, str) else bytes(body) if body else None
    request = urllib.request.Request(
        url,
        data=data,
        headers=dict(headers),
        method=method.upper(),
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout_s) as response:
            status = getattr(response, "status", None) or response.getcode()
            payload = response.read()
    except urllib.error.HTTPError as exc:
        try:
            payload = exc.read()
        except Exception:
            payload = b""
        return int(exc.code), payload
    return int(status or 0), payload
