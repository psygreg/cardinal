# Hermes host compatibility

## SDK-first registration

`plugins/hermes/__init__.py` prefers the modern SDK (`hermes_sdk`, API version
`0.1.0-beta`). It creates and exports a module-level plugin object:

```python
from hermes_sdk import Plugin

plugin = Plugin()  # module-level export consumed by Hermes
```

Registration uses decorators on that object:

- `@plugin.tool` — expose Cardinal tools to the agent.
- `@plugin.on` — subscribe to host events/hooks.
- `@plugin.middleware` — intercept and transform requests/results. Important
  middleware points include `llm_request`, `tool_request`,
  `transform_tool_result` and `edit_args`-style tool argument rewriting.
- `@plugin.skill` — declare the bundled Cardinal skill (see `../SKILL.md`).

Tests that exercise the host surface can construct
`hermes_sdk.testing.TestHost()` and load `plugin`; pure resolver/client tests
can call the module functions directly without a host. Manifest fields
(`provides_tools`, `provides_hooks`, `provides_middleware`) are hand-maintained
in `plugin.yaml` and checked against registrations with
`hermes plugins validate plugins/hermes` and
`hermes plugins doctor plugins/hermes --ci`.

## Legacy fallback

When `hermes_sdk` is unavailable, importing the package instead exposes
`register(ctx)`:

- `register(ctx)` receives the legacy host context and wires the supported
  subset of tools and hooks.
- Tools are registered through `ctx.register_tool` with a **schema dict**
  describing name, description and JSON-Schema parameters.
- Event handlers use `ctx.register_hook`.
- Operational guidance is attached with `ctx.register_skill` (the same bundled
  skill file where the host accepts it).

The legacy context has no `llm_request` / `tool_request` middleware. Its
`pre_llm_call` hook can inject a note into the request or veto a call, but it
cannot rewrite arbitrary tool schemas or individual `edit_args` in the way SDK
middleware can. Registration failures in one channel must not suppress other
features: degrade per capability, never abandon the whole plugin.

## Configuration surface

Both adapters enumerate the declared setting keys explicitly: the SDK adapter
reads each one with `services.settings.get(key)`, the legacy adapter with
`ctx.get_config(key)`. Those keys are the flat `decision_*`, `embeddings_*` and
`burst_*` fields plus top-level controls declared in `plugin.yaml`'s
`config_schema`, which is the surface Hermes' settings UI edits (`hermes plugins
config cardinal`). Optional nested `decision` / `embeddings` / `burst` blocks
remain accepted for hand-edited `config.yaml`. Secret fields
(`decision_api_key`, `embeddings_api_key`) live in `~/.hermes/.env` as
`CARDINAL_DECISION_API_KEY` / `CARDINAL_EMBEDDINGS_API_KEY`, never in
`config.yaml`.

## Degradation matrix

| Capability | SDK host | Legacy host |
| --- | --- | --- |
| Workflow task type (`systemone_task_type`) | Tool + contextual note | Available |
| Staged confidence (`systemone_check_confidence`) | Tool + stage notes | Available; follow the returned verdict |
| Shell guardrail | Blocks confident danger, asks for approval at the boundary | Same block/approve behavior |
| Edit approval guardrail | Wraps ACP edit approval when `acp_adapter` is importable (in-process host) | Same bridge; unavailable when the plugin runs under host isolation or outside an ACP session |
| Burst delegation guards, subagent tracking and `burst_wait` | Full registration through `delegate_task` | Available where the host exposes subagents and tools |
| Skill registration (`@plugin.skill` / `ctx.register_skill`) | Bundled `cardinal` skill | Attached when supported; documentation remains readable on disk |
| Loop warning and tool-output compression | Via `transform_tool_result` middleware | Via `ctx.register_hook("transform_tool_result", ...)`, when provided |
| Semantic answer-cache block | `pre_llm_call` blocks near-duplicate prompts | Same `pre_llm_call` block; no request-body rewrite |
| Tiny-model history compaction | `llm_request` middleware folds context and scales to the model window | **Unavailable** — no `llm_request`; `pre_llm_call` can only inject or block |
| Tool deferral / `cardinal_tool_search` reveal | `tool_request` middleware swaps in `[d]` stubs and restores schemas | **Unavailable** — no `tool_request` middleware to alter tool definitions |
| `edit_args`-style tool argument rewriting | SDK middleware only | **Unavailable** — legacy hooks cannot rewrite individual tool calls |

Classifiers and embeddings remain fail-open on both hosts. The legacy adapter
must not announce a compaction or deferral decision it cannot enforce; report
the missing capability honestly and continue with the tools that are present.

No code in this adapter stages, commits, pushes or reverts repository changes.
It only registers plugin behavior and, at most, writes Cardinal's own memory
files for the active project.
