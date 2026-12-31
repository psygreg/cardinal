# Cardinal for Hermes

Cardinal adds a small embedding client and a tiny System One decision model to
the Hermes agent loop. It supplies semantic search, durable and short-term
memory, plan/confidence checks, a shell guardrail, an ACP edit-approval
guardrail, loop detection, a tiny-model enhancer, task-aware humanization
(writing/voice audits for Documentation and Document Review, voicing/audio/video/
compositing guidance for Media, UI unslopping for frontend work) and Burst
subagent orchestration. Every remote call fails open: a classifier or embeddings outage
may skip one suggestion, but it must not break the session or strand the agent
without its tools. The shell guardrail is the only feature allowed to block an
action on a safety verdict, and only on a confident danger score; the edit
guardrail only auto-approves edits it confidently classifies as safe and leaves
everything else to the editor's own approval prompt; Burst delegation can also
refuse a launch that violates its ownership or concurrency rules, always with a
concrete next step.

## Loading

The package entry point is `plugins/hermes/__init__.py`. When `hermes_sdk` is
importable it exports a module-level `plugin = Plugin()` (SDK API version
`0.1.0-beta`) using decorators for tools, hooks, middleware and skills. If the
SDK is unavailable the module exports a legacy `register(ctx)` fallback with a
reduced feature set. See [references/hermes-compat.md](skills/cardinal/references/hermes-compat.md)
for the exact registration surface and the degradation matrix.

## Manifest

`plugin.yaml` is hand-maintained. Hermes no longer ships a manifest generator;
`provides_tools`, `provides_hooks` and `provides_middleware` document the
capabilities the plugin registers and must be updated alongside registration
changes. Validate them against the real runtime contracts:

```
hermes plugins validate plugins/hermes
hermes plugins doctor plugins/hermes --ci
```

The validator fails when a tool, hook or middleware is registered without a
matching manifest entry and warns when a declared capability is not registered.

## Configuration

`plugin.yaml` declares the settings fields via `config_schema`, so
`hermes plugins config cardinal` (or Desktop Settings → Plugins → Cardinal)
edits them. Fields are flat keys grouped by prefix — `decision_*`,
`embeddings_*` and `burst_*` — plus top-level controls. The SDK adapter reads
each key with `services.settings.get(key)` and the legacy adapter with
`ctx.get_config(key)`. Nested `decision` / `embeddings` / `burst` blocks remain
accepted when editing `config.yaml` manually. Full keys, defaults and the exact
environment fallback names are in
[references/configuration.md](skills/cardinal/references/configuration.md).

`decision_api_key` and `embeddings_api_key` are secret fields stored in
`~/.hermes/.env` as `CARDINAL_DECISION_API_KEY` and
`CARDINAL_EMBEDDINGS_API_KEY`, never in `config.yaml`. Never write a literal
secret into a config file or example.

With no decision block the classifier tools are inactive. With no embeddings
block the embedding-backed features are inactive. Classifier and embedding
features otherwise degrade independently, so a local embeddings server can be
used without any decision endpoint and vice versa.

## Bundled skill

`skills/cardinal/SKILL.md` is the in-session operating guide: workflow
classification, staged confidence checks, shell guardrail behavior, memory
files, short-term plans and Burst delegation. Its companion references are
[configuration.md](skills/cardinal/references/configuration.md),
[architecture.md](skills/cardinal/references/architecture.md) and
[hermes-compat.md](skills/cardinal/references/hermes-compat.md). Repository
agent instructions (`AGENTS.md`, anything under `.ai/`) and project docs take
precedence over these instructions and over remembered preferences.

## Layout

| Module | Responsibility |
| --- | --- |
| `config.py` | Settings, presets, coercion and env fallbacks |
| `decision.py` | System One client, task type, confidence, shell guardrail, edit guardrail and loop detection |
| `embeddings.py` | Embeddings client and semantic search index |
| `memory.py` | Project memory, short-term plan file and answer cache |
| `user_memory.py` | Cross-project `USER_CARDINAL.md` preference memory |
| `enhancer.py` | Tiny-model prompt/context helper and tool-output compression |
| `humanizer.py` | Deterministic writing/UI/media humanization audits, preservation checks, voice presets and guides (`cardinal_humanize`); task-type notes |
| `search.py` | Lexical tool deferral and `cardinal_tool_search` |
| `burst.py` | Burst agents, delegation guards and `burst_wait` |
| `runtime.py` | Hook and tool wiring shared by the two host adapters |
| `acp_bridge.py` | Context-local ACP edit-approval requester installed from `tool_request` middleware for the edit guardrail |
| `tools.py` | Tool schemas and dispatch shared by the two host adapters |
| `plugin.py` | Hermes SDK plugin builder and entry registration |
| `compat.py` | Legacy host adapter |
| `__init__.py` | SDK-first entry point and legacy `register(ctx)` fallback |
