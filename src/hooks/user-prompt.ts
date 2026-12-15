// UserPromptSubmit: BouzéCode's "bigctx-reminder" — ~70 fresh tokens, every turn,
// stable wording. Plus budget status and a stall hint when warranted.
import { readHookInput, emit, emitNothing, loadConfig, loadState, saveState, readUsageByModel, costOfModels } from "../lib/core.js";
import { compactRecoveryContext } from "../lib/notes.js";

const REMINDER =
  `[yeschef] First privately list what you need next; then request every item that doesn't depend on another's result in this one response.`;

const input = readHookInput();
const cwd = input.cwd ?? process.cwd();
const sessionId = input.session_id ?? "unknown";
const cfg = loadConfig(cwd);

try {
  const state = loadState(cwd, sessionId);
  state.turn += 1;
  // a fresh user prompt is new information — reset stall accounting
  state.stopBlocks = 0;

  const parts: string[] = [];
  if (cfg.reminder.enabled) parts.push(REMINDER);

  // Deferred post-compaction re-seed: the PostCompact hook cannot emit context
  // (the output schema rejects its hookEventName), so it flags us instead.
  if (state.compactRecoveryPending) {
    state.compactRecoveryPending = false;
    const recovery = compactRecoveryContext(cwd);
    if (recovery) parts.push(recovery);
  }
  saveState(cwd, sessionId, state);

  // Coerce and validate: a string "5" from hand-edited JSON would crash .toFixed
  // (swallowed by the catch, silently killing the reminder too); usd <= 0 means off.
  const usd = Number(cfg.budget.usd);
  if (Number.isFinite(usd) && usd > 0) {
    // The whole session, subagents included: what the brigade spends is spent too.
    const usage = readUsageByModel(input.transcript_path, cfg.pricing);
    if (usage) {
      const est = costOfModels(usage.models, cfg.pricing);
      const frac = est / usd;
      if (frac >= cfg.budget.wrapUpAt) {
        parts.push(`[yeschef] BUDGET: ~$${est.toFixed(2)} of $${usd.toFixed(2)} (${Math.round(frac * 100)}%, estimated). Wrap up now: finish the current step only, update notes with a handoff, and stop.`);
      } else if (frac >= cfg.budget.warnAt) {
        parts.push(`[yeschef] budget: ~$${est.toFixed(2)} of $${usd.toFixed(2)} (${Math.round(frac * 100)}%, estimated). Prioritize the remaining plan items; defer nice-to-haves.`);
      }
    }
  }

  if (cfg.paralysis.enabled && state.progresslessCalls >= Math.floor(cfg.paralysis.progresslessToolCalls * 0.75) && !state.paralysisTripped) {
    parts.push(`[yeschef] stall warning: ${state.progresslessCalls} tool calls without progress (no edits, no new reads, no passing tests). State the blocker in notes and change approach.`);
  }

  if (parts.length === 0) emitNothing();
  emit({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: parts.join("\n") } });
} catch {
  emitNothing();
}
