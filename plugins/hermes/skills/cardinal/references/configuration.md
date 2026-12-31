# Configuration reference

## Where settings live

`load_plugin_config(settings, env=None)` in `plugins/hermes/config.py` reads
`plugins.entries.cardinal.settings` from the SDK's `services.settings` tree.
The legacy adapter reads the declared keys individually through
`ctx.get_config(key)`, and the SDK reads them through `services.settings.get(key)`;
the same keys and snake_case aliases work in both paths. An env mapping may be
passed explicitly in tests, otherwise the host process environment is used.
Flat `config_schema` keys, nested `decision` / `embeddings` / `burst` blocks and
a bare settings mapping are all accepted; see [Configuring in Hermes](#configuring-in-hermes)
below for the preferred path. Unknown keys are ignored; numeric values are
clamped.

## Configuring in Hermes

Hermes exposes Cardinal's option fields because `plugin.yaml` declares
`config_schema`. Run `hermes plugins config cardinal`, or open
Settings → Plugins → Cardinal in Hermes Desktop, to edit them. Values are written
under `plugins.entries.cardinal.settings` in `~/.hermes/config.yaml` using flat
snake_case keys: `decision_provider`, `decision_model`, `decision_base_url`,
`decision_timeout_ms`, `embeddings_provider`, `embeddings_model`,
`embeddings_base_url`, `embeddings_timeout_ms`, the `embeddings_*` feature keys
listed below, `debug_log`, `loop_detection`, `agent_docs`, `tiny_enhancer`,
`tool_search`, `humanizer`, `humanizer_voice`, `edit_guardrail`,
`inference_concurrency`, `burst_enabled`,
`burst_enforce`, `burst_multi_limit`, `burst_provider`, `burst_base_url` and
`burst_model`.

```yaml
plugins:
  entries:
    cardinal:
      settings:
        decision_provider: opencode-go
        decision_model: auto
        embeddings_provider: local
        embeddings_model: auto
        burst_enabled: false
```

`decision_api_key` and `embeddings_api_key` are secret fields in
`hermes plugins config cardinal`. They are stored in `~/.hermes/.env` as
`CARDINAL_DECISION_API_KEY` and `CARDINAL_EMBEDDINGS_API_KEY`, never in
`config.yaml`. Existing provider env keys (`OPENROUTER_API_KEY`, etc.) are also
honored by the resolver. If setting env variables manually, export them before
starting Hermes.

The legacy nested `decision` / `embeddings` / `burst` blocks and a bare settings
mapping remain accepted for manual config and SDK compatibility, with nested
values taking precedence over equivalent flat keys. Hermes' CLI and Desktop edit
only the flat `config_schema` keys.

## Decision model

Required only when typed classifiers are wanted. Always set a provider with a
known preset or set `baseURL` and `model` for `custom`.

| Key | Meaning / default |
| --- | --- |
| `provider` | `openrouter`, `opencode-go`, `opencode`, `llamacpp`, `lmstudio`, `ollama`, `custom`. Default `custom` when unset unless an env fallback supplies one. |
| `baseURL` (aliases `base_url`, `baseUrl`, `endpoint`) | Overrides preset. Presets: OpenRouter `https://openrouter.ai/api/v1`, OpenCode Go `https://opencode.ai/zen/go/v1`, OpenCode `https://opencode.ai/zen/v1`, llama.cpp `http://127.0.0.1:8080/v1`, LM Studio `http://127.0.0.1:1234/v1`, Ollama `http://127.0.0.1:11434/v1`; `custom` has no preset. |
| `model` (aliases `decisionModel`, `decision_model`) | Explicit model ID. `auto` / `cheapest` selects the preset default: OpenRouter `perplexity/pplx-decider-flash-v1.2`, OpenCode Go and OpenCode `jev-1.14`. Local and `custom` endpoints have no automatic decision ID — supply a model. |
| `apiKey` (alias `api_key`) | String or `{ env: NAME }` / `{ name: NAME }` indirection. Falls back to `CARDINAL_DECISION_API_KEY`, then `OPENROUTER_API_KEY` for OpenRouter or `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY` for OpenCode providers. |
| `timeout` (aliases `timeoutMs`, `timeout_ms`) | Milliseconds, clamped to 1,000–120,000; default 20,000. |

Endpoint construction (`system_one_endpoint`): OpenRouter (explicit provider or
an `openrouter.ai` host) uses `/api/alpha/decisions`; every other provider uses
`<baseURL>/systemone`. Already-qualified URLs are not doubled.

## Embeddings model

With no embeddings configuration (neither flat `embeddings_*` keys nor a
nested `embeddings` block), semantic search, both memory systems, short-term
plans, skill ranking and answer caching are inactive.

The key names below are the nested-block form. In flat `config.yaml` settings,
use the `embeddings_*` keys described in Configuring in Hermes above (for
example `embeddings_provider`, `embeddings_cache_enabled`); the names below stay
valid as aliases inside a nested block.

| Key | Meaning / default |
| --- | --- |
| `provider` | Same presets as decision, plus `local`. Unset defaults to `custom`; `local` defaults to `http://127.0.0.1:1118/v1`. |
| `baseURL` (aliases as above) | OpenAI-compatible `/embeddings` endpoint. Loopback hosts get local batch/input caps. |
| `model` (aliases `embeddingModel`, `embedding_model`) | `auto` means preset mapping — OpenRouter `perplexity/pplx-embed-v1-0.6b`, OpenCode Go/OpenCode `qwen3-embedding-8b` — or `/models` discovery on local endpoints. Supply an explicit ID for other providers. |
| `apiKey`, `timeout` | Same shapes and aliases as decision; default timeout 20,000 ms; fallback env `CARDINAL_EMBEDDINGS_API_KEY`. |
| `batchSize` / `batch_size` | Texts per request; default 4 local, 16 remote; clamped 1–64. |
| `maxInputChars` / `max_input_chars` | Input clipping cap; default 2,000 local, 8,000 remote; clamped 256–32,000. |
| `skillMinScore` / `skill_min_score` | Floor for description-based skill ranking, default 0.2. |
| `memoryEnabled` (`memory.enabled`, `memory_enabled`) | Durable `.ai/LONGTERM.md` memory, default true; inert without a `.ai/` directory. |
| `memoryTopK` (`memory.topK`) / `memoryMinScore` (`memory.minScore`) | Retrieval bound/root: top 4 chunks, minimum cosine 0.3. Ranges 1–32 and 0–1. |
| `memoryPrune` (`memory.prune`) | Remove facts explicitly superseded by a new memory, default false. |
| `shortTermEnabled` (`shortTerm.enabled`) | Per-task `.ai/SHORTTERM.md`, default true. |
| `searchEnabled` (`search.enabled`) | Incremental `semantic_search` index, default true. |
| `searchTopK` (`search.topK`) | Results returned, default 6, max 20. |
| `searchMaxFileBytes` (`search.maxFileBytes`) | Per-file index cap, default 524,288. |
| `searchMaxTotalBytes` (`search.maxTotalBytes`) | Whole-index cap, default 6,291,456. |
| `cacheEnabled` (`cache.enabled`) | Semantic answer cache, default false. |
| `cacheThreshold` (`cache.threshold`) | Similarity needed to reuse an answer, default 0.95, range 0.5–1. |
| `cacheMaxEntries` (`cache.maxEntries`) | Cache size, default 200, max 2,000. |
| `cacheTtlHours` (`cache.ttlHours`) | Entry lifetime, default 24 hours, range 0.1–720. |

Nested blocks take precedence over the equivalent flat keys. Secrets may be
referenced with `{ env: NAME }`; do not place literal keys in files or examples.

## Top-level controls

These are flat keys under `settings`, beside the optional legacy `decision`,
`embeddings` and `burst` blocks.

| Key | Meaning / default |
| --- | --- |
| `debugLog` / `debug_log` | Verbose diagnostics, default false. |
| `loopDetection` / `loop_detection` | `auto`, `on`, `off`; default `auto`. Boolean shorthand is normalized. |
| `agentDocs` / `agent_docs` | Agent-doc nudge mode, same values/default as loop detection. |
| `tinyEnhancer` / `tiny_enhancer` | Tiny-model prompt and output enhancer, default true. |
| `toolSearch` / `tool_search` | Lexical tool deferral plus `cardinal_tool_search`, default true. |
| `humanizer` / `humanizer_enabled` | Task-aware writing/media/UI humanization notes and the `cardinal_humanize` tool, default true. |
| `humanizerVoice` / `humanizer_voice` | Writing/voiceover voice preset: `crisp` (default), `warm`, `expert`, `story`. |
| `editGuardrail` / `edit_guardrail` | ACP file-edit approval automation, default true; inert without a decision model, disabled with false. |
| `inferenceConcurrency` / `inference_concurrency` | Shared gate width, default 4, clamped 1–8. |

## Burst Mode

Absent, `false`, `null` or `off` disables Burst entirely. Set
`burst_enabled: true` in flat Hermes settings, or use the legacy nested `burst`
block: a mapping enables it when `enabled: true`, a provider field (`provider`,
`baseURL`, `base_url`, `model`) is present, or the corresponding
`CARDINAL_BURST_*` env values are set.

| Key | Meaning / default |
| --- | --- |
| `enabled` | Master switch; absence of the whole block is the simplest off state. |
| `enforce` | `strict` (default), `writes` or `off`. Strict refuses broad searches and multi-file patches, while ownership guards still prevent two live workers sharing a file. |
| `multiLimit` / `multi_limit` | Configured positive cap on all live Burst children. When this key is **omitted**, the runtime advertises a default of 6 concurrent subagents; configure a positive integer to change the advertised cap. |
| `provider`, `baseURL` / `base_url`, `model` | Optional subagent model selection; set these for a remote provider or an OpenAI-compatible local endpoint. |

## Exact environment fallbacks

Handled in `config.py` by `resolve_decision_config`,
`resolve_embeddings_config`, `resolve_burst_config` and `load_plugin_config`:
the latter normalizes flat schema keys and nested blocks into the resolver
inputs, and the env fallbacks below remain unchanged, applying after the
explicit settings keys.

- Decision: `CARDINAL_DECISION_PROVIDER`, `CARDINAL_DECISION_BASE_URL`,
  `CARDINAL_DECISION_MODEL`, `CARDINAL_DECISION_API_KEY`; provider keys
  `OPENROUTER_API_KEY`, `OPENCODE_GO_API_KEY`, `OPENCODE_API_KEY`.
- Embeddings: `CARDINAL_EMBEDDINGS_PROVIDER`,
  `CARDINAL_EMBEDDINGS_BASE_URL`, `CARDINAL_EMBEDDINGS_MODEL`,
  `CARDINAL_EMBEDDINGS_API_KEY`.
- Burst: `CARDINAL_BURST_ENABLED`, `CARDINAL_BURST_ENFORCE`,
  `CARDINAL_BURST_MULTI_LIMIT`, `CARDINAL_BURST_PROVIDER`,
  `CARDINAL_BURST_BASE_URL`, `CARDINAL_BURST_MODEL`.
- Top level: `CARDINAL_DEBUG_LOG`, `CARDINAL_LOOP_DETECTION`,
  `CARDINAL_AGENT_DOCS`, `CARDINAL_TINY_ENHANCER`, `CARDINAL_TOOL_SEARCH`,
  `CARDINAL_EDIT_GUARDRAIL`, `CARDINAL_HUMANIZER`, `CARDINAL_HUMANIZER_VOICE`,
  `CARDINAL_INFERENCE_CONCURRENCY`.

Explicit settings keys win over env values. Empty values are treated as unset.
Only placeholders belong in documentation: export real credentials in the
environment that starts Hermes.

## Failure posture

Classifier and embedding requests are retried/cached and then fail open: a
timed-out decision model suppresses its suggestion rather than blocking work,
and an offline embeddings service disables semantic features temporarily. The
one deliberate exception is a confident shell-danger verdict: that command is
blocked. Boundary cases ask for explicit approval rather than blocking silently.
The edit guardrail follows the same posture: it only auto-approves an ACP edit
when the decision model confidently labels it safe, and a classifier outage
falls back to the editor's normal approval policy. Sensitive paths (credentials,
`.env`, `.git`, `.ssh`, agent instruction files, shell startup and system paths)
are never auto-approved.
