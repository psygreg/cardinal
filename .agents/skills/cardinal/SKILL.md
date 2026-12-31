---
name: cardinal
description: Brief on the Cardinal plugin's capabilities and the options that configure its decision and embeddings models (OpenCode Go and OpenRouter included)
---

# Cardinal plugin

An OpenCode plugin that puts an embeddings model in the agent loop for
orchestration (compaction, skills, memory, search, loop detection) and adds a
lexical tool-search layer, while keeping a System One decision model for command-risk
guarantees, confidence checks and one workflow classification per
conversation. This skill briefs the user on its capabilities and explains how
to configure it. It does not install anything itself.

## Plugin dependency

This skill covers an OpenCode plugin and assumes Cardinal is already installed
in the user's OpenCode setup. Installation and updates are managed through
OpenCode itself; do not attempt to install or update the plugin from inside a
session.

## Configuration

Plugin options live in the plugin entry inside the global
`opencode.json(c)` (normally `~/.config/opencode/opencode.jsonc`). The OpenCode
CLI may write a bare package string; the options belong in the object form:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "psygreg/cardinal",
      "options": {
        "decision": {
          "provider": "opencode-go"
        },
        "embeddings": {
          "provider": "opencode-go"
        }
      }
    }
  ]
}
```

Only general features that do not depend on either endpoint stay at the top
level: `debugLog`, `inferenceConcurrency`, `loopDetection`, `agentDocs`,
`tinyEnhancer`, `toolSearch`, `humanizer`, `humanizerVoice`, and the optional `obscura` block (disabled by
default, explicitly opt-in); see the Obscura integration section below.
Everything model-specific belongs in the `decision`, `embeddings` or optional
`burst` block. Old top-level decision keys and the
moved embeddings switches are still accepted with a deprecation warning; new
configurations should use the blocks.

Ask the user before changing their config, preserve unrelated entries and
comments, and never put a literal secret in this file. Use an `{env:NAME}`
reference instead, or leave `opencode-go` / `openrouter` on the account
credential described below. Never request, repeat or store a credential in the
conversation.

### Decision model (System One)

- `decision.provider`: `llamacpp`, `ollama`, `lmstudio`, `typesafe`,
  `openrouter`, `vercel`, `opencode`, `opencode-go`, or `custom`. It selects the
  default endpoint; `custom` requires `decision.baseURL`.
- `decision.model`: the decision model ID. Required for every provider except
  OpenCode Go and OpenRouter.
- On `decision.provider: "opencode-go"` or `"openrouter"`, omit `decision.model`
  (or use `"auto"` / `"cheapest"`) to let the plugin query that provider's
  catalog and use the cheapest advertised decision model. An explicit model ID
  always wins.
- `decision.baseURL`: overrides the preset. OpenCode Go's default is
  `https://opencode.ai/inference/go/systemone/v1`; OpenRouter's is
  `https://openrouter.ai/api/v1`, and its typed questions go to
  `https://openrouter.ai/api/alpha/decisions`.
- `decision.fallbackModel`, `decision.contextWindow`, and `decision.apiKey` are
  optional and live in the same block.
- `decision.workflowTask` (default `true`) classifies the conversation's
  opening request as Information, General, Documentation, Document Review, Media,
  Code or Code Review and injects the matching workflow instructions on every
  model call. General covers tasks that do not fit the other workflows and
  should be done straightforwardly and objectively; Documentation covers writing
  or editing docs for a subject or set of subjects in one or many files, with
  investigation and fact verification but no code, config or product change;
  Document Review covers proofreading or auditing an existing document for
  factual accuracy, spelling, grammar, punctuation, syntax, terminology,
  repetition and subtle writing mistakes without rewriting it; Media covers
  voicing, audio, video, compositing, motion graphics and post-production work
  on media assets/edits/renders (software or code changes for media stay Code);
  Code covers planned code, config or tooling work and adds accuracy and
  cleanliness rules such as following local conventions, running available
  linters, formatters, type checks and tests, and keeping comments short and
  purposeful; Code Review covers reviewing a pull request, diff, patch or
  contributed code for bugs, unintended interactions with the existing codebase,
  missing case handling and test gaps, confirming findings with temporary tests
  or harnesses when practical. Documentation-only and review-only work stays on
  its own type; a media-production summary is promoted to Media unless it
  explicitly requests code development, and a request to fix or implement
  changes is Code. A conversation keeps its first classification; classifier
  failure leaves it uninjected. Only the main conversation is classified;
  subagent child sessions are excluded.
- OpenCode Go uses the account signed in through the OpenCode integration; no
  separate key is needed. An explicit `decision.apiKey` (prefer `{env:NAME}`)
  still wins.
- OpenRouter accepts `decision.apiKey`, then `OPENROUTER_API_KEY` from the
  environment, then the OpenRouter credential already stored by OpenCode.
  Omitting `model` selects the cheapest advertised paid decision model from its
  live catalog; pin a `:free` model explicitly if you want one, but its daily
  cap also applies.

At the time of writing, OpenCode Go advertises these decision models (input
price per 1M tokens): `jev-1.14` ($0.042, normally the cheapest),
`gemini-decision-1` ($0.10), and `gpt-6-luna-decision` ($0.10). Prices and
availability can change; the automatic selection reads the live catalog.

### Embeddings model

- `embeddings.provider`: set to `"opencode-go"` or `"openrouter"` to use that
  provider's OpenAI-compatible embeddings endpoint. They default to
  `https://opencode.ai/inference/go/openai/v1` and
  `https://openrouter.ai/api/v1`, and use their own stored credential when
  `embeddings.apiKey` is absent.
- `embeddings.model`: omit it (or use `"auto"` / `"cheapest"`) to query that
  provider's catalog and use the cheapest advertised embeddings model. An
  explicit model ID always wins.
- For any other OpenAI-compatible endpoint, omit `embeddings.provider` and set
  `embeddings.baseURL` (default `http://127.0.0.1:1118/v1`) and optionally
  `embeddings.model` / `embeddings.apiKey`.
- At the time of writing, Go advertises `qwen3-embedding-8b` ($0.01, normally
  the cheapest), `text-embedding-3-small` ($0.02), and `gemini-embedding-2`
  ($0.20). Prices and availability can change.

### Burst Mode subagents

The optional `burst` block registers native subagents, `burst-explore`
(read-only exploration) and `burst-worker` (file edits), that the main agent
launches with the host's `subagent` tool for general, documentation, document
review, code and code review conversations; when the optional `obscura` integration is also enabled, a
third `burst-fetcher` agent specializes in web operations through Obscura tools.
A fetcher gets one narrow, self-contained web assignment with an explicit scope
and stop condition (target URLs, selectors or questions plus the exact answer or
artifact needed): it stops as soon as the assignment is answered or further
content is irrelevant, treats unrelated pages, code and links as out of scope,
and reports instead of continuing to analyze reachable code.
The main agent plans first, splits the reads and writes it needs
into the smallest self-contained assignments, and launches one assignment per
call; it always prefers more subagents with narrower task scopes over fewer
subagents carrying complex, multi-part tasks, and each launch returns
immediately so the assignments run concurrently. The main session keeps only
a `read` of one named file, a targeted one-file `grep`, direct `edit`/`write`
calls for specific corrections and `shell` verification; delegation stays the
default and there is no per-prompt direct-write cap. No Burst subagent may run
`shell` (the permission guard denies `shell`/`bash`/`terminal`): explorers inspect
through `read`/`grep`/`glob`/`semantic_search`, workers write through `edit`/`write`
only, and a fetcher uses Obscura's browser tools without editing repository files;
a worker reports the assignment's `Check:` command for the main
session to run. Before delegating, the main agent fixes the types, function
signatures and naming conventions; a worker that receives no contract for a
non-trivial change stops instead of inventing one. A worker keeps every
`oldString` unique with surrounding context, skips an edit whose `oldString`
and `newString` are identical, re-reads and extends context instead of
retrying a multiple-match error, and verifies each change landed exactly once.
The plugin also pre-checks each worker edit against the file: it repairs alias
keys, a code fence, escaped newlines and whitespace drift, refuses a no-op, an
already-applied change or an ambiguous match with the exact next step, and
points a miss at the closest exact text. A child that keeps failing is cut off
as well: after three consecutive tool errors its next call is refused with a
directive to report, and after three ignored directives every tool call is
refused.

`"provider": "opencode-go"` or `"openrouter"` enables the block and resolves
the subagent model from that provider's catalog; omit `model` to use the
cheapest paid tool-capable chat model (free promotional models are skipped
because they are rate-limited), or pin one. `"enabled": true` without a
provider uses the main session's model. `multiLimit` (positive integer) caps
every live Burst subagent — `burst-explore`, `burst-worker` and, when Obscura is
enabled, `burst-fetcher` together, not
explorers only — and refuses a launch of any kind until one child reports;
the one-worker-per-file rule is separate and still bounds writers, it does not
cap how many independent workers run. The per-request note opens with a
`**Concurrency: N.**` line stating the current cap, saying the Burst subagents
share it, and advising one subagent per independent assignment when no cap is
set; it is rebuilt on every model call and re-reads the configured limit. It
also states the preference for more subagents with narrower task scopes over
fewer subagents carrying complex, multi-part tasks. The note adds that the main
agent must never widen a fetcher's scope or ask it to analyze an entire remote
site or codebase; launch a targeted follow-up instead.

The block also accepts a local OpenAI-compatible endpoint. Set
`burst.baseURL` (for example `http://127.0.0.1:8080/v1`) — it implies
`"provider": "local"` — or set `"provider": "local"` explicitly with
`burst.baseURL`; `baseURL` cannot be combined with `opencode-go`/`openrouter`.
A local setup requires `burst.model` (there is no cheapest-model fallback), and
`burst.apiKey` is optional (`{env:NAME}` supported; omitted means no
Authorization header). `burst.contextWindow` is optional: when omitted the plugin
probes `GET <baseURL>/models` once and reads the model's reported context length
(`context_length`, `max_model_len`, `max_context_length`, `context_window`,
`n_ctx`, `meta.n_ctx`, `meta.n_ctx_train` or `details.context_length`) — set it
explicitly when the server does not report one. The local model is honored only
when its context window is at least 128000 tokens; a smaller or undiscoverable
window disables Burst Mode entirely (no agents, note or enforcement registered,
with a warning) rather than inheriting the main model. An explicit
`burst.contextWindow` is authoritative. When accepted, the plugin registers a
synthetic host provider `cardinal-burst-local` backed by
`@opencode/ai/providers/openai-compatible` and pins every Burst agent to that
local model, adding the provider only after the context check passes.

The main agent then calls `burst_wait` to sleep and poll the tracked children:
each call waits a few seconds (default 20, max 60), then reports every child as
running, reported, failed or stopped without a report, with its last activity
(a live child idle for 90 seconds is flagged as possibly stalled) and the exact
transcript errors. Calling it again while a child runs keeps the main agent on
the task instead of ending its turn, polling in prose or repeating a child's
work. An `experimental.idle` hook also holds the turn open while children run,
and a 10-minute timeout (or a child that stops with an empty final report)
sends a synthetic resume naming the child ids and relaying the errors observed
in their transcripts. Each child must report an `## Errors` section with the
exact failed tool call/path and the full error text instead of stopping
silently; because no child has a shell, a worker reports the check for the main
agent to run.

Enforcement plans and delegates instead of merely advising. With the default
`enforce: "strict"`, the main conversation cannot use a broad
`grep`/`glob`/`semantic_search` (a `grep` with a file path is allowed) and
cannot call `patch`, which can span files; direct edits are not capped and are
meant for specific corrections. `subagent` may only open the Burst agents
(plus the `document-reviewer` and `image-scrubber` safety agents), a worker
assignment needs at least one path under `Files:`, and workers are limited to
their assigned files with one live worker per path. `multiLimit` caps every
live Burst subagent together — `burst-explore`, `burst-worker` and the optional
`burst-fetcher` — so a launch of any kind is refused while the cap is reached; the one-worker-per-file
rule is a separate conflict rule that bounds writers, not the total worker
count. The per-request note opens with a `**Concurrency: N.**` line giving the
current cap, says the Burst subagents share it, and is rebuilt on every model
call and re-read from the configured `burst.multiLimit`. `"writes"` keeps only
the `patch` refusal and lets broad searches and direct edits through; `"off"`
leaves the rules advisory.
Without a `burst` block nothing is registered.

Top-level tool-search toggle: `toolSearch` (`true`). Top-level humanization
controls: `humanizer` (`true`) injects task-aware writing/media/UI rules and
exposes the read-only `cardinal_humanize` tool; `humanizerVoice` (`crisp`; also
`warm`, `expert`, `story`) picks the writing/voiceover voice preset. The tool
audits writing against theclaymethod/unslop's phrase/structure/constraint rules,
audits UI source against heydamir/unslop's slop signs, audits media
scripts/overlay UI with `medium="media"`, and returns a full writing, UI or
media guide; Documentation and Document Review get writing/audit notes, Media
gets the voicing/audio/video/compositing post-production note and guide, and
Code/General prompts that touch a frontend get the UI direction and nine-pass
order. Feature switches and
defaults inside `embeddings`: `skillMinScore` (`0.2`, one global
floor for every embedder), skill suggestions always use the full
`suggest` policy (`skillSuggestions` / `skills` are accepted but ignored),
`memory` (`true`), `memoryTopK` (`4`), `memoryMinScore` (`0.3`),
`memoryPrune` (`true`), `shortTerm` (`true`), `userMemory` (`true`),
`userMemoryPath` (defaults to `USER_CARDINAL.md` in the system Documents
directory), `userMemoryTopK` (`4`), `userMemoryMinScore` (`0.3`), `search`
(`true`), `cache` (`false`),
`cacheThreshold` (`0.95`), `cacheMaxEntries` (`200`), `timeoutMs` (`20000`),
`batchSize` (4 local / 16 remote), and `maxInputChars` (2,000 local / 8,000
remote).

## Obscura integration

The optional top-level `obscura` block enables an Obscura CDP/MCP integration
for web automation. It is **disabled by default**: set `"obscura": { "enabled": true }`
to activate it. The block is entirely optional and does not affect plugin operation
when absent or when `enabled: false`.

**Local mode** (no `baseURL`/`cdpURL`/`mcpURL`/`mcp.url` set):
- The plugin registers a local `obscura mcp` over stdio with the OpenCode host
  MCP integration. Host tool ids are `obscura_browser_*` (the host prefixes the
  server's `browser_*` tools with the `obscura` server id) and are deferred by
  `toolSearch` like other non-core tools; in Code Mode they appear in the
  `execute` tool catalog.
  `obscura_fetch`, `obscura_scrape`, `obscura_identity`, `obscura_cdp` and
  `obscura_cdp_command` are always-visible core tools.
- Local CDP server (`obscura serve`) is started/stopped/restarted/status-inspected
  by the `obscura_cdp` lifecycle tool.
- MCP configuration lives under `obscura.mcp`: `enabled` (default `true` in
  local mode; set `false` to disable local MCP), `command`, `args`, `env`,
  `token`, `slim`, `webSearch`. `webSearch: true` sets
  `OBSCURA_WEB_SEARCH=keenable`, but `slim: true` hides the optional
  `web_search` tool from `tools/list`, so the combination warns; a client that
  already knows the tool name can still call it directly.
- `obscura_identity` requires Obscura 0.2.9 or newer; an older CLI that rejects
  the subcommand gets an upgrade hint instead of a bare error.
- Global defaults live under `obscura.defaults`: `stealth` (default off unless
  set true), `proxy`, `userAgent`, `platform`, `obeyRobots`,
  `allowPrivateNetwork`, `storageDir`, `identity`, `v8Flags`, `verbose`,
  `fontDirs`; each can be overridden per tool call.

**Remote mode** (`baseURL`, `cdpURL`, `mcpURL` or `mcp.url` set, e.g.
`http://vps.example:9222`):
- The plugin does **not** start or stop a remote server; the container/VPS/remote
  Obscura instance must already be running (user-managed).
- `baseURL` auto-detects CDP vs MCP HTTP (`.../mcp`), overridable with
  `protocol` (`"auto" | "cdp" | "mcp"`; default `auto`: ws/wss and normal HTTP
  => CDP, URL ending `/mcp` => remote MCP HTTP).
- Remote MCP is off unless `baseURL` ends with `/mcp` or `mcpURL`/`mcp.url` is
  set (`mcp.enabled: false` disables it even then; `mcp.enabled: true` does not
  start local MCP for a remote instance).
- Remote CDP raw commands use `cdpURL` or a CDP `baseURL`. Remote `obscura_cdp`
  `start`/`stop`/`restart` return a user-managed explanation without spawning
  anything; `status` probes the configured remote CDP endpoint.
- `obscura_fetch`, `obscura_scrape` and `obscura_identity` always run the local
  `obscura` CLI; remote mode only redirects MCP registration and raw CDP.
- Tools exposed when enabled: `obscura_fetch`, `obscura_scrape`,
  `obscura_identity`, `obscura_cdp`, `obscura_cdp_command`, and remote MCP HTTP
  browser tools when remote MCP is active.

**Burst Mode interaction**: when both the `burst` block and `obscura` are enabled,
the optional `burst-fetcher` subagent is registered. It specializes in web
operations through Obscura tools (`obscura_fetch`, `obscura_scrape`, etc.),
has Obscura CLI/CDP/MCP (`obscura_*`) plus `read`/`webfetch`/`websearch`
permissions, no shell and no repository file edits. Its narrow assignment and
stop rule are described in Burst Mode subagents above. With embeddings
configured, a scope guard (`registerBurstFetcherScopeGuard` in `burst.ts`, using
`scoreFetcherContentRelevance` in `embed.ts`) scores fetcher tool outputs against
the assignment prompt by best-chunk embedding similarity with lexical rescue:
two consecutive irrelevant outputs refuse the next tool calls with a
stop-and-report directive, while relevant outputs or an assignment change reset
the count; embedding failure fails open. The guard adds no config option. It
shares the existing `multiLimit` concurrency budget with `burst-explore` and
`burst-worker`. When
Obscura is disabled, Burst behavior is unchanged (only `burst-explore` and
`burst-worker`).

Config shape:

```jsonc
"obscura": {
  "enabled": true, // required; off by default
  "baseURL": "http://vps.example:9222", // optional remote CDP/MCP endpoint
  "protocol": "auto", // "auto" | "cdp" | "mcp"; default auto
  "cdpURL": "http://vps.example:9222", // optional explicit remote CDP endpoint
  "mcpURL": "http://vps.example:3000/mcp", // optional explicit remote MCP HTTP endpoint
  "token": "{env:OBSCURA_CDP_TOKEN}", // optional CDP bearer token
  "command": "obscura", // local binary, default "obscura"
  "port": 9222, // local CDP port, default 9222
  "mcp": {
    "enabled": true, // default: true in local mode, off in remote mode; set false to disable
    "url": "http://vps.example:3000/mcp", // optional remote MCP HTTP endpoint alias
    "token": "{env:OBSCURA_MCP_TOKEN}", // optional MCP bearer token; falls back to top-level token
    "command": "obscura", // optional local MCP command
    "args": [], // extra local MCP args
    "env": {}, // extra local MCP env; values support {env:NAME}
    "headers": {}, // extra remote MCP headers; values support {env:NAME}
    "slim": false, // pass --slim to local `obscura mcp`
    "webSearch": false // set OBSCURA_WEB_SEARCH=keenable on local MCP
  },
  "defaults": {
    "stealth": false, // off unless set true (--stealth); override per call
    "proxy": "http://proxy.example:8080",
    "userAgent": "Mozilla/5.0",
    "platform": "linux", // windows | macos | linux | host
    "obeyRobots": false,
    "allowPrivateNetwork": false,
    "storageDir": "~/.obscura",
    "identity": "alice",
    "v8Flags": "--max-old-space-size=4096",
    "verbose": false,
    "fontDirs": ["/usr/share/fonts"]
  }
}
```

There is no separate web-search environment variable for the plugin; Obscura's
own `web_search` MCP tool is enabled only by `obscura.mcp.webSearch`.

Never use literal secrets in examples. Note `{env:NAME}` resolution.

## Requirement

The plugin uses two local or remote models:

- An OpenAI-compatible **embeddings endpoint** (`POST <baseURL>/embeddings`,
  `{ model, input }`) drives orchestration: history compaction, skill
  suggestions, long-term and short-term memory, semantic search and the
  answer cache.
- A **System One decision model** at `<baseURL>/systemone` is kept for the
  safety-critical checks and one advisory workflow classification: the shell
  guardrail, the confidence tool, and the conversation's task type. Local llama.cpp
  (0.6+)/Ollama (0.35+)/LM Studio (0.4.26+), or TypeSafe's Jev through
  the TypeSafe API, OpenRouter, the Vercel AI Gateway, OpenCode Zen or OpenCode
  Go all serve that shape. A `decision.fallbackModel` retries the classifier when the
  primary model rejects requests, and a failed primary is skipped for a
  60-second circuit.

Every classifier request is fitted to the decision model's context window
(`decision.contextWindow` option, `/models` discovery on local endpoints, capped at 2k
tokens, or a conservative fallback), so a small local model is never sent an
oversized prompt.

Both clients share one inference gate. When the embeddings endpoint is local it
allows one request at a time, and decision checks go before embedding batches; a
top-level `inferenceConcurrency` (1-8) overrides it. Local embeddings default to
4-text batches and 2,000-character inputs, request prefetch is skipped above 24
texts, and a first semantic search indexes at most 48 new chunks per call.

## Capabilities (brief the user with this)

- **Confidence tool** (decision model): the plugin enforces a required
  `systemone_check_confidence` sequence and injects the pending stage on
  **every model call** of the request, not only the first: `kind="plan"`
  before starting work, `kind="draft"` on the partial result before
  finalizing, and `kind="final"` on the exact deliverable. Each plan and draft
  stage runs at most one actual check; repeating an earlier stage returns its
  stored verdict, an out-of-order call is answered locally with the stage that
  must come first, and a successful stage advances the sequence, so the tool
  cannot become a polling loop. A final result may be revised and checked
  again, but identical text keeps its verdict. After two failed final checks
  the tool stops checking and asks the user, through the `question` tool,
  whether to keep going (two more attempts) or stop and summarize; a stop
  refuses further checks and the model reports what was accomplished and
  what remains. Plans and drafts are not final deliveries and never open the
  gate; their check behavior is unchanged. Every new user prompt starts its own
  plan → draft → final sequence: the request key, budget, completed stages,
  stored verdicts and final gate all reset, so no verdict or stage carries over
  from an earlier prompt. Only tool continuations within the same prompt share
  state, so a follow-up cannot skip plan or draft checks or re-review the
  previous turn's finished work; stage notes tell the agent to start a fresh
  plan for the current prompt and not redo earlier finished work unless asked.
  Typed `choice`
  questions grade
  coverage (complete/partial/missing) and quality (sound/weak/flawed for plans;
  strong/usable/weak for drafts and finals), while `noul` questions add
  concrete-detail, verification and circularity signals grounded in the
  user's request. The result separates completion from quality and returns
  CONTINUE, VERIFY, COMPLETE or RESTART; plans are held to the weaker axis so
  missing requirements are stopped, while drafts and finals use the mean so
  a strong result is not rejected for a legitimately partial summary. An
  unavailable classifier fails open and the model continues. Only the main
  conversation is held to the sequence; a subagent child receives no stage
  notes or tool and reports back to the main agent instead.
- **Workflow task type** (decision model): on a conversation's opening prompt
  the plugin asks the agent to summarize the request in one sentence and call
  `systemone_task_type`. One `choice` question classifies it as Information
  (gather and present only), General (tasks that do not fit the other workflows
  and should be done straightforwardly and objectively), Documentation (writing
  or editing docs for a subject or set of subjects in one or many files; complex
  docs-only work stays Documentation and is never promoted), Document Review
  (proofreading or auditing an existing document for factual accuracy,
  orthography, syntax, terminology, repetition and subtle writing mistakes
  without rewriting it), Code (planning, deeper verification and careful
  execution, with accuracy and cleanliness rules such as running available
  linters and avoiding long comments) or Code Review (reviewing a pull request,
  diff or contributed code for bugs, unintended interactions with the existing
  codebase, missing case handling and test gaps, using temporary tests or
  harnesses when practical). The matching instruction payload is returned immediately
  and injected on every later model call; the type stays fixed for the whole
  conversation. Only the main
  conversation is classified: subagent child sessions receive no nudge, no
  note and no tool. A classifier failure leaves the conversation without a note.
- **Embedding-driven history compaction**: every model call is checked, not
  only the first call of a user request, because the V2 host rebuilds the
  message list from the session store for each call. A new prompt compacts
  above 48 messages; a tool continuation waits for 80, so an ordinary
  productive turn can finish before its first compaction (a very long turn is
  still compacted per call once it crosses that trigger). The most recent 40
  messages stay verbatim (a local tiny model sizes the window to its real
  context instead), the active user request is pinned even when a long tool
  chain pushes it past that window, and the current turn's `edit`/`write` and
  `cardinal_*` calls and results stay verbatim outside both the keep window and
  the preservation cap until the next prompt. The older prose closest to the
  current request is preserved (bounded), and the rest is folded into a compact
  structured digest. Structural messages (tool calls/results, reasoning) past
  the keep window are discarded instead of scored, except for that current-turn
  pin. Folding is incremental so per-request cost stays roughly flat as the
  session grows.
- **Tiny local-model enhancer** (top-level `tinyEnhancer`, default `true`):
  active only when the main model is served from a loopback/LAN endpoint.
  It routes each prompt to code/terminal, document, web or tool work with the
  embeddings model (lexical fallback, then a guarded typed decision fallback),
  injects a compact task contract on the prompt's first call and a reminder on
  tool continuations (including plain-writing and quiet-UI rules), compacts
  history on every model call with a keep window
  scaled to the model's real context (the same current-turn edit/write/cardinal
  pin applies), and extractively compresses long web/search/shell outputs
  against the user's request. `read`/`edit` payloads are never compressed.
  Remote main models are never touched; failures leave the session unchanged.
- **On-demand tool search** (top-level `toolSearch`, default `true`): basic host
  tools and Cardinal's workflow, memory and search tools keep full definitions;
  every other tool shows only its name and a `[d]` description stub with a valid
  placeholder schema. `cardinal_tool_search` takes a natural-language query or
  an exact tool name, returns the matching full descriptions and JSON schemas,
  and keeps those tools visible for the rest of the session. The lookup is
  lexical and needs no embeddings model.
- **Embedding-driven skill suggestions**: on the opening prompt, the task is
  compared with each skill description and the closest matches are suggested.
  Follow-up prompts are not re-checked; a skill drops out once loaded.
- **Short-term task memory** (with embeddings, `embeddings.shortTerm`): a
  General, Documentation, Document Review, Media, Code or Code Review conversation keeps a `.ai/SHORTTERM.md` thought cache
  for the current task. Only substantive findings are extracted from the
  agent's reasoning blocks — repository facts, function structures and call
  chains, web-fetched information, root causes and constraints — and accumulate
  for the whole task up to a 512,000-character budget
  (oldest dropped first only when exceeded), with a 1,000-finding cap as a
  safety valve. An expanded lexical filter plus an embedding nearest-category
  relevance gate reject planning, tool-choice and process narration, task
  restatement and meta-commentary, progress reports, speculation and status
  chatter; near-duplicates are still filtered lexically and by embedding
  similarity, while genuinely distinct findings survive. When embeddings are
  unavailable the gate fails open to the lexical result, so an outage never
  loses an established fact. Answers
  to the agent's `question` tool are stored as user decisions, and the plan
  submitted to the confidence check is captured automatically; a newly
  captured plan can replace a completed plan on a new prompt. The per-call
  reminder note includes a compact current-plan status, while the agent
  revisits findings and user decisions through `cardinal_reminder`,
  replaces the captured plan with `cardinal_plan` once per plan change — not
  once per assignment — with matching goals keeping their status and note,
  and tracks goal status with `cardinal_progress`, marking a goal in-progress
  as soon as it starts and done immediately at finish. Done goals must not be
  redone or re-reviewed. The plan tools return only the updated
  plan checklist, never the findings; their text calls for immediate
  start/finish tracking, before the next step and never in a batch at the end,
  and warns when no goal is in progress or all goals are done. The cache persists for the whole session instead of being wiped on
  completion. It is local state and is never committed: the plugin adds
  `.ai/SHORTTERM.md` to the repository's `.gitignore` when it creates the cache,
  while durable project knowledge belongs in `.ai/LONGTERM.md`.
- **Long-term project memory** (with embeddings): in a repository with a
  `.ai/` directory, `.ai/LONGTERM.md` is created automatically and durable
  facts are stored there as embedded Markdown chunks. A background pass extracts
  durable facts through a lexical plus embedding durability gate; the
  compaction mirror keeps only durable digest lines, and `cardinal_remember`
  appends an explicit fact. `cardinal_forget` removes a fact that is no longer
  applicable, and `memoryPrune` removes facts explicitly superseded.
- **Cross-project user-preference memory** (with embeddings): a
  `USER_CARDINAL.md` at a user-chosen location (the system Documents directory by
  default) records standing preferences and is always active, with or without a
  `.ai/` directory. **Only repository-agnostic preferences are stored; repository-specific facts, paths, and status are rejected and healed, and belong in `.ai/LONGTERM.md` or repository docs.** `cardinal_remember_user` saves one explicitly and `cardinal_forget_user` removes outdated ones. Repository instructions and project documentation (`AGENTS.md`, anything under `.ai/`) always take precedence over these preferences.
- **Semantic search** (with embeddings): `semantic_search` returns the closest
  code/docs chunks with file paths and line ranges. It indexes text files
  incrementally and skips vendor/generated directories, lockfiles and
  credential files.
- **Semantic answer cache** (with embeddings, off by default): a near-duplicate
  opening question above the threshold returns a stored plain-text answer
  without a provider call. Enable it with `"cache": true` inside the
  `embeddings` option.
- **Shell guardrail** (decision model): a local command analyzer recognizes
  ordinary development traffic and allows it without a model call. A command
  with a concrete dangerous shape is confirmed with a `noul` policy question
  plus a one-question `choice` risk check; an unknown command is escalated only
  when it carries a concrete structural risk marker (mutating program,
  credential/device path, upload, history rewrite or executable preprocessor).
  Read-only exploration outside the workspace is allowed unless it names
  credentials or devices, and search patterns are never treated as paths or
  risk words. The confirmed danger score blocks above 0.70. This is the only
  hard block and fails open when the classifier cannot answer.
- **Embedding-driven loop detection**: identical calls with identical output
  are flagged deterministically; repeated calls whose output varies go through
  a cheap local token comparison first, and only ambiguous outputs are compared
  by embedding. Near-identical outputs trigger a change-approach warning.
- **Syntax checks**: after `edit`/`write` the file is checked with language
  parsers, with one retry and then an ask-the-user stop. No classifier call.
- **Project agent-docs nudge**: on a conversation's initial prompt the plugin
  checks the repository root for agent guidance (`AGENTS.md` or a `.ai/`
  directory) and, when one exists, injects a one-line note telling the model
  to read it before starting the task, once per conversation.

## OpenCode support

Cardinal is an OpenCode plugin; OpenCode is the only supported harness.
Every capability above works there: the guardrail is a hard block, post-edit
parser checks run inline, compaction is embedding-driven, and tool search can
defer most schemas from the request.

## Credentials

Never request, repeat or store a credential in the conversation. For OpenCode
Go, leave the key unset so the plugin uses the account signed in through the
OpenCode integration. For OpenRouter, either export `OPENROUTER_API_KEY` or set
`{env:NAME}` inside its `apiKey` (an explicit key wins over the stored
connection). For every other provider, tell the user to put `{env:NAME}` in
`apiKey` and export `NAME` in the environment that starts OpenCode; if they
prefer not to share the secret with the agent, let them edit the config
themselves.
