---
name: brigade
description: The YesChef delegation playbook - which work goes to the scout, line-cook, expeditor, researcher, porter and sous-chef subagents, how to write their tickets, and how to run parallel service. Reference text; load it with /yeschef:brigade.
disable-model-invocation: true
---

# Run the brigade — delegation that saves tokens instead of spending them

Subagents isolate context: their reads and logs stay in THEIR window; only the
final digest lands in yours. But a badly-briefed subagent re-explores from
scratch and burns more than it saves. The difference is the ticket.

## Who does what

| Brigade member | Send them | They return |
|---|---|---|
| `scout` (cheap model) | exploration you cannot bound up front - you don't know which files hold the answer, or reading them would put more in your context than the answer needs: "where is X", "map Y", "trace Z" | ≤40-line digest, file:line pointers |
| `line-cook` | one well-specified change with pointers attached | compact DONE/BLOCKED + changes + test result |
| `expeditor` | "verify the change set against the goal" — always, before declaring done | PASS/FAIL verdict with evidence |
| `researcher` | one ANGLE of an external question (docs, APIs, prior art, comparisons) | compact digest: claims + source URLs + confidence tags |
| `porter` (cheap model) | "clear the pass" after cooks have finished: it files or bins the scratch scripts, logs and stray notes they left, and never deletes | one-line tally, then what was stored, binned, left, and what the user must decide |
| `sous-chef` | a run that went wrong or cost too much (name the session or agent), or "make this part of YesChef more efficient" | findings tied to the transcript, plus the smallest change to a brief, prompt or guard and how to test it |

## Writing a ticket (the briefing IS the savings)

A ticket must contain, in this order:
1. **Goal** — one sentence, copy from notes.
2. **Pointers** — the exact `file:line` ranges already discovered. Never make a
   cook re-discover what a scout already found.
3. **Scope fence** — what NOT to touch.
4. **Verification** — the exact test command that must pass.

Bad: "fix the auth bug". Good: "In src/auth/session.ts:84-120 the refresh path
drops the tenant claim (see scout digest). Restore it like login does at
src/auth/login.ts:40-55. Don't touch token TTLs. Verify: npx vitest run src/auth".

## Service patterns

- **Solo** (default for small tasks): chef cooks alone with mise-en-place discipline.
- **Scout-first**: scout digests → chef cooks → expeditor verifies. The standard.
- **Parallel line**: independent tickets → multiple line-cooks as background
  subagents simultaneously → expeditor verifies the merged result. Only when
  tickets touch DISJOINT files.
- **Full service** (big jobs): run `/yeschef:cook` — a scripted workflow drives
  Discover→Plan→Cook→Verify with the brigade, and only the final report enters
  your context.
- **Research service**: `/yeschef:research` — angles fan out to researchers in
  parallel, claims get cross-checked, one cited report comes back.
- **Iteration service**: `/yeschef:iterate` — autonomously work the plan item by
  item, verified each cycle, until the checklist is empty or genuinely blocked.

## Rules

1. Don't delegate what one batch of reads answers (delegation has overhead too).
2. Never spawn two cooks on overlapping files.
3. Everything the brigade learns flows through `mcp__plugin_yeschef_yeschef__notes` — it is the
   shared pass between stations. Subagents append to it and you read it after;
   only the expeditor reads it on start, so a ticket must carry everything its
   cook needs.
4. When a digest comes back bloated (raw dumps), record its useful findings as
   notes lines and reference those — don't re-quote the bloat into context.
