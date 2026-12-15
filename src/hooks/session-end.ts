// SessionEnd: write the session's final tally into the telemetry log for /yeschef:report,
// and prune old overflow files (full copies of compacted outputs otherwise accumulate forever).
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readHookInput, emitNothing, loadState, loadConfig, logEvent, readUsageByModel, costOfBuckets, overflowDir } from "../lib/core.js";
import { traceSession } from "../lib/trace.js";

const OVERFLOW_RETENTION_MS = 7 * 24 * 3600_000;
const BATCH_SCAN_MAX_BYTES = 40 * 1024 * 1024;

const input = readHookInput();
const cwd = input.cwd ?? process.cwd();
const sessionId = input.session_id ?? "unknown";

try {
  const dir = overflowDir(cwd);
  const now = Date.now();
  for (const f of readdirSync(dir)) {
    try { if (now - statSync(join(dir, f)).mtimeMs > OVERFLOW_RETENTION_MS) unlinkSync(join(dir, f)); } catch { /* in use */ }
  }
} catch { /* pruning is best-effort */ }

try {
  const cfg = loadConfig(cwd);
  if (cfg.telemetry.enabled) {
    const state = loadState(cwd, sessionId);
    const usage = readUsageByModel(input.transcript_path, cfg.pricing);
    let perModel: Record<string, any> | null = null;
    let estCostUSD: number | null = null;
    if (usage) {
      perModel = {};
      let total = 0;
      for (const [model, mu] of Object.entries(usage.models)) {
        const cost = costOfBuckets(mu, model, cfg.pricing);
        total += cost;
        perModel[model] = {
          inTok: mu.inTok, cacheRead: mu.cacheRead, cacheWrite: mu.cacheWrite, cacheWrite1h: mu.cacheWrite1h ?? 0,
          out: mu.out, turns: mu.turns, costUSD: Number(cost.toFixed(4)),
        };
      }
      estCostUSD = Number(total.toFixed(4));
    }
    // The method's first rule is to send independent calls together. Calls per API
    // response, over the chef and every subagent, is how far that happened.
    let toolCalls: number | null = null;
    let responses: number | null = null;
    try {
      // SessionEnd hooks get 1.5 s and this scan costs about 14 ms per MB: past the cap it
      // is skipped, so a very long session keeps its end-of-session record.
      if (input.transcript_path && statSync(input.transcript_path).size <= BATCH_SCAN_MAX_BYTES) {
        const agents = traceSession(input.transcript_path, cwd, cfg.pricing).agents;
        toolCalls = agents.reduce((n, a) => n + a.calls.length, 0);
        responses = agents.reduce((n, a) => n + a.responses, 0);
      }
    } catch { /* no transcript to read */ }
    logEvent(cwd, sessionId, "session-end", {
      turns: state.turn,
      toolCalls,
      responses,
      blocked: state.blocked,
      compaction: state.compaction,
      brigade: state.brigade,
      contextTokens: usage?.contextTokensLast ?? null,
      tiers: usage?.tiers ?? null,   // BouzeCode's metric: top-tier vs delegated tokens
      estCostUSD,
      perModel,
    });
  }
} catch { /* telemetry only */ }
emitNothing();
