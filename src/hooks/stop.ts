// Stop: the don't-stop-early guard. Blocks a premature stop when the mise notes
// still list open plan items or this session's last test run was failing. It blocks
// once per stop: Claude Code marks the stop that follows with stop_hook_active, and
// that one passes. It does not block while paralysis is tripped (then stopping IS
// the right move) or while subagents are still running (the chef is waiting).
import { readHookInput, emit, emitNothing, loadConfig, loadState, saveState, logEvent, getTestStatus, subagentsRunning } from "../lib/core.js";
import { readNotes, openPlanItems } from "../lib/notes.js";

// Only a recent red run should block a stop — a stale flag from a long-dead
// session must not hold every later session hostage.
const TEST_STATUS_MAX_AGE_MS = 6 * 3600_000;
// Only if stop_hook_active never arrives: without it every stop would be blocked,
// and the session would be forced on with nobody watching.
const BACKSTOP_BLOCKS = 2;

const input = readHookInput();
const cwd = input.cwd ?? process.cwd();
const sessionId = input.session_id ?? "unknown";
const cfg = loadConfig(cwd);

try {
  const state = loadState(cwd, sessionId);

  const allowStop = (reason?: string): never => {
    state.stopBlocks = 0;
    saveState(cwd, sessionId, state);
    if (reason && cfg.telemetry.enabled) logEvent(cwd, sessionId, "stop-allowed", { reason });
    emitNothing();
  };

  if (cfg.enforcement.stopGuard === "off") allowStop("dial-off");
  if (input.stop_hook_active === true) allowStop("already-blocked-this-cycle");
  if (state.paralysisTripped) allowStop("paralysis"); // graceful stop + report beats burning tokens
  if (state.stopBlocks >= BACKSTOP_BLOCKS) allowStop("max-blocks-reached");
  // A chef who stops while cooks are still at work is waiting, not quitting: each
  // cook's finish re-invokes the chef, and the stop after the last one is judged.
  if (subagentsRunning(cwd, sessionId) > 0) allowStop("brigade-working");

  const open = openPlanItems(readNotes(cwd));
  const reasons: string[] = [];
  if (open.length > 0) {
    reasons.push(`Open plan items in your mise notes:\n${open.slice(0, 5).map((i) => `- [ ] ${i}`).join("\n")}${open.length > 5 ? `\n  …and ${open.length - 5} more` : ""}`);
  }
  // Project-level marker written by BOTH test paths (raw Bash via post-tool AND
  // mcp run_tests) — per-session state alone was blind to the recommended path.
  const tests = getTestStatus(cwd, TEST_STATUS_MAX_AGE_MS);
  if (tests?.failing && (!tests.session || tests.session === sessionId)) {
    reasons.push("The last test run was FAILING.");
  }

  if (reasons.length > 0) {
    state.stopBlocks += 1;
    saveState(cwd, sessionId, state);
    if (cfg.telemetry.enabled) logEvent(cwd, sessionId, "stop-blocked", { openItems: open.length, testsFailing: tests?.failing ?? false });
    const msg =
      `[yeschef] Service isn't finished:\n${reasons.join("\n")}\n` +
      `Keep cooking: complete the next open item, or — if an item is genuinely done or obsolete — check it off / remove it via mcp__plugin_yeschef_yeschef__notes and explain. ` +
      `If you are blocked, say exactly what's blocking you. These notes persist across sessions: if the user's latest request was a question ` +
      `or unrelated to this plan, answer it and stop, noting in one line that the plan items remain open.`;
    if (cfg.enforcement.stopGuard === "block") emit({ decision: "block", reason: msg });
    emit({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: msg } }); // warn mode
  }

  allowStop();
} catch {
  emitNothing();
}
