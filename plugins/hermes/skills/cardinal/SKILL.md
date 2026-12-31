---
name: cardinal
description: Operate the Cardinal Hermes plugin: task routing, staged confidence, memory, short-term plans, shell safety, edit approval and Burst delegation.
---

# Cardinal plugin (Hermes)

Cardinal adds a tiny System One decision model and an embedding client to the
Hermes loop. Configure it with `hermes plugins config cardinal` (or Desktop
Settings → Plugins → Cardinal) using the flat `decision_*`, `embeddings_*` and
`burst_*` schema fields; secret fields stay in `~/.hermes/.env`. Use the tools
below only when their backend is configured: with no `decision_*` settings the
classifier tools are absent; with no `embeddings_*` settings the semantic
features are absent. Failures are advisory except for a confident shell-danger
verdict and Burst ownership/concurrency guards.

## Workflow and confidence (decision configured)

- Call `systemone_task_type` **once per conversation**, early, with a one-sentence
  summary that keeps every distinct requirement. It selects Information,
  General, Documentation, Document Review, Media, Code or Code Review workflow
  instructions for the rest of the conversation. Do not reclassify in this
  conversation.
- Run `systemone_check_confidence` in order with `kind="plan"` before starting,
  `kind="draft"` on partial work and `kind="final"` on the deliverable. Follow
  the returned verdict: `CONTINUE` proceed, `VERIFY` close the named gaps,
  `RESTART` restart from the requirements, `COMPLETE` deliver. A new user
  prompt starts a fresh plan → draft → final cycle; do not re-review goals
  already marked done.
- After the plan is approved or amended, call `cardinal_plan` once with that
  final plan (once per plan change, not once per Burst assignment). The captured
  draft preserves matching goals' status and notes.

## Humanization (default on)

`humanizer` (default true) adds a task-aware humanization note next to the
workflow instructions and registers the read-only `cardinal_humanize` tool.
Documentation gets the writing/voice contract and `humanizer_voice` preset
(`crisp` default, `warm`, `expert`, `story`); Document Review gets the audit
protocol; Media gets the voicing/audio/video/compositing post-production
contract (write-for-the-ear scripts, pronunciation/pacing, source-first audio
cleanup, loudness targets, motivated cuts/transitions, matched keying/tracking/
lighting/grain, one motion/easing language, render verification); Code, Code
Review and General prompts that mention a UI get the UI direction and nine-pass
order. The tool never edits files:

- `mode="audit"`, `medium="writing"` scans prose for AI-slop phrases and
  structure flags; pass `original=<source>` to report missing preserved facts
  (numbers, dates, names, URLs, quotes). Quotes, code fences and blockquotes
  are protected unless `include_quoted` is true.
- `mode="audit"`, `medium="ui"` scans UI source for gradients, glows, emoji,
  arbitrary spacing, heavy type, copy slop, looping/layout animation and
  RTL/CJK issues. Pass `text` or a workspace-relative `path`.
- `mode="audit"`, `medium="media"` audits a media script or overlay UI and adds
  the post-production reminder; pass `mode="guide"`, `medium="media"` for the
  full voicing/audio/video/compositing guide.
- `mode="guide"` returns the full writing+voice, UI or media guide (direction,
  passes, tokens/QC targets). Set `humanizer: false` to disable the notes and
  tool.

## Safety and retrieval

- Shell calls pass an automatic guardrail: ordinary development commands go
  through, a confidently dangerous command is blocked, and borderline commands
  need explicit human approval before execution. If a call is refused, explain
  the reason and offer a safer equivalent; never bypass the guardrail.
- In ACP editor sessions, `write_file` and `patch` calls pass an automatic edit
  guardrail: the decision model auto-approves edits it confidently classifies
  as safe, while sensitive paths and risky, dangerous or uncertain edits still
  require user approval. Set `edit_guardrail: false` to disable it. A
  classifier outage leaves the editor's normal approval policy in place.
- Use `semantic_search` (embeddings configured) to find code or docs by meaning
  when an exact identifier search won't answer the question. Keep queries
  narrow; narrow the path and retry if the index reports truncation.
- `cardinal_remember` / `cardinal_forget` manage durable project facts in
  `.ai/LONGTERM.md`. Store conventions, decisions, constraints and environment
  facts, never task progress or copy of repo docs. `cardinal_forget` can list
  candidates instead of deleting when wording differs.
- `cardinal_remember_user` / `cardinal_forget_user` manage repository-agnostic
  standing preferences across projects. Keep repository facts and paths out of
  user memory: they belong in `.ai/LONGTERM.md` or repository docs. Repository
  instructions and project documentation (`AGENTS.md`, anything under `.ai/`)
  always override remembered preferences.

## Short-term task memory (embeddings configured)

In General, Documentation, Document Review, Media, Code and Code Review work, `.ai/SHORTTERM.md` holds the current
task's plan, findings and user decisions.

- Use `cardinal_plan` for the approved goal list, `cardinal_progress` for status
  and `cardinal_reminder` to reload findings and decisions after a long tool run.
- Mark a goal `in-progress` the moment you start it and `done` the moment it
  finishes, before moving to the next step. Never batch updates at the end or
  leave a finished goal pending or in-progress, and never keep stale goals.
- Each new user prompt gets a fresh plan; update the plan for that prompt and
  do not redo goals already done. Durable knowledge goes to `.ai/LONGTERM.md`,
  not here.

## Burst Mode (optional `burst` block)

For Code, Code Review, Document Review and General conversations, delegate by default using Hermes'
`delegate_task`:

- Open `burst-explore` for read-only investigation: broad searches, multi-file
  reads and "where is this handled" questions. It never edits files.
- Open `burst-worker` for file changes. Fix the contract first: types, function
  signatures and naming conventions, then give each assignment an explicit
  `Files:` list plus `Example:`, `Leave alone:` and `Check:` sections. A worker
  has **no shell**, edits only the files it owns and reports the `Check:`
  command for the main session to run.
- Use `burst-fetcher` when advertised for narrowly scoped web operations; it
  uses web tools, reads no repository files and has no shell.
- Split work into the smallest independent assignments. Launch them **in the
  same turn**, up to the concurrency the runtime advertises; prefer more
  subagents with narrower scopes over fewer broad ones. Do not duplicate a
  live worker's file.
- Call `burst_wait` immediately after launching and while children run, passing
  the returned session IDs **verbatim**. Wait for reports instead of ending the
  turn, polling in prose or redoing a child's work.

Capabilities, defaults and config details: [configuration.md](references/configuration.md).
Module responsibilities: [architecture.md](references/architecture.md).
SDK surface and legacy differences: [hermes-compat.md](references/hermes-compat.md).

Without the SDK, the legacy `register(ctx)` adapter keeps task type,
confidence, the shell guardrail and Burst tracking but loses SDK-only
middleware: tiny-model compaction and tool deferral are unavailable, and some
notes arrive through `pre_llm_call` only. Degrade quietly; never pretend a
missing feature ran.
