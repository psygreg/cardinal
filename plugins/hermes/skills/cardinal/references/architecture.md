# Architecture

## Entry points

`__init__.py` is SDK-first: when `hermes_sdk` (API version `0.1.0-beta`) is
importable it constructs and exports a module-level `plugin = Plugin()`, then
the decorated tools, hooks and middleware attach to it. If the SDK cannot be
imported, the same package exports a legacy `register(ctx)` that wires a subset
through `ctx.register_tool`, `ctx.register_hook` and `ctx.register_skill`.
Both paths share `runtime.py` logic and `config.py` resolution so behavior is
consistent wherever the host permits it. See
[hermes-compat.md](hermes-compat.md) for the exact surface and degraded modes.

Configuration enters as declared flat keys (`decision_*`, `embeddings_*`,
`burst_*` and top-level controls; optional nested `decision` / `embeddings` /
`burst` blocks are still accepted) read from SDK `services.settings.get(key)`
or legacy `ctx.get_config(key)`, then normalized by `config.py`. Those keys are
declared in `plugin.yaml`'s `config_schema`, which exposes them to Hermes'
settings UI (`hermes plugins config cardinal`). Nothing here mutates host state
before config resolves; a missing backend disables only its dependent features.

## Module map

| Module | Responsibility |
| --- | --- |
| `config.py` | Dataclasses and resolvers for decision, embeddings and burst settings; provider presets, auto-model mappings, numeric/boolean coercion, exact env fallback names and System One endpoint construction. |
| `decision.py` | Typed System One client with short outage cooldown and request-size retry; `systemone_task_type`, staged `systemone_check_confidence`, shell guardrail with local structural pre-screen and confident block, ACP edit guardrail with sensitive-path/content pre-screen, and repeated-call/text loop detection. |
| `embeddings.py` | OpenAI-compatible embeddings client with bounded batched requests, two-tier vector cache and model discovery; `semantic_search` with a lazy, bounded, incrementally refreshed project index. |
| `memory.py` | `.ai/LONGTERM.md` project memory, `.ai/SHORTTERM.md` plan/progress/findings (`cardinal_plan`, `cardinal_progress`, `cardinal_reminder`) and the semantic answer cache. |
| `user_memory.py` | Cross-project `USER_CARDINAL.md` preference memory (`cardinal_remember_user`, `cardinal_forget_user`). |
| `enhancer.py` | Tiny/local-model gating, task-routed compact prompt contracts, context compaction plan and extractive tool-output compression. |
| `humanizer.py` | Deterministic writing/UI/media humanization audits, fact-preservation checks, voice presets, guides and task-type humanization notes; powers `cardinal_humanize`. |
| `runtime.py` | Shared context, lifecycle, hook and tool logic, session-scoped state and per-call notes used by both host adapters. |
| `tools.py` | Shared tool schemas and dispatch for the SDK and legacy adapters. |
| `burst.py` | Burst-mode configuration, subagent guidance, concurrency guard and `burst_wait`. |
| `search.py` | Lexical tool deferral (`[d]` stubs) and `cardinal_tool_search`, which reveals deferred tool schemas for the rest of a session. |
| `plugin.py` | Hermes SDK plugin builder, hook/middleware registration, setup reload and legacy `register(ctx)` entry. |
| `acp_bridge.py` | Installs a classifier-aware ACP edit-approval requester through the module's context-local setter from `tool_request` middleware; no runtime rebinding of Hermes core, and a guarded no-op when the module is absent. |
| `compat.py` | Legacy-host adapter and capability shims where SDK middleware is unavailable. |
| `__init__.py` | SDK-first entry and legacy fallback export. |

Bundled skills live at `../SKILL.md` with the three references in this folder:
`configuration.md`, `architecture.md` (this file) and `hermes-compat.md`. They
are operational guidance, not executable code.

## Capability table

| Capability | Source | Enabled by | Behavior / limits |
| --- | --- | --- | --- |
| Workflow task type | `decision.py` | Decision model | One typed `choice` question per conversation from a one-sentence request summary; selects the persistent workflow instructions (Information, General, Documentation, Document Review, Media, Code, Code Review). Classifier failure leaves the conversation unclassified. |
| Humanization | `humanizer.py`, `runtime.py` | `humanizer` (default true) | Injects writing/voice rules for Documentation, audit rules for Document Review, voicing/audio/video/compositing post-production rules for Media, and UI direction/nine-pass rules when a Code, Code Review or General prompt touches a frontend; exposes read-only `cardinal_humanize` (`audit` writing/UI/media or `guide` writing/UI/media). Never edits files. |
| Staged confidence | `decision.py` | Decision model | `systemone_check_confidence` grades coverage and quality at `plan`, `draft` and `final`; `CONTINUE` / `VERIFY` / `COMPLETE` / `RESTART` directs the next step. Outages fail open. |
| Shell guardrail | `decision.py` | Decision model plus local pre-screen | Ordinary development commands are allowed without a model call; structural risks are confirmed by typed questions. Confident danger blocks the command, uncertain risk asks for approval. The only safety verdict allowed to block. |
| Edit approval guardrail | `decision.py`, `acp_bridge.py` | Decision model plus `tool_request` middleware and ACP requester context | Auto-approves `write_file`/`patch` proposals that pass the sensitive-path/content pre-screen and a compact `noul` risk score at or below `0.35`; risky, dangerous, sensitive or unavailable verdicts delegate to the editor prompt. Oversized local requests shrink and retry without tripping the outage cooldown. |
| Semantic search | `embeddings.py` | Embeddings endpoint | `semantic_search` over bounded text chunks with file paths and line ranges; vendor/credential files skipped, index refreshed incrementally. Unreachable endpoint suggests `grep`/`read`. |
| Project memory | `memory.py` | Embeddings plus a `.ai/` directory | `.ai/LONGTERM.md` retrieval and explicit/additional durable-fact capture; `cardinal_remember` / `cardinal_forget` edit it. Inert outside projects with `.ai/`. |
| User preference memory | `memory.py` | Embeddings | Repository-agnostic standing preferences via `cardinal_remember_user` / `cardinal_forget_user`. Repository instructions and `.ai/` docs always win conflicts. |
| Short-term planning | `memory.py` | Embeddings plus a `.ai/` directory | `.ai/SHORTTERM.md` holds an approved plan, findings and decisions; `cardinal_progress` marks in-progress at start and done at finish. Eligible: General, Documentation, Document Review, Media, Code, Code Review. Fresh plan per prompt, never stale goals. |
| Answer cache | `memory.py` | Embeddings with `cacheEnabled` | Near-duplicate opening questions above the similarity threshold reuse a stored answer without a provider call; bounded size and TTL. Disabled by default. |
| Tiny enhancer | `enhancer.py`, `runtime.py` | `tiny_enhancer`, local/named small model | Compact task contract, context folding, tool-output compression. On SDK hosts this runs as `llm_request` / `transform_tool_result` middleware; remote models are untouched. |
| Tool search / deferral | `search.py`, `runtime.py` | `tool_search` | Non-core tool schemas show `[d]` stubs until `cardinal_tool_search` reveals them. Lexical, no embeddings needed; SDK-only request middleware performs deferral. |
| Loop detection | `decision.py`, `runtime.py` | `loop_detection` | Exact and near-identical repeated tool calls emit a change-approach warning; repeated assistant text is detected locally. Advisory only. |
| Burst Mode | `burst.py` | `burst_enabled` | Registers/expects `burst-explore`, `burst-worker` and optional `burst-fetcher` launched via `delegate_task`; enforces read-only/no-shell rules, file ownership and the advertised concurrency cap, tracks children and polls them with `burst_wait`. |

## Failure boundary

Decision and embedding calls are fail-open with caches and cooldowns: no tool
disappears because of a transient outage, although its suggestion may be
skipped. The only deliberate hard stops are a confident shell-danger verdict
and Burst guard refusals, which always name the offending agent, owned path or
cap and state the concrete next action. The edit guardrail never adds a hard
stop: it only omits auto-approval, leaving the editor's prompt in place.
Repository-visible artifacts are limited to `.ai/LONGTERM.md`,
`.ai/SHORTTERM.md` and preference storage; the short-term file is local scratch
state, never committed by the plugin.
