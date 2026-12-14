# LONGTERM

<!-- Project long-term memory read by Cardinal. Facts are appended automatically and can be edited by hand. -->

## 2026-12-01 20:59 — session ses_dcca
- The split I'm aiming for is: `provider.ts` (presets, config/auth), `decision.ts` (System One client plus classifier-driven primitives), `embed.ts` (embedding client and every semantic feature), and `index.ts` (setup/hooks/tools plus the agent-docs nudge).

## 2026-12-06 19:35 — session ses_db34
- Restarting either endpoint reproduced the same shifts regardless of which cache type it used.

## 2026-12-06 21:54 — session ses_db2b
- The shell guardrail blocked the direct database path.
- The DB confirms all prior sessions and their part structure.

## 2026-12-14 17:12 — session ses_d8aa
- Burst child resilience (2026-12-14): registerBurstChildGuards in plugins/opencode/burst.ts refuses a Burst child's next tool call after 3 consecutive execute.after errors (directive to report), and refuses every tool call after 3 ignored directives. Burst child prompts require one large read per file (no slice-walking or re-reads) and stopping on repeated empty searches; registerBurstEditRepair refuses a `write` that carries oldString/newString instead of content, telling the model to use `edit`…
