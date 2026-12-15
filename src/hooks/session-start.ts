// SessionStart: BouzéCode's "seed placeholder" — the turn-1 injection that took
// methodology omission from 81.8% to 0%. House rules + folder digest + notes summary.
import { readHookInput, emit, emitNothing, loadConfig, logEvent, loadState, saveState } from "../lib/core.js";
import { getFolderDescription } from "../lib/folderdesc.js";
import { notesSummary } from "../lib/notes.js";
import { walkInEntries, WALK_IN } from "../lib/porter.js";

const HOUSE_RULES = `[yeschef] Kitchen open. House rules (token thrift + clean context):
1. BATCH: fire all independent Glob/Grep/Read calls as parallel tool_use blocks in ONE message. Target: Discover → Read → Act in 3 turns. The mcp__plugin_yeschef_yeschef__batch_digest tool runs many discovery ops in a single call.
2. DELEGATE: bulk exploration goes to the 'scout' subagent (cheap model, returns a ≤40-line digest with file:line pointers). Parallel implementation goes to 'line-cook'. Verification goes to 'expeditor'.
3. NEVER RE-DUMP: reference earlier reads as file:line. Re-reading an unchanged file is blocked after repeated waste.
4. NOTES: keep goal/plan/discoveries in mcp__plugin_yeschef_yeschef__notes (the mise en place). Check off plan items as you finish them — the stop guard reads this.
5. TESTS: run them via mcp__plugin_yeschef_yeschef__run_tests (compacted output) instead of raw test commands when possible.
6. OUTPUT: when you have enough information to act, act. Final replies stay concise.`;

const input = readHookInput();
const cwd = input.cwd ?? process.cwd();
const sessionId = input.session_id ?? "unknown";
const cfg = loadConfig(cwd);

try {
  const parts = [HOUSE_RULES];
  try {
    parts.push("", getFolderDescription(cwd, 2));
  } catch { /* index unavailable — rules still land */ }
  const summary = notesSummary(cwd); // the shared kitchen notes — the only file the notes tool writes
  if (summary) parts.push("", `Mise en place (resumed notes):\n${summary}`);
  const kept = walkInEntries(cwd).length;
  if (kept) parts.push("", `Walk-in: ${kept} file(s) kept from earlier work, each listed with what it is for in ${WALK_IN}/INDEX.md. Check it before writing a scratch script or re-deriving a finding.`);
  if (summary && input.source === "compact") {
    // This start IS the post-compaction re-seed; the PostCompact relay would repeat it.
    const state = loadState(cwd, sessionId);
    state.compactRecoveryPending = false;
    state.reseededAt = Date.now();
    saveState(cwd, sessionId, state);
  }
  if (cfg.telemetry.enabled) logEvent(cwd, sessionId, "session-start", { source: input.source ?? "startup" });
  emit({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: parts.join("\n") },
  });
} catch {
  emitNothing();
}
