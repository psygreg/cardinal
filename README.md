# Cardinal
**Cardinal** is an ***OpenCode*** plugin for intelligent agentic workflow optimization and safeguarding - for **all** kinds of tasks. Currently employed on the development of all my other projects like [LinuxToys](https://linux.toys).

### Features
- **Embedding-driven history compaction**: when history grows long, the plugin evaluates compaction on **every model call**, not only on the first call of a request — the V2 host rebuilds each request's message list from the session store, so this is what keeps long tool continuations bounded. A new prompt compacts once history exceeds 48 messages, while a tool continuation waits for a higher 80-message trigger so an ordinary productive turn can finish before its first compaction; a very long turn is still compacted per call once it crosses that trigger. The most recent 40 messages stay verbatim (local tiny models use a keep window sized to their context), the active user request is always pinned even when a long tool chain pushes it past that window, and the current turn's `edit`/`write` and `cardinal_*` calls and results are also kept verbatim outside both the keep window and the preservation cap until the next prompt, so a long tool chain cannot fold away the file content, plan, progress or facts it just produced. The older prose closest to the current request is preserved (bounded), and the rest is folded into a compact structured digest. Folding is incremental: each compaction only summarizes the messages that aged out of the keep window since the last fold — batched so short turns stay cheap, folded once per session — and appends their facts to a persistent per-session long-term block, so per-request compaction cost stays roughly flat as the session grows. Tool outputs, tool-call plumbing and thinking/reasoning blocks past the keep window are not scored: they are discarded outright, except for that current-turn pin, since the assistant turns that interpreted them are the load-bearing content
- **Confidence tool**: the plugin enforces a three-stage `systemone_check_confidence` sequence and injects the pending stage's note on **every model call**, not only the first one, so a tool continuation cannot bury it: call with `kind="plan"` before starting work, `kind="draft"` on the partial result before finalizing, and `kind="final"` on the exact deliverable. Each plan and draft stage runs at most one actual check; repeating an earlier stage returns its stored verdict, and an out-of-order call is answered locally with the stage that must come first, so the tool cannot become a polling loop. A final result may be revised and checked again, because delivering it is the goal; identical text keeps its verdict. After 2 failed final checks the tool stops checking and, through the platform `question` tool (or a plain-text question when that tool is unavailable), asks whether to keep going with 2 more attempts or stop and summarize what was accomplished and what issues remain; a stop refuses further checks for that request until a new prompt resets it. Only the main conversation is held to the sequence: a subagent child receives neither the stage notes nor the tool, because it executes a delegated assignment and reports back to the main agent. Plans and drafts never open that gate. Every new user prompt starts a fresh check round: the request key, budget, completed stages, stored verdicts and final gate all reset, so each prompt runs a fresh plan → draft → final sequence for its own deliverable. Only tool continuations within the same prompt keep their state, so a follow-up cannot skip the plan or draft checks for its own request or re-review the previous turn's finished work as unfinished. It grades the current plan, draft or final result against the user's request with typed `choice` coverage and quality questions (a legacy `noul` circularity question is used only when the backend cannot answer `choice`), combining coverage (complete/partial/missing) and quality (sound/weak/flawed for plans; strong/usable/weak for drafts and results), then returns CONTINUE, VERIFY, COMPLETE or RESTART. Plans and drafts use a lower bar than final results, and the composite is the weaker axis for a plan but the mean for a draft or final, so a plan with missing requirements is stopped while a strong result is not rejected for a legitimately partial summary. Together with the shell guardrail, it is the only remaining classifier path for safety
- **Workflow task type**: on the first model call of a conversation's opening prompt the plugin asks the model to summarize the request in one sentence and call `systemone_task_type`. One typed `choice` question classifies it as Information (gather and present, no further action), General (a task that does not fit the other workflows and should be done straightforwardly and objectively: a small single-goal task that needs no plan), Documentation (a straightforward or complex task whose sole objective is writing or editing documentation for a subject or a set of subjects — READMEs, guides, tutorials, API references, architecture notes, release notes, wiki pages or similar, in one file or across several; investigation to verify facts is expected, but any code, config or product change is out of scope and makes it General or Code), Document Review (proofreading or auditing an existing document for factual accuracy, spelling, grammar, punctuation, syntax, terminology, repetition and subtle writing mistakes without rewriting it; the deliverable is a report of exact quotations and corrections, while authoring or rewriting content stays Documentation and a single typo fix stays General), Media (voicing, audio, video, compositing, motion graphics and post-production production work whose deliverable is a media asset, edit, project or render; software or code changes for media stay Code), Code (several dependent steps or deliverables, multiple files or areas, a new subsystem, or exploration plus implementation plus verification, including documentation combined with code, config or tooling changes) or Code Review (reviewing a pull request, diff, patch or contributed code for bugs, unintended interactions with the existing codebase, missing case handling and test gaps, confirming findings with temporary tests or harnesses when practical; review-only work stays Code Review, while a request to fix or implement becomes Code). The summary is asked to keep every distinct requirement, because a compressed goal hides the multiple steps. A General verdict within 0.15 of Code is promoted to Code: an unplanned code job strands the agent in a loop, while an over-planned small task still completes. A media-production summary is promoted to Media when it has media scope and a production action without explicit code-development scope; a Media verdict that requests code development becomes Code. Documentation-only work is never promoted, so complex documentation tasks keep the documentation instructions. The Code instructions add coding accuracy and cleanliness: follow the surrounding code's conventions, run available linters, formatters, type checks and tests, and keep comments short and purposeful. The matching instruction payload is then injected on every model call of that conversation. The classified type is persisted per session, so compaction and a restarted or resumed process restore the same type and instruction set instead of losing them with the in-memory cache. Later prompts stay on the first classification because a conversation keeps one task type. The task-type tool and its nudge stay available through tool or search round-trips of the opening request, and are hidden only once classification is attempted, the conversation is already classified, or the next user prompt starts. Only the main conversation is classified: a subagent child receives neither the nudge nor the tool, and a direct call is answered locally as not applicable. A classifier failure simply leaves the conversation without a note (`workflowTask` option)
- **Humanization (writing/voicing, UI design and media)** (default on, `humanizer`): task-aware humanization blends with the workflow task type and tiny enhancer. Documentation conversations receive the writing/voice contract (adapted from theclaymethod/unslop): direct concrete prose, minimal confirmed edits, fact/quote/code preservation and a selectable voice preset (`humanizerVoice`: `crisp`, `warm`, `expert` or `story`). Document Review receives an audit protocol that reports span/category/severity, separates objective defects from register-dependent judgment calls and protects quotations and technical wording. Media conversations receive the voicing/audio/video/compositing note and guide: write-for-the-ear scripts with pronunciation/pacing notes, source-first audio cleanup, platform loudness targets, motivated cuts/transitions, matched keying/tracking/lighting/grain, one motion/easing language and render verification before claiming success. Code, General and Code Review conversations whose prompt touches a frontend receive the unslop UI direction (Product, Character, World, Moments, Signature) and nine-pass order from heydamir/unslop (spacing, color, icons, copy, type, layout, details, visuals, motion). The read-only `cardinal_humanize` tool audits writing for AI-slop phrases, structure flags and missing preserved facts (pass `original` when checking a rewrite), audits UI source for hue gradients, glows, emoji, arbitrary spacing, heavy type, copy slop, looping/layout animation and RTL/CJK issues, audits a media script/overlay with `medium="media"`, or returns the writing, UI or media guide. It never edits files. Task-type humanization notes are injected next to the workflow instructions and restored after compaction; the tiny enhancer's documentation and code contracts carry the same plain-writing and quiet-UI rules. Set `"humanizer": false` to disable the notes and tool
- **Tiny local-model enhancer** (default on, `tinyEnhancer`): when the main model is served from a loopback/LAN endpoint, the plugin adds a compact task contract for code/terminal work, document writing, web research or tool use, leaves a short reminder on tool continuations, compacts history on **every model call** with a keep window sized to the model's real context, and extractively compresses long web/search/shell outputs with the embeddings model. Task routing uses embeddings first, then a lexical signal, with the typed decision model only as a guarded fallback. Remote models are never touched; `tinyEnhancer: false` disables the whole feature
- **Burst Mode** (off until the `burst` block is present): General, Documentation, Document Review, Code and Code Review conversations get native subagents, `burst-explore` (read-only exploration) and `burst-worker` (file edits), plus `burst-fetcher` (web operations) when the optional Obscura integration is enabled, registered through the host agent API. The main agent **plans first**: it splits the information it needs and the files a change touches into the smallest self-contained assignments, always preferring more subagents with narrower task scopes over fewer subagents carrying complex, multi-part tasks, then launches one assignment per call and lets the groups run concurrently instead of doing broad investigation and multi-file edits in its own context. `burst.multiLimit` caps every live Burst subagent — `burst-explore`, `burst-worker` and, when active, `burst-fetcher` together, not explorers only — so a launch that would exceed the cap is refused until one child reports, while a path owned by a live worker is still refused in every mode under the separate one-worker-per-file conflict rule; workers are not capped by that conflict rule. `burst-explore` owns every repo-wide `grep`/`glob`/`semantic_search`, multi-file read and "where is this handled" question; `burst-worker` owns file changes, including a single-file assignment, after the main agent defines the contract — the types, function signatures, naming conventions and exact per-file change — and lists each owned path under `Files:`. The main session keeps a `read` of a single file the next step already names, a targeted `grep` with a file path for a one-file check, direct `edit`/`write` calls for specific corrections only and verification commands; delegation stays the default and there is no per-prompt direct-write cap. No Burst subagent has `shell`: an explorer inspects only through `read`/`grep`/`glob`/`semantic_search`, a worker writes only through `edit`/`write`, and a fetcher uses Obscura's browser tools without editing repository files; its assignment is one narrow, self-contained web task with explicit scope and a stop condition, so it stops as soon as the question is answered or further content turns irrelevant instead of chasing unrelated pages, code or links; the plugin pre-checks each worker edit against the file, repairs alias keys, code fences, escaped newlines and whitespace drift, refuses an identical or already-applied edit and an ambiguous match, and points a miss at the closest exact text, so a cheap model cannot loop on the same failed call. A child that keeps failing is cut off as well: after three consecutive tool errors its next call is refused with a directive to report, and after three ignored directives every tool call is refused. With embeddings configured, a fetcher whose fetched output scores as irrelevant to its assignment twice in a row has its next tool calls refused with a stop-and-report directive; relevant output resets the streak, a changed assignment resets state, and embedding failures fail open, all under the existing `embeddings` block with no new option. A worker reports the assignment's `Check:` command for the main session to run. The native `subagent` tool returns immediately, so the main agent issues every independent assignment in the same turn and calls `burst_wait` to sleep and poll the children it launched: each poll returns every child as running, reported, failed or stopped without a report, with its last activity and exact transcript errors, so the main agent notices a stall or error without ending its turn, polling in prose or repeating a child's work. An `experimental.idle` hook also holds the turn open while children run, and after a 10-minute timeout, or when a child stops with an empty final report, sends a synthetic resume naming the child ids and the exact observed errors instead of letting the turn end silently. The per-request note opens with a prominent `**Concurrency: N.**` line giving the current `burst.multiLimit` budget — N concurrent Burst children share it, and a launch that would exceed it is refused until one reports — and tells the main agent to launch all N independent assignments in the same turn, since N concurrent children finish a fan-out several times faster than a serial walk. The note also tells the main agent to always prefer more subagents with narrower task scopes over fewer subagents carrying complex, multi-part tasks, splitting each multi-part job into the smallest self-contained assignment. With no cap configured the note says there is no fixed cap and to launch one subagent per independent assignment. The note is rebuilt on every model call and re-reads the configured limit, so a limit changed between turns is reflected without a plugin restart. `burst.multiLimit` caps every live Burst subagent — `burst-explore`, `burst-worker` and, when Obscura is enabled, `burst-fetcher` together — not explorers only; workers still obey the separate rule that one live worker owns a path at a time, and a path owned by a live worker is refused in every mode. The default `enforce` refuses a broad search, every `patch` (it can span files), and any path owned by a live worker, while direct edits are not capped and stay for specific corrections; `"writes"` keeps only those refusals and leaves broad searches and direct edits allowed; `"off"` leaves the rules advisory. A configured remote provider (`opencode-go` or `openrouter`) enables the feature automatically and the subagent model resolves to the cheapest paid tool-capable text model unless `burst.model` names one; `"enabled": true` without a provider reuses the main session's model. A `burst.baseURL` (for example `http://127.0.0.1:8080/v1`) points at a local OpenAI-compatible endpoint instead: it implies `burst.provider: "local"`, requires `burst.model` (there is no cheapest-model fallback), and Burst Mode stays disabled with a warning unless that local model reports a context window of at least 128000 tokens. Without any `burst` option nothing is registered and the main agent keeps working alone
- **On-demand tool search**: most tool definitions are deferred. A small always-visible core (basic read/search/edit/shell/task tools, the Code Mode meta-tools, and Cardinal's workflow, memory and search tools) keeps its full description and JSON schema; every other tool keeps only its name and a one-token `[d]` description stub, with a valid placeholder schema so providers never reject an empty definition. When the model needs a capability, it calls `cardinal_tool_search` with a natural-language query or an exact tool name, gets the matching full descriptions and parameter schemas in the tool result, and those tools stay fully visible for the rest of the session. The catalog and the revealed set are per session, the lookup is lexical (name, description and schema text), and nothing depends on the embeddings model; set top-level `"toolSearch": false` to keep every definition visible
- **Embedding-driven skill suggestions**: on a conversation's initial prompt, the task and each available skill's description are embedded and every candidate above the similarity threshold is suggested for the model to load through the `skill` tool. Follow-up prompts are not re-checked, and a skill drops out of the nudge once the model has loaded it. Suggestions always use the full policy; a suggestion is optional help and stays silent when the catalog or embeddings endpoint is unavailable
- **Project agent-docs nudge**: on a conversation's initial prompt the plugin checks the project root for `AGENTS.md` and a non-empty `.ai/` directory, and, when found, injects a one-line note telling the model to read them before starting. The note is only sent on the opening prompt; the check is a filesystem stat, not a model call (`agentDocs` option)
- **Short-term task memory / thought cache** (with embeddings): General, Documentation, Document Review, Media, Code and Code Review conversations keep a `.ai/SHORTTERM.md` for the current task. In the background the plugin extracts only substantive findings from the agent's reasoning blocks — repository facts, function structures and call chains, web-fetched information, root causes and constraints, several per pass — and appends them to the cache, which accumulates for the whole task instead of rotating a small window: the oldest entries are dropped only when the 512,000-character budget is exceeded, with a 1,000-finding cap as a second safety valve. Besides deduplicating restatements lexically and by embedding similarity, an expanded deterministic lexical filter and an embedding nearest-category relevance gate reject planning lines, tool-choice and process narration, task restatement and meta-commentary, progress reports, speculation and status chatter, so the cache keeps facts instead of a work log; findings that merely share a sentence shape stay distinct. When embeddings are unavailable the relevance gate fails open to the lexical result, so an outage never loses an established fact. Answers to the agent's `question` tool are stored as user decisions, and the plan submitted to the confidence check is captured automatically, so the cache is populated even when the model never calls `cardinal_plan`; a newly captured plan can replace a completed one on a new prompt. The per-call short-term reminder note includes a compact current-plan status, while the agent still reads findings and user decisions through `cardinal_reminder`, so the cache is revisited instead of re-reading the same files. The agent replaces the captured plan after user approval with `cardinal_plan` — called once per plan change, not once per assignment, and preserving the status and note of goals whose text matches — and tracks goal status with `cardinal_progress`, marking a goal in-progress as soon as it starts and done immediately when it finishes, before the next step and never in a batch at the end. Finished goals must not be redone or re-reviewed, and the plan output warns when no goal is in progress or when every goal is done; the plan tools return only the updated plan checklist, never the findings. The cache persists for the whole session instead of being wiped on completion, so later turns can still consult what the task established; a different session takes ownership by replacing it. Durable project knowledge still belongs in `.ai/LONGTERM.md` (`embeddings.shortTerm`). The cache is local state, not project knowledge: when it first writes the file the plugin adds `.ai/SHORTTERM.md` to the repository's `.gitignore` (creating the file if needed), so the cache is never committed while the rest of `.ai/` stays versioned.
- **Long-term project memory** (with embeddings): in a repository carrying a `.ai/` directory, `.ai/LONGTERM.md` is created automatically and durable facts — preferences, conventions, decisions, gotchas, environment details — are stored there as embedded chunks. Compaction mirrors only the durable lines from its digest, and a background capture pass extracts durable facts from older turns through a lexical plus embedding durability gate: session-bound narration, progress reports, command output, questions and task state are rejected, so the file does not fill with transient work notes. The `cardinal_remember` tool appends an explicit fact. Facts already covered by `AGENTS.md` / `ARCHITECTURE.md`, near-duplicates of stored facts and non-fact fragments are not written, and existing duplicates or session-bound prose are auto-healed at startup. On each new user request the prompt is embedded against the most recent 400 chunks and only the closest are injected, so the whole file never rides in context. A stored fact that an explicit remember contradicts is removed when `memoryPrune` is on (embeddings narrow the candidates, and update/negation language confirms the deletion), and `cardinal_forget` removes any fact that is no longer applicable — by its stored text, or by showing the closest matches when the wording differs. The feature is inert without a `.ai/` directory, and the file is plain Markdown that can be edited by hand (`memory` option; retrieval bounds `memoryTopK` / `memoryMinScore`; maintenance `memoryPrune`)
- **Cross-project user-preference memory** (with embeddings): a `USER_CARDINAL.md` file at a location you choose — `USER_CARDINAL.md` in your Documents directory by default — keeps standing preferences (communication style, workflow, tools and conventions, environment, personal context, boundaries) and is always active, with or without a `.ai/` directory and even outside a repository. Only repository-agnostic preferences are stored; repository-specific facts, paths, defaults, and status reports are rejected on automatic writes and explicit `cardinal_remember_user` calls and are healed from older files. Repository instructions and project documentation (`AGENTS.md`, anything under `.ai/`) always take precedence over user preferences when they conflict. Project-specific information belongs in `.ai/LONGTERM.md` or repository docs. The file is plain Markdown that can be edited, moved, backed up or copied to another machine — update `embeddings.userMemoryPath` if you move it (`embeddings.userMemory`, `embeddings.userMemoryPath`, `embeddings.userMemoryTopK` / `embeddings.userMemoryMinScore`)
- **Semantic code/docs search** (with embeddings): the `semantic_search` tool indexes the project's text files by meaning, with file paths and line ranges, so the model can find the place that handles a concept without a sequence of grep/list/read round-trips. Files are chunked with overlap, the index refreshes incrementally by mtime/size, and generated/vendor directories, lockfiles and credential files are skipped (`search` option). On a conversation's initial prompt the plugin advises the model to reach for it on concept-level lookups
- **Semantic answer cache** (with embeddings, off by default): the opening turn of a conversation is embedded and compared against previously answered opening questions. A lookup skips the embedding entirely when no stored entry belongs to the current scope. A near-duplicate above `cacheThreshold` (default 0.95) returns the stored plain-text answer without contacting the provider. The model, system prompt, tool set and sampling options must match, and answers containing tool calls are never cached (`cache` option)
- **Embedding-driven stuck-loop detection**: after each completed tool call the plugin fingerprints the call and its result. Identical arguments with identical output are flagged deterministically; a repeated call whose output varies is first checked with a cheap local token comparison, and only ambiguous outputs are compared by embedding. Near-identical outputs trigger the same "change approach" warning. Detection is conservative, delivered once per loop and repeated only if the loop persists
- **Syntax checks**: after `edit` / `write`, language parsers check the file (TypeScript/JavaScript, JSON, Bash, Python, Ruby, PHP, Perl, Lua, Go), with one retry and then an ask-the-user stop. No classifier call is involved
- **Shell guardrail**: blocks commands that may damage a repository, remove files without backup or leak secrets. A local command analyzer first recognizes ordinary development work — reads/searches/tests/builds, package installs, project-relative file operations, non-force git writes, public GET fetches, project-relative pipelines/redirections, read-only `systemctl`/`service`/`loginctl` diagnostics, wrappers such as `env`/`timeout`/`nice`, and safe `cd` chains — so those commands never spend a decision request. Read-only exploration (searching, listing, reading logs or sibling projects) is allowed outside the workspace too, unless it names a credential path or a device. Commands with a concrete dangerous shape (root/home deletion, disk writes, privilege escalation, credential reads, remote uploads, destructive git, critical-process kills) are confirmed by the `noul` block question and the typed `choice` risk question; an unknown command is escalated only when it carries a concrete structural risk marker. Search patterns and ordinary argument text are data, not file paths or risk markers, so grepping for a word such as `token` or `secret` is not treated as reading a credential. The guardrail blocks when the confirmed danger score clears 0.70. Exact command scores are cached (2,048 entries), so repeated test/build/status commands skip the classifier; a failed classifier trips a 60-second circuit and uses the configured fallback, if any. This is the only hard block in the plugin, and it fails open when no classifier can answer
- **Classifier context-window safety**: every System One request (state plus questions) is fitted to the decision model's context window. The window is read from `decision.contextWindow` when set, otherwise discovered once from `<baseURL>/models` on local/LAN endpoints, with a conservative fallback. Decision models generate no completion text, so only a small protocol margin is reserved and the state gets all the room the questions do not need; sets are split by the 4-question cap and by serialized request size, and an oversized state or question is truncated instead of overflowing the model

### Requirements
Most capabilities need an OpenAI-compatible text embeddings endpoint (`POST <embeddings.baseURL>/embeddings`, `{ model, input }`): llama.cpp, Ollama, LM Studio, OpenCode Go and OpenRouter all serve that shape. The embeddings model drives history compaction, skill suggestions, long-term memory, short-term task memory, semantic search and loop detection; tool search is lexical and works without embeddings.

The System One decision model at `<baseURL>/systemone` (OpenRouter serves the same typed questions at its `/api/alpha/decisions` route) is still required, but it is only asked narrow questions: the shell guardrail, the staged confidence tool, and one workflow classification per conversation. The guardrail first runs a local command analyzer: provably safe development traffic never reaches the model, a command with a concrete dangerous shape is confirmed by the `noul` block question plus the typed `choice` risk question, and an unknown command is escalated only when it carries a concrete structural risk marker (credential/device paths, uploads, privilege, system control, deletion, history rewrites). Read-only traversal and searches are allowed outside the workspace unless they name credentials or devices, and words inside search patterns or ordinary arguments are never treated as risk markers. The confidence check grounds typed coverage and quality questions in the user's current request, falling back to one legacy circularity question only when the backend cannot answer typed `choice`, and the report separates completion from quality so a long but weak result cannot look ready. The workflow check asks one `choice` question over a one-sentence summary of the opening request and returns the Information, General, Documentation, Document Review, Media, Code or Code Review instruction set for the rest of the conversation; a research-then-change, docs-plus-code or code-review-then-fix summary that lands on Information, Documentation or Code Review is promoted to Code, while pure explanations, docs-only edits and review-only requests keep their type. A media-production summary (voicing/audio/video/compositing motion graphics scope plus a production action) is promoted to Media unless it explicitly requests software/code development, and a Media verdict that does request code development becomes Code. The summary must keep every distinct requirement, and a General verdict within 0.15 of Code is promoted to Code so a large code request cannot be stranded without a plan. The chosen type and instructions are persisted per session and restored after compaction or a process restart. Every classifier request is fitted to the model's context window before it is sent (see `decision.contextWindow` below), so a small local model is never sent a prompt larger than it can hold.

OpenCode Go is opt-in for both models. Select `decision.provider: "opencode-go"` for the decision model and/or `embeddings.provider: "opencode-go"` for embeddings. Leave the model unset (or use `"auto"` / `"cheapest"`) and the plugin reads the live Go catalog and picks the cheapest advertised model of that kind; an explicit model ID always wins. Current Go IDs include `jev-1.14`, `gemini-decision-1` and `gpt-6-luna-decision` for decisions, and `qwen3-embedding-8b`, `text-embedding-3-small` and `gemini-embedding-2` for embeddings. Go needs no separate API key — the plugin reads the credential of the account signed in through the OpenCode integration, and usage is billed to that account's Go subscription. A configured `apiKey` still takes precedence. The preset is never selected automatically, so existing configurations are unaffected.

OpenRouter works the same way and is also opt-in. Select `decision.provider: "openrouter"` and/or `embeddings.provider: "openrouter"`, leave `model` unset (or use `"auto"` / `"cheapest"`), and the plugin queries OpenRouter's live decisions catalog (`GET /api/v1/models?output_modalities=decisions`) and embeddings catalog (`GET /api/v1/embeddings/models`) for the cheapest advertised model of that kind. Prices are normalized to USD per million input tokens. When several models tie at the lowest price, the plugin prefers a canonical ID over a `~latest` alias, then the better decision benchmark, then the larger context window. Free `:free` variants are skipped for automatic selection because OpenRouter limits them to 50–1000 requests per day, which cannot sustain an embedding-heavy plugin or a safety classifier; pin a free model explicitly in `model` to use it. The decision calls go to OpenRouter's Decisions API (`POST https://openrouter.ai/api/alpha/decisions`), which takes the same `{ model, state, questions }` envelope and returns the same typed `answers` map as OpenCode Go, and the embeddings calls go to its OpenAI-compatible `/api/v1/embeddings` endpoint. Authentication uses `decision.apiKey` / `embeddings.apiKey` when set, otherwise `OPENROUTER_API_KEY` from the environment, otherwise the OpenRouter credential already stored by OpenCode. The preset is never selected automatically.

To run decision and embeddings models locally, the plugin was tuned for [nomic-embed-text-v1.5](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF) for embeddings and [Julia-1](https://huggingface.co/ggml-org/Julia-1-GGUF) for decisions, so it's easily viable on modest hardware. We recommend you use these models, or similar ones.

## Usage

Install or update the plugin only through OpenCode's plugin manager:

```sh
opencode plugin add psygreg/cardinal
opencode plugin update psygreg/cardinal   # update an existing install
```

The CLI owns the package install and writes the entry to the global
`opencode.json(c)` (normally `~/.config/opencode/opencode.jsonc`). Add the
plugin options there, in the object form shown above. If the CLI wrote a bare
package string, replace it with `{ "package": "psygreg/cardinal",
"options": { ... } }` or add the options to that entry; preserve unrelated
entries and comments.

The optional agent skill (`npx skills add psygreg/cardinal` or
`bun x skills add psygreg/cardinal`) briefs an agent on the capabilities and
helps it configure the plugin. It does not run an installer, clone the
repository, or collect secrets in chat: for OpenCode Go it uses the signed-in
account, and for other providers it references keys as `{env:NAME}` or leaves
the config edit to the user.

After installing or updating, restart OpenCode (`opencode service restart`) to
load the plugin. For development, add a `"debugLog":` key to the plugin's
options pointing to a file to write the logs into. Configuration reference
examples live in `opencode.example.jsonc`.

### Decision model

The safety-critical decision model is configured in the `decision` block:

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "decision": {
      "provider": "llamacpp",
      "baseURL": "http://127.0.0.1:1123/v1",
      "model": "liquid-d1"
    }
  }
}
```

- `provider` selects the default endpoint (`llamacpp`, `ollama`, `lmstudio`,
  `typesafe`, `openrouter`, `vercel`, `opencode`, `opencode-go`, or `custom`).
  `custom` requires `baseURL`.
- `model` is the decision-model ID. On OpenCode Go or OpenRouter it may be
  omitted (or set to `"auto"` / `"cheapest"`) to use the cheapest advertised
  decision model from that provider's live catalog.
- `baseURL`, `fallbackModel`, `apiKey` and `contextWindow` live in the same
  block. `apiKey` supports `{env:NAME}`; OpenCode Go can omit it to use the
  signed-in account, and OpenRouter can omit it to use `OPENROUTER_API_KEY` or
  the OpenRouter credential stored by OpenCode.
- `contextWindow` is fitted before every request. When omitted, a local/LAN
  endpoint is probed once at `<baseURL>/models` and capped at 2,048 tokens; a
  remote endpoint defaults to 8,192.
- `workflowTask` (default `true`) classifies the conversation's opening request
  as Information, General, Documentation, Document Review, Media, Code or Code
  Review and injects the matching workflow instructions on every model call.
  General covers tasks that do not fit the other workflows and should be done
  straightforwardly and objectively, typically a small single-goal task;
  Documentation covers writing or editing docs for a subject or set of subjects
  in one file or several, with investigation to verify facts but no code, config
  or product change; Document Review covers proofreading or auditing an existing
  document for factual accuracy, spelling, grammar, punctuation, syntax,
  terminology, repetition and subtle writing mistakes without rewriting it;
  Media covers voicing, audio, video, compositing, motion graphics and
  post-production production work on media assets/edits/renders (software or
  code changes for media stay Code); Code covers planned code, config or
  tooling work; Code Review covers reviewing a pull request, diff, patch or
  contributed code for bugs, unintended interactions with the existing codebase,
  missing case handling and test gaps, confirming findings with temporary tests
  or harnesses when practical. Documentation-only and review-only work stays on
  its own type, a media-production summary is promoted to Media when it does not
  request code development, and a request to fix or implement changes is Code;
  an ambiguous General verdict is promoted to Code. Code instructions emphasize
  accuracy and cleanliness: follow existing conventions, run available linters,
  formatters, type checks and tests, and avoid long or redundant comments. The tool is offered only on
  the first model call of the opening request and is hidden after the first tool
  call or follow-up prompt. A conversation keeps its first classification;
  classifier failure leaves it uninjected. Only the main conversation is
  classified; subagent child sessions are excluded.

### Tool search

Non-core tool definitions are deferred by default (`"toolSearch": true`). Their
names stay in the request, their descriptions become `[d]`, and a valid
placeholder schema keeps strict providers happy. When the model needs one, it
calls `cardinal_tool_search` with what it wants to do:

```jsonc
{ "query": "create or move a git worktree", "limit": 3 }
```

The result carries the matching tools' full descriptions and JSON schemas, and
they stay fully visible for the rest of the session. Pass a bare tool name to
look it up directly. Set `"toolSearch": false` to keep every definition visible.

### Embeddings

The workflow features above are enabled by adding an `embeddings` object
pointing at any OpenAI-compatible embeddings endpoint (`POST <baseURL>/embeddings`
with `{ model, input }`; llama.cpp, Ollama and LM Studio all serve that shape):

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "decision": {
      "provider": "llamacpp",
      "baseURL": "http://127.0.0.1:1123/v1",
      "model": "liquid-d1"
    },
    "embeddings": {
      "baseURL": "http://127.0.0.1:1118/v1",
      "model": "/models/Qwen3-Embedding-0.6B-Q8_0.gguf",
      "userMemoryPath": "/home/you/Documents/USER_CARDINAL.md",
      "memory": true,
      "shortTerm": true,
      "search": true,
      "cache": false
    }
  }
}
```

For OpenCode Go, point both model blocks at the Go surfaces and let the plugin
choose the cheapest advertised models from the live catalog:

```jsonc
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
```

The same configuration with `"provider": "openrouter"` uses OpenRouter's
decisions and embeddings catalogs. Add `"model"` inside either block to pin a
specific model; otherwise the cheapest one is selected (decision models at
startup, embeddings on first use).

`embeddings.baseURL` defaults to `http://127.0.0.1:1118/v1`. With
`embeddings.provider: "opencode-go"` it defaults to
`https://opencode.ai/inference/go/openai/v1`, and with
`embeddings.provider: "openrouter"` to `https://openrouter.ai/api/v1`; both fall
back to their own credential when `embeddings.apiKey` is absent. For any other
endpoint, `model` may be omitted to auto-discover the first model served at
`<baseURL>/models` (llama.cpp reports the loaded GGUF path there); on OpenCode
Go or OpenRouter, omitting `model` (or using `"auto"` / `"cheapest"`) picks the
cheapest advertised embeddings model instead. An explicit model ID always wins.
`apiKey` is optional and supports `{env:NAME}`. The endpoint sees every text it
is asked to embed — prompts, skill descriptions, memory chunks and code chunks —
so keep it on the local machine when the source must not leave it.

The only top-level options are general features that do not depend on either
model endpoint: `debugLog`, `inferenceConcurrency`, `loopDetection`, `agentDocs`,
`tinyEnhancer`, `toolSearch`, `humanizer`, `humanizerVoice` and the optional
`obscura` block (disabled by
default). Everything that configures or depends on a model lives in the
`decision`, `embeddings` or `burst` block. Legacy top-level decision/embedding
options are still accepted with a deprecation warning, but new configurations
should use the blocks.

Feature switches and tuning (defaults in parentheses):

| Option | Default | Meaning |
| --- | --- | --- |
| `provider` | none (generic endpoint) | Set to `opencode-go` or `openrouter` to use that provider's embeddings surface, credential and automatic cheapest-model selection. Any other endpoint keeps `baseURL` / `apiKey` as written |
| `model` | auto | Explicit embeddings model ID. When omitted (or `"auto"` / `"cheapest"`), OpenCode Go and OpenRouter resolve the cheapest advertised embeddings model from their live catalog; other endpoints use the first model from `<baseURL>/models` |
| `skillMinScore` | `0.2` | Cosine floor for skill suggestions; one global floor for every embedder |
| `memory` | `true` | Read/write `.ai/LONGTERM.md`; inert when the repository has no `.ai/` directory. Automatic writes keep only durable facts (a lexical plus embedding gate rejects session-bound narration, progress, commands and task state), skip guidance copies and near-duplicates, and startup auto-heals existing duplicates and transient prose |
| `memoryTopK` / `memoryMinScore` | `4` / `0.3` | Memory chunks injected per request, and the cosine floor |
| `memoryPrune` | `true` | Remove a stored fact when an explicitly remembered fact supersedes it. Background capture and compaction never delete facts on their own; `cardinal_forget` is always available for an explicit removal |
| `shortTerm` | `true` | Per-task `.ai/SHORTTERM.md` thought cache for General, Documentation, Document Review, Media, Code and Code Review conversations. Reasoning is filtered to substantive findings (repository facts, function structures and call chains, web-fetched information, root causes, constraints) by an expanded lexical filter plus an embedding nearest-category relevance gate that rejects planning, tool-choice/process narration, task restatement/meta-commentary, progress reports, speculation and status chatter, falling back to the lexical result if embeddings fail; duplicates are still removed. Question-tool answers are stored as user decisions, the confidence plan is captured automatically (a new prompt's plan can replace a completed one), and the per-call reminder note carries a compact current-plan status. `cardinal_plan` preserves matching goals' status and note and runs once per plan change, not per assignment; `cardinal_progress` marks goals in-progress at start and done at finish, with warnings for no goal in progress/all done and no re-review of done goals. Findings accumulate up to a 512,000-character budget (oldest dropped first only when exceeded) with a 1,000-finding cap; the cache persists for the whole session and is never committed (`.gitignore`). Inert without a `.ai/` directory; requires embeddings |
| `userMemory` | `true` | Cross-project `USER_CARDINAL.md` preference memory. Active in every project and task, independent of `.ai/`; **repository-agnostic only** — repository-specific information belongs in `.ai/LONGTERM.md` or repository docs; repository agent documentation (`AGENTS.md`, `.ai/`) takes precedence on conflicts |
| `userMemoryPath` | Documents directory | Location of `USER_CARDINAL.md` (inside the embeddings block). A directory gets `/USER_CARDINAL.md` appended; a path ending in `.md` is used as the file. The plugin creates the file and its folder on first use |
| `userMemoryTopK` / `userMemoryMinScore` | `4` / `0.3` | User-preference chunks injected per request, and the cosine floor |
| `search` | `true` | Register the `semantic_search` tool |
| `cache` | `false` | Semantic answer cache. Opt-in because replaying an answer is a stronger intervention than retrieval |
| `cacheThreshold` / `cacheMaxEntries` | `0.95` / `200` | Similarity needed for a cache hit, and the in-memory entry bound |
| `timeoutMs` | `20000` | Per-request timeout for the embeddings endpoint |

The semantic path fails open: if the endpoint is down, history is preserved
within the cap, memory injects nothing,
`semantic_search` says so, and the answer cache simply misses. On a new user
request, the query and its stable documents are prefetched in one shared batch;
the individual features then join that in-flight work or the cache instead of
opening competing requests. In a repository with a `.ai/` directory, `.ai/LONGTERM.md` is created
automatically; the cross-project `USER_CARDINAL.md` is created at its configured
location even outside a repository. The semantic answer cache lives in plugin
memory and is cleared when OpenCode restarts.

### Burst Mode

Burst Mode lets general, documentation, document review, code and code review conversations hand independent
assignments to native subagents (`burst-explore` and `burst-worker`) that
run side by side with the main agent. When both the `burst` block and the
optional `obscura` integration are enabled, a third subagent `burst-fetcher` is
registered, specializing in web operations through Obscura tools on one narrow,
self-contained assignment with explicit scope and a stop condition; it shares the
`burst.multiLimit` concurrency budget with `burst-explore` and `burst-worker`,
so the total live Burst children — `burst-explore`, `burst-worker` and
`burst-fetcher` together — are capped by it. With no `burst` block no subagent
is registered at all; with `burst` enabled and `obscura` disabled, only the two
native subagents appear.

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "burst": {
      "provider": "openrouter",
      "multiLimit": 3
    }
  }
}
```

The block is optional and there is no on-by-default behavior: with no `burst`
options no subagent is registered at all. Setting `provider` (`opencode-go` or
`openrouter`) enables the feature automatically; `"enabled": true` without a
provider keeps Burst on and uses the main session's model for the subagents.
`"enabled": false` always turns it off, and a block with neither `provider` nor
`"enabled": true` registers nothing.

The `burst` block also accepts a local OpenAI-compatible endpoint. Setting
`burst.baseURL` (for example `http://127.0.0.1:8080/v1`) implies
`burst.provider: "local"`; `provider: "local"` may be set explicitly but then
requires `baseURL`. `baseURL` cannot be combined with `opencode-go` or
`openrouter`. A local setup requires `burst.model` — unlike the remote presets
there is no cheapest-model fallback. `burst.contextWindow` is optional and, when
omitted, the plugin probes `GET <baseURL>/models` once and reads the model's
reported context length (`context_length`, `max_model_len`, `max_context_length`,
`context_window`, `n_ctx`, `meta.n_ctx`, `meta.n_ctx_train` or
`details.context_length`); set it explicitly when the server does not report one.
`burst.apiKey` is optional and supports `{env:NAME}`; when omitted the endpoint
is called without an Authorization header.

The local model is honored only when its context window is at least 128000
tokens. If the endpoint reports a smaller window, or the window cannot be
determined, Burst Mode behaves as if it were disabled: no agents, note or
enforcement are registered and a warning explains the reason. An explicit
`burst.contextWindow` is authoritative. When accepted, the plugin registers a
synthetic host provider `cardinal-burst-local` backed by
`@opencode/ai/providers/openai-compatible` and pins every Burst agent to that
local model; the provider is added only after the context check passes.

Local example (a local OpenAI-compatible server on loopback):

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "burst": {
      "baseURL": "http://127.0.0.1:8080/v1",
      "model": "your-local-model"
    }
  }
}
```

The endpoint is only used when its model reports at least 128000 tokens; a
smaller or undiscoverable window disables Burst Mode with a warning. The
optional fields, when the server needs them, are `"apiKey":
"{env:BURST_LOCAL_API_KEY}"` for an authenticated server (never a literal
secret) and `"contextWindow": 131072` only when the server does not report a
context length at `<baseURL>/models`.

| Option | Default | Meaning |
| --- | --- | --- |
| `provider` | none | `opencode-go`, `openrouter` or `local`. Setting any of them enables Burst on its own; models are resolved under that provider id in the host catalog (or from the endpoint for `local`), with `opencode-go` also accepting the account's `opencode` provider. `baseURL` implies `local`, and cannot be combined with `opencode-go` or `openrouter` |
| `model` | cheapest paid (remote) / required (local) | Subagent model ID. For `opencode-go` and `openrouter`, when omitted the cheapest paid tool-capable chat model the provider advertises is chosen; free promotional models are skipped because they are rate-limited or withdrawn mid-session, so pin one if you want a specific model. For `local` it is required, because there is no cheapest-model fallback |
| `baseURL` | none | Local OpenAI-compatible endpoint root such as `http://127.0.0.1:8080/v1`. Setting it implies `provider: "local"`; `local` requires it, and it cannot be combined with `opencode-go` or `openrouter`. The plugin registers a synthetic `cardinal-burst-local` host provider backed by `@opencode/ai/providers/openai-compatible` and pins every Burst agent to the local model, but only after the context check passes |
| `apiKey` | none | Optional bearer token for the local endpoint; `{env:NAME}` is supported. When omitted the endpoint is called without an Authorization header |
| `contextWindow` | auto (probe) | Optional local context window in tokens. When omitted, the plugin probes `GET <baseURL>/models` once and reads the model's reported `context_length`, `max_model_len`, `max_context_length`, `context_window`, `n_ctx`, `meta.n_ctx`, `meta.n_ctx_train` or `details.context_length`. Set it explicitly when the server does not report one. An explicit value is authoritative; a window below 128000, or one that cannot be determined, disables Burst Mode (no agents, note or enforcement) with a warning |
| `multiLimit` | unlimited | Hard cap on every live Burst subagent — `burst-explore`, `burst-worker` and (when Obscura is enabled) `burst-fetcher` together — not an explorer-only cap; a launch that would exceed it is refused until one child reports. The one-worker-per-file rule is separate and still holds for workers |
| `enforce` | `"strict"` | How strongly the main session is kept on the Burst agents. `"strict"` (default) refuses a broad `grep`/`glob`/`semantic_search` (a `grep` with a file path is allowed) and any `patch`; direct edits and writes are not capped and are meant for specific corrections while delegation stays the default; `"writes"` keeps only the `patch` refusal and lets broad searches and direct edits through; `"off"` makes the rules advisory. In every mode, a file owned by a live `burst-worker` is refused so two writers never race |

The plugin registers `burst-explore` and `burst-worker` as ordinary subagents,
so they appear in the host's `subagent` tool next to `explore` and `general`. When
both the `burst` block and the optional `obscura` integration are enabled, a third
subagent `burst-fetcher` is also registered, appearing alongside the other two;
it specializes in web operations through Obscura tools. Its instructions call
for exactly one narrow, self-contained web assignment with an explicit scope and
stop condition: stop as soon as the assignment is answered or further content is
no longer relevant, treat unrelated pages, code and links as out of scope, and
report rather than keep analyzing reachable code. The main agent therefore gives
a fetcher a concrete question, target and stop condition and never asks one to
analyze an entire remote site or codebase.
If Obscura is disabled the fetcher is not offered at all, so a
`subagent` launch naming it is refused.

When embeddings are configured, a runtime scope guard
(`registerBurstFetcherScopeGuard` in `burst.ts`, backed by
`scoreFetcherContentRelevance` in `embed.ts`) compares fetcher tool output with
the assignment prompt by best-chunk embedding similarity plus a lexical rescue. After two consecutive irrelevant outputs it refuses the fetcher's
next tool calls with a stop-and-report directive; relevant output resets the
streak, a changed assignment resets the state for follow-ups, and embedding
failures fail open, so an outage never stops a fetcher. The guard reuses the
existing optional `embeddings` block and adds no configuration option.

Each `subagent` call opens a child session and returns immediately. The main
agent therefore plans and splits the work into the smallest self-contained
assignments first — always preferring more subagents with narrower task scopes
over fewer subagents carrying complex, multi-part tasks — issues every
independent assignment in the same turn and works on a non-overlapping task
while they run. Each launch takes a slot in the `burst.multiLimit` budget, so
the total live Burst children
— `burst-explore`, `burst-worker` and, when Obscura is enabled, `burst-fetcher`
together — are capped by it. It then calls
`burst_wait` instead of ending its turn: the tool sleeps and polls the tracked
children, returning each as running, reported, failed or stopped without a
report, with its last activity (a live child idle for 90 seconds is flagged as
possibly stalled) and the exact tool errors recorded in its transcript. Calling
it again with the running session ids keeps the main agent on the task until a
report arrives. An `experimental.idle` hook also holds the turn open while
children run, and after a 10-minute timeout, or when a child stops with an empty
final report, it sends a synthetic resume message naming the child ids and the
exact errors it observed in their transcripts so the main agent can inspect the
real failure instead of guessing. A `<background-result>` arrives when a child
reports, and the `sessionID` a launch returns can be passed back to continue
that same child instead of relaunching an identical assignment.

`registerBurstEnforcement` applies the plan-and-delegate contract. It still
decides which subagents the main session may open through `subagent` (only
`burst-explore`, `burst-worker`, the optional `burst-fetcher`, plus the safety agents `document-reviewer`
and `image-scrubber`, so untrusted documents and images still follow the
quarantine protocol; the legacy `task` tool is refused), and it accepts a
worker assignment with a single path under `Files:`. With the default `"strict"`
it also refuses a broad `grep`, `glob` or `semantic_search` in the main session
(a `grep` whose path is a single file is allowed) and every `patch` because a
patch can span files; direct `edit`/`write` calls are not capped per prompt.
`"writes"` keeps only the `patch` refusal, and `"off"` leaves the rules advisory.
Reading one file the next step already names, a targeted one-file `grep`, a
direct edit for a specific correction and `shell` verification stay in the main
session, while the bulk of the writing stays with the workers.
A file owned by a live worker is refused in every mode, so two writers never
race. Explorer assignments are read-only and must report each finding as
`path:line`, so the main agent can act on the map without re-running the
searches. Workers still obey the one-worker-per-file rule as a separate conflict
rule, not a cap on how many workers run. Workers receive the types, signatures
and naming conventions the main agent fixed beforehand, and carry the rest of the
contract in the prompt: the
precise change, the pattern under `Example:`, what must not be touched under
`Leave alone:`, and the verification under `Check:`. Each assignment lists its
files under `Files:`, and the plugin enforces that list: a worker cannot edit a
path outside it, and a path belongs to a single live worker at a time. Worker
edit calls are also pre-checked against the file on disk: alias keys, a code
fence, escaped newlines and whitespace drift are repaired, an identical or
already-applied edit and an ambiguous match are refused with the exact next
step, and a miss points at the closest exact text to copy. A child that keeps
failing is cut off as well: after three consecutive tool errors its next call
is refused with a directive to report, and after three ignored directives every
tool call is refused. Every child report must carry an `## Errors` section with
the exact failed command or path, the exit code when the tool reports one and
the full error text, and a child must never stop silently on a failure; if the
delegation rules block a launch or a worker tries a path it does not own, that
is reported in the child's output as a delegation refusal, not swallowed. The
main agent reviews every report and the resulting diff, and stays the owner of
the plan. A Burst subagent cannot launch another subagent, and an Information
conversation keeps the single-threaded flow even though the agents exist. The
hook follows the same eligibility as the note: only after a General, Documentation, Document Review, Code or Code Review conversation was advertised, never in a child session, and never
for a simple or Information prompt.

The per-request note opens with a prominent `**Concurrency: N.**` line: it states
the current `burst.multiLimit` cap, says `burst-explore`, `burst-worker` and (when
Obscura is enabled) `burst-fetcher` share it, and tells the main agent to launch all N
independent assignments in the same turn, because N concurrent children finish a
fan-out several times faster than a serial walk. With no
cap configured it says there is no fixed cap and to launch one subagent per independent
assignment. The note is rebuilt on every model call and re-reads the configured limit,
so a limit changed between turns is reflected without a plugin restart. It also
instructs the main agent to always prefer more subagents with narrower task
scopes over fewer subagents carrying complex, multi-part tasks, splitting each
multi-part job into the smallest self-contained assignment for the cheaper Burst
models. It also tells the main agent to give each fetcher an explicit scope and
stop condition and never to send one after an entire remote site or codebase.

### Obscura integration

Obscura is an optional browser engine (headless browser with CDP, MCP, CLI fetch,
scrape and identity tooling). Its top-level `obscura` option is **disabled by
default**: set `"obscura": { "enabled": true }` to activate it. When absent or
`enabled: false` no Obscura tools, MCP server or `burst-fetcher` agent are registered.

The plugin always exposes five Obscura tools when enabled:

- `obscura_fetch` — one-shot fetch/render via `obscura fetch` (dump, eval, wait
  conditions, selector, screenshot, output, batch file/stdin, concurrency and
  global overrides).
- `obscura_scrape` — batch scraping of URLs via `obscura scrape` (eval,
  concurrency, JSON/text format).
- `obscura_identity` — persistent identities via `obscura identity
  add|list|show|remove|profiles` (profile, timezone, geolocation, storage,
  fingerprint seed, force). Identity subcommands require Obscura 0.2.9 or
  newer; older CLIs report an unrecognized subcommand.
- `obscura_cdp` — local CDP lifecycle (`start`, `stop`, `status`, `restart`)
  plus `obscura serve` options; remote instances are never started or stopped.
- `obscura_cdp_command` — raw Chrome DevTools Protocol methods over a persistent
  WebSocket (`Target.*`, `Page.*`, `Runtime.*`, session IDs, event waits). CDP
  supports the Obscura implementation's full protocol surface including `LP`
  markdown conversion and `Fetch.takeResponseBodyAsStream`.

**Local mode (default when no `baseURL` is set).** The plugin registers the
local `obscura mcp` command as an OpenCode MCP server (`obscura_browser_*`,
including navigation, snapshots, links/markdown/extraction, forms, clicks,
tabs, storage/cookies, screenshots/PDF and diagnostics). Those MCP tools are
deferred by `toolSearch` like other non-core tools and are discoverable with
`cardinal_tool_search` (in Code Mode they appear in the `execute` tool
catalog). `obscura_cdp` starts `obscura serve` managed by the plugin and waits
for its `/json/version` endpoint; `stop` terminates the managed process and
`status` reports managed/running state and logs. Local MCP options
(`obscura.mcp`: `command`, `args`, `env`, `slim`, `webSearch`, `token`) and
global defaults (`obscura.defaults`: `stealth`, `proxy`, `userAgent`, `platform`,
`obeyRobots`, `allowPrivateNetwork`, `storageDir`, `identity`, `v8Flags`,
`verbose`, `fontDirs`) can be overridden per tool call. MCP is enabled by
default in local mode and `mcp.webSearch: true` sets
`OBSCURA_WEB_SEARCH=keenable`; `mcp.slim: true` hides that optional
`web_search` tool from the advertised MCP tool list.

**Remote mode (`baseURL` set, from a Docker container or VPS).** The remote
Obscura server must already be running; lifecycle is **left to the user**. A
normal HTTP(S) or WS(S) `baseURL` is treated as CDP; a URL ending in `/mcp` is
treated as remote MCP HTTP (override with `protocol: "auto" | "cdp" | "mcp"`).
Remote CDP can be set explicitly with `cdpURL`, and remote MCP with `mcpURL` or
`mcp.url`. `obscura_cdp` `start`/`stop`/`restart` explain that remote lifecycle
is user-managed and do not spawn anything; `status` probes the remote CDP
endpoint. A bearer `token` (supporting `{env:NAME}`) is sent to remote CDP HTTP
and WebSocket requests and as the remote MCP Authorization header; extra MCP
headers are available under `obscura.mcp.headers`. When only a remote CDP
endpoint is configured, MCP is off; set a `/mcp` URL or `mcpURL`/`mcp.url` to use
remote MCP tools. `obscura_fetch`, `obscura_scrape` and `obscura_identity` always
invoke the local `obscura` CLI; remote mode only redirects MCP registration and
raw CDP.

```jsonc
{
  "package": "psygreg/cardinal",
  "options": {
    "decision": { "provider": "opencode-go" },
    "embeddings": { "provider": "opencode-go" },
    "obscura": {
      "enabled": true,
      "baseURL": "http://vps.example:9222",
      "token": "{env:OBSCURA_CDP_TOKEN}",
      "defaults": { "stealth": true, "proxy": "http://proxy.example:8080" },
      "mcp": { "url": "http://vps.example:3000/mcp", "token": "{env:OBSCURA_MCP_TOKEN}" }
    }
  }
}
```

With both `burst` and `obscura` enabled, the main agent's Burst note directs web
research, fetching/scraping, live browser automation, screenshots/PDF,
network/console diagnostics and raw CDP work to the optional `burst-fetcher`
subagent. It has only Obscura/web/read permissions, no shell, and cannot edit
repository files; it shares the `burst.multiLimit` budget with `burst-explore`
and `burst-worker`. Give it one narrowly scoped assignment with a stop condition
rather than a whole site or codebase: it stops once the question is answered or
further content is irrelevant and reports unrelated pages, code or links instead
of following them. With embeddings configured, a fail-open relevance guard on
fetched output reinforces that contract without any new option.

### Running both models on one machine

The decision and embeddings endpoints can fit in just a laptop's memory - that's all you need to run the local decision and embeddings models **Cardinal** was tuned against. The plugin keeps a single cross-model inference budget instead of letting every feature open its own requests:

- **One shared gate.** Both clients go through `sharedInferenceGate`. The automatic concurrency is 1 when the embeddings endpoint is local (or only the decision model is configured), 2 when only the decision endpoint is local, and 3 when both are remote. Set the top-level `inferenceConcurrency` option (1–8) to override it. Decision checks take the next free slot before queued embedding batches, so a shell guardrail check is not stuck behind semantic indexing.
- **Small local batches.** Local embeddings default to 4 texts per request and 2,000 characters per text (`embeddings.batchSize` / `embeddings.maxInputChars` override). Remote endpoints keep 16 / 8,000. If a local server still rejects an oversized input (llama.cpp's default physical batch is 512 tokens), the client retries that text with a smaller slice and keeps the rest of the batch, so one long file cannot disable every semantic feature.
- **Batch-mode consistency.** A one-text request and a multi-text batch take slightly different numeric paths in llama.cpp (the same text moved by up to ~0.004, cosine ~0.9993). The client appends a one-token sentinel to one-text requests so a query and an identical document take the same path (residual batch-shape differences are below ~1e-4); the sentinel is never cached or returned. This matters for semantic search, where the query is embedded alone and the indexed chunks in batches.
- **K/V cache quantization is inert for the bundled embedder.** nomic-bert is non-causal, so `-ctk`/`-ctv` do not enter the embedding computation. On Q8_0 and Q5_1/Q4_1 servers, 75 realistic texts produced identical vectors, and tool, skill and history decisions were identical. Choose the cache type for memory use, not expected embedding accuracy.
- **Bounded prefetch and indexing.** A request prefetch is skipped above 24 texts, so one prompt never queues the whole tool/memory catalog. A first `semantic_search` indexes at most 48 new chunks per call and continues on the next search; it does not queue the whole repository at once.
- **Smaller local decision window.** An automatically discovered local decision window is capped at 2,048 tokens; `decision.contextWindow` raises it explicitly. This keeps the encoder sequence short for commands and plans.
- **Server flags still matter.** The plugin can only limit requests it sends. Start each local server with one slot and a modest context, for example `llama-server ... --parallel 1 -c 2048` (or `-np 1`), and keep `--sleep-idle-seconds` so an idle model releases memory. Two servers each started with four slots and a large context can exhaust a laptop even when the plugin sends one request at a time. If an OpenVINO GPU build reports `Compute error` on a MoE embedding model, use the standard CPU `llama.cpp` image (or a model that builds on your GPU) for the embedding server.
- **OpenVINO compiled-model cache.** The OpenVINO backend compiles a graph per input shape and stores it under `GGML_OPENVINO_COMPILED_MODEL_CACHE_DIR`. A decision model that receives many different prompt lengths can grow that cache to many gigabytes and keep a large compiled model resident even though the GGUF itself is small. For the small decision model, the standard CPU `llama.cpp` image avoids that cache; if you keep OpenVINO, clear the decision model's cache directory after changing prompt sizes.

### Tiny local main models

The top-level `tinyEnhancer` option (default `true`) activates an enhancement layer only when the **main session model** is served from `localhost`, a loopback address or a private LAN host. The gate reads the provider's configured base URL, falls back to the URL observed on the first primary request, and treats an unknown endpoint as remote — a cloud model can never receive it by accident. Set `"tinyEnhancer": false` to disable the layer entirely. These enhancements were done based on extensive testing and observation of small model failure patterns.

For an active local session the enhancer:

- **Routes the request** to one of four task shapes — code/terminal, documents, web research or tool use — using the embeddings model's nearest exemplars. A lexical router handles a low-confidence or unavailable embeddings answer, and the typed System One `choice` question is consulted only when both leave the task unclear. The decision model is deliberately not the primary router: a tiny decision model calibrated for narrow safety policies is not a reliable general intent classifier.
- **Injects a compact contract** for that task on the first model call of each user prompt, and a one-line reminder on tool continuations. The contract states only the rules tiny models lose first: exact paths/tool arguments, no invented facts, read-before-edit and verify-after-edit, format/length for documents, plain direct prose without stock AI filler, a quiet neutral UI with a 4px grid and line icons, citations for web results, and one tool call at a time. It ends with a task-specific final output rule (one solution, no meta-commentary, input URLs only, JSON-only tool arguments) because the last instruction carries the most weight with a tiny model and counters format drift from a quantized cache.
- **Compacts history on every model call** once the transcript exceeds a window-sized trigger (10–16 messages, instead of 48 on a new prompt / 80 mid-turn for the standard policy). The keep window, preservation cap, fold batch and digest block are all smaller and scale with the model's useful context, capped at 16k even when the server advertises 64k or more. Long prompts are disproportionately slow with a quantized K/V cache and a tiny model loses facts before the advertised limit, so the cap keeps the working transcript in the reliable range. The current turn's edit/write and `cardinal_*` call/result messages get the same verbatim pin as the standard path. The per-session fold state makes repeated rounds stable, and tool-call/result pairing is still repaired after each pass.
- **Compresses long tool outputs** before they enter the transcript. Web/fetch/search results and long shell/test logs are split into passages, scored against the user's request by the embeddings model, and reduced to the most relevant passages plus head/tail anchors, error lines and URLs. `read`, `edit` and file-dumping shell commands are never compressed, so exact source text remains available for editing. If embeddings are down, a lexical scorer provides the same extractive pass; every failure leaves the original output untouched.

All three paths fail open. The enhancer never blocks a tool, changes a remote model's request, or breaks a session when the embeddings or decision endpoint is unavailable.
