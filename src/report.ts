// CLI for /yeschef:report — aggregates the telemetry JSONL for this project.
import { readFileSync, existsSync } from "node:fs";
import { telemetryLogPath, loadConfig } from "./lib/core.js";

const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const cfg = loadConfig(cwd);
const logPath = telemetryLogPath(cwd);

if (!existsSync(logPath)) {
  console.log(`No telemetry yet for this project (expected at ${logPath}).`);
  process.exit(0);
}

interface Tally {
  sessions: Set<string>;
  loopsBlocked: number;
  loopTools: Record<string, number>;   // which tools drove loops
  dupReadsBlocked: number;
  dupReadFiles: Record<string, number>; // which files got re-read
  compacted: number;
  savedChars: number;
  compactByKind: Record<string, { n: number; chars: number }>; // Bash / Read / run_tests …
  ctxCompactions: number;              // pre/post-compact (whole-context compaction events)
  digestOps: number;                   // discovery ops collapsed into batch_digest calls
  digestCalls: number;
  paralysis: number;
  stopBlocks: number;
  stopBlocksRed: number;               // stops caught while tests were failing
  brigade: number;
  brigadeByAgent: Record<string, number>; // scout / line-cook / expeditor / researcher
  estCost: number;
  costSessions: number;
  modelUsage: Record<string, { inTok: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; out: number; turns: number; cost: number }>;
  modelCostSessions: number;           // cost sessions that carried a per-model breakdown
  tiers: { topMain: number; topSide: number; cheapMain: number; cheapSide: number };
  tierSessions: number;                // sessions that carried a tier split
  turns: number;                       // summed across ended sessions
  turnSessions: number;
  toolCalls: number;                   // tool calls and API responses, over the sessions that logged both
  responses: number;
  batchSessions: number;
  ctxTokensLast: number | null;        // most recent session-end context size
  firstTs: number | null;
  lastTs: number | null;
}
const t: Tally = {
  sessions: new Set(), loopsBlocked: 0, loopTools: {}, dupReadsBlocked: 0, dupReadFiles: {},
  compacted: 0, savedChars: 0, compactByKind: {}, ctxCompactions: 0, digestOps: 0, digestCalls: 0,
  tiers: { topMain: 0, topSide: 0, cheapMain: 0, cheapSide: 0 }, tierSessions: 0,
  paralysis: 0, stopBlocks: 0, stopBlocksRed: 0, brigade: 0, brigadeByAgent: {},
  estCost: 0, costSessions: 0, modelUsage: {}, modelCostSessions: 0, turns: 0, turnSessions: 0, toolCalls: 0, responses: 0, batchSessions: 0, ctxTokensLast: null, firstTs: null, lastTs: null,
};

const bump = (m: Record<string, number>, k: string | undefined) => { if (k) m[k] = (m[k] ?? 0) + 1; };

const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean).slice(-5000);
let lastSession = "";
// A session logs session-end every time it ends, so a resumed session has several,
// and each carries totals for the WHOLE session so far. Only the latest one counts;
// adding them all would bill the earlier part of the session again on every resume.
const sessionEnds = new Map<string, any>();
lines.forEach((line, index) => {
  let e: any;
  try { e = JSON.parse(line); } catch { return; }
  const ts = e.ts ? Date.parse(e.ts) : NaN;
  if (!Number.isNaN(ts)) { if (t.firstTs === null || ts < t.firstTs) t.firstTs = ts; if (t.lastTs === null || ts > t.lastTs) t.lastTs = ts; }
  if (e.session && e.session !== "mcp") { t.sessions.add(e.session); lastSession = e.session; }
  switch (e.event) {
    case "loop-blocked": t.loopsBlocked++; bump(t.loopTools, e.tool); break;
    case "dup-read-blocked": t.dupReadsBlocked++; bump(t.dupReadFiles, e.file); break;
    case "compacted": {
      t.compacted++; t.savedChars += e.savedChars ?? 0;
      const k = t.compactByKind[e.kind ?? "other"] ?? (t.compactByKind[e.kind ?? "other"] = { n: 0, chars: 0 });
      k.n++; k.chars += e.savedChars ?? 0; break;
    }
    case "run-tests": {
      t.compacted++; t.savedChars += e.savedChars ?? 0; // MCP run_tests compaction — was invisible to the report
      const k = t.compactByKind["run_tests"] ?? (t.compactByKind["run_tests"] = { n: 0, chars: 0 });
      k.n++; k.chars += e.savedChars ?? 0; break;
    }
    case "batch-digest": t.digestCalls++; t.digestOps += e.ops ?? 0; break;
    case "pre-compact": case "post-compact": t.ctxCompactions++; break;
    case "paralysis-tripped": t.paralysis++; break;
    case "stop-blocked": t.stopBlocks++; if (e.testsFailing) t.stopBlocksRed++; break;
    // Logs written before 0.6.2 hold stop events with no agent name: one per main
    // turn, fired by Claude Code itself. Those were never brigade runs.
    case "subagentstop": if (e.agent) { t.brigade++; bump(t.brigadeByAgent, e.agent); } break;
    case "session-end": {
      // Re-inserting keeps the map ordered by each session's LATEST end.
      const key = typeof e.session === "string" && e.session ? e.session : `#${index}`;
      sessionEnds.delete(key);
      sessionEnds.set(key, e);
      break;
    }
  }
});

for (const e of sessionEnds.values()) {
  if (typeof e.estCostUSD === "number") { t.estCost += e.estCostUSD; t.costSessions++; }
  if (e.perModel && typeof e.perModel === "object") {
    t.modelCostSessions++;
    for (const [model, mu] of Object.entries<any>(e.perModel)) {
      const g = t.modelUsage[model] ?? (t.modelUsage[model] = { inTok: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, out: 0, turns: 0, cost: 0 });
      g.inTok += mu.inTok ?? 0; g.cacheRead += mu.cacheRead ?? 0; g.cacheWrite += mu.cacheWrite ?? 0;
      g.cacheWrite1h += mu.cacheWrite1h ?? 0;
      g.out += mu.out ?? 0; g.turns += mu.turns ?? 0; g.cost += mu.costUSD ?? 0;
    }
  }
  if (e.tiers && typeof e.tiers === "object") {
    t.tierSessions++;
    for (const k of ["topMain", "topSide", "cheapMain", "cheapSide"] as const) {
      t.tiers[k] += e.tiers[k] ?? 0;
    }
  }
  if (typeof e.turns === "number") { t.turns += e.turns; t.turnSessions++; }
  if (typeof e.toolCalls === "number" && typeof e.responses === "number" && e.responses > 0) {
    t.toolCalls += e.toolCalls; t.responses += e.responses; t.batchSessions++;
  }
  if (typeof e.contextTokens === "number") t.ctxTokensLast = e.contextTokens;
}

// pre/post-compact fire as a pair per compaction event; report the pair count.
t.ctxCompactions = Math.ceil(t.ctxCompactions / 2);

const estTokens = Math.round(t.savedChars / 4);
const num = (n: number) => n.toLocaleString();
// Render a "detail" breakdown as a compact ranked list, top few only.
const top = (m: Record<string, number>, n = 3) =>
  Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(", ");
const fmtSpan = (ms: number) => {
  const days = ms / 86_400_000;
  if (days >= 1) return `${days.toFixed(days >= 10 ? 0 : 1)} days`;
  const hrs = ms / 3_600_000;
  if (hrs >= 1) return `${hrs.toFixed(1)} hours`;
  return `${Math.max(1, Math.round(ms / 60_000))} min`;
};

console.log(`YesChef kitchen report — project: ${cwd}`);
let range = "";
if (t.firstTs !== null && t.lastTs !== null && t.lastTs > t.firstTs) {
  range = `, spanning ${fmtSpan(t.lastTs - t.firstTs)} (${new Date(t.firstTs).toISOString().slice(0, 10)} → ${new Date(t.lastTs).toISOString().slice(0, 10)})`;
}
console.log(`log: ${logPath} (last ${lines.length} events, ${t.sessions.size} session(s)${range})`);
console.log("");

console.log(`tool results compacted : ${t.compacted}  (~${num(t.savedChars)} chars ≈ ${num(estTokens)} tokens kept OUT of context)`);
if (t.compacted > 0) {
  console.log(`  avg ${num(Math.round(t.savedChars / t.compacted))} chars/compaction` + (Object.keys(t.compactByKind).length ? `  ·  by kind: ${top(Object.fromEntries(Object.entries(t.compactByKind).map(([k, v]) => [`${k}(${num(Math.round(v.chars / 4))}tok)`, v.n])))}` : ""));
}
if (t.digestCalls > 0) console.log(`batch_digest discovery  : ${t.digestOps} ops across ${t.digestCalls} call(s) (${(t.digestOps / t.digestCalls).toFixed(1)} ops/call collapsed into one result)`);
if (t.ctxCompactions > 0) console.log(`context compactions     : ${t.ctxCompactions} (full-window auto-compact events)`);
console.log(`duplicate reads blocked: ${t.dupReadsBlocked}` + (Object.keys(t.dupReadFiles).length ? `  ·  hottest: ${top(t.dupReadFiles)}` : ""));
console.log(`loops blocked          : ${t.loopsBlocked}` + (Object.keys(t.loopTools).length ? `  ·  by tool: ${top(t.loopTools)}` : ""));
console.log(`paralysis aborts       : ${t.paralysis}`);
console.log(`premature stops caught : ${t.stopBlocks}` + (t.stopBlocksRed ? `  (${t.stopBlocksRed} with tests still failing)` : ""));
console.log(`brigade runs finished  : ${t.brigade}` + (Object.keys(t.brigadeByAgent).length ? `  ·  ${top(t.brigadeByAgent, 4)}` : ""));
if (t.turnSessions > 0) console.log(`turns (last ${t.turnSessions} ended session(s)): ${num(t.turns)} total, ${(t.turns / t.turnSessions).toFixed(1)} avg/session`);
if (t.batchSessions > 0) {
  console.log(`tool calls per response: ${(t.toolCalls / t.responses).toFixed(2)}  (${num(t.toolCalls)} calls over ${num(t.responses)} API responses, chef and brigade, ${t.batchSessions} ended session(s))`);
  console.log(`  each response is one round trip that resends the context: batching raises this number, one call per turn holds it near 1.`);
}
if (t.costSessions > 0) {
  console.log(`est. cost (last ${t.costSessions} ended session(s)): $${t.estCost.toFixed(2)} total, $${(t.estCost / t.costSessions).toFixed(2)} avg/session — estimate, not billing data`);
}
const modelRows = Object.entries(t.modelUsage).sort((a, b) => b[1].cost - a[1].cost);
if (modelRows.length) {
  const totalCost = modelRows.reduce((s, [, v]) => s + v.cost, 0) || 1;
  console.log(`cost by model (cache-aware estimate):`);
  const nameWidth = Math.max(20, ...modelRows.map(([model]) => model.length));
  for (const [model, v] of modelRows) {
    const ctx = v.inTok + v.cacheRead + v.cacheWrite;
    console.log(`  ${model.padEnd(nameWidth)} $${v.cost.toFixed(2)}  (${Math.round((v.cost / totalCost) * 100)}%)  ·  ${num(ctx)} in+cache / ${num(v.out)} out tok · ${v.turns} turns`);
  }
  console.log(`  cache reads priced ${cfg.pricing.cacheReadMult}× of base input (0.025× on Fable/Mythos 5.1+, 0.05× on Opus/Sonnet 5.5), writes ${cfg.pricing.cacheWriteMult}× (5m) / ${cfg.pricing.cacheWrite1hMult}× (1h); brigade (subagent) models included.`);
  console.log(`  a "(long prompt)" or "(fast)" row is the same model's turns billed on its long-prompt or fast-mode rate card.`);
}
// BouzeCode's headline metric. Kept distinct from isolation on purpose: moving a
// subagent off the main thread cuts the quadratic tail (cost), but a subagent still
// running the frontier model does not move this number. Only delegation does.
const tierTotal = t.tiers.topMain + t.tiers.topSide + t.tiers.cheapMain + t.tiers.cheapSide;
if (tierTotal > 0) {
  const share = (x: number) => ((x / tierTotal) * 100).toFixed(1) + "%";
  const topTier = t.tiers.topMain + t.tiers.topSide;
  const delegated = t.tiers.cheapMain + t.tiers.cheapSide;
  const isolated = t.tiers.topSide + t.tiers.cheapSide;
  console.log(`top-tier tokens        : ${num(topTier)}  (${share(topTier)} of all tokens processed)`);
  console.log(`  delegated to cheaper models: ${share(delegated)}  ·  isolated in subagents: ${share(isolated)}`);
  console.log(`  delegation moves the top-tier count; isolation moves cost. Across ${t.tierSessions} session(s).`);
}
if (t.costSessions > t.modelCostSessions) {
  const gap = t.costSessions - t.modelCostSessions;
  console.log(`  note: ${gap} earlier cost session(s) predate per-model tracking — counted in the total above, not broken down by model.`);
}
if (t.ctxTokensLast) console.log(`latest session context : ~${num(t.ctxTokensLast)} tokens`);
console.log("");
console.log(`note: context tokens avoided compound — every chunk kept out is NOT resent on every later turn.`);
if (lastSession) console.log(`current/latest session id: ${lastSession}`);
