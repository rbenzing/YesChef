#!/usr/bin/env node

// src/report.ts
import { readFileSync as readFileSync2, existsSync as existsSync2 } from "node:fs";

// src/lib/core.ts
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, appendFileSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
function projectSlug(cwd2) {
  const clean = resolve(cwd2).replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return clean.slice(-80) || "root";
}
function yeschefHome() {
  return process.env.YESCHEF_HOME || join(homedir(), ".claude", "yeschef");
}
var DEFAULTS = {
  enforcement: { loopGuard: "block", duplicateReadGuard: "block", stopGuard: "block" },
  truncation: { enabled: true, maxLines: 200, maxChars: 8e3, headLines: 80, tailLines: 10 },
  testCompaction: { enabled: true },
  failureNudges: { enabled: true },
  reminder: { enabled: true },
  paralysis: { enabled: true, progresslessToolCalls: 36 },
  budget: { usd: null, warnAt: 0.75, wrapUpAt: 0.9 },
  notes: { compactAtChars: 2e4 },
  loop: { maxCycleSize: 8, repeatsToBlock: 3, windowSize: 24 },
  duplicateRead: { ttlMinutes: 10, warnOn: 2, blockOn: 3 },
  telemetry: { enabled: true },
  // Rates verified against platform.claude.com/docs/en/about-claude/pricing and
  // .../build-with-claude/fast-mode (2026-11-10).
  // Keys match as substrings of the model id, LONGEST key first. A bare family key is
  // the current generation's rate, because Claude Code also writes bare aliases
  // ("sonnet", "opus") into the transcript; older generations that are priced
  // differently get their own, more specific key. Retired models are listed because
  // they remain billable on partner clouds after first-party retirement.
  pricing: {
    models: {
      "3-5-haiku": [0.8, 4],
      // Haiku 3.5 (claude-3-5-haiku-…), retired (Bedrock/Google Cloud only)
      "haiku-4": [1, 5],
      // Haiku 4.5
      haiku: [0.1, 0.5],
      // Haiku 5.5, prompts up to 100K tokens (see longPrompt)
      "sonnet-4": [3, 15],
      // Sonnet 4.6 / 4.5 / 4
      sonnet: [2, 10],
      // Sonnet 5.5 / 5
      "fable-5": [10, 50],
      "mythos-5": [10, 50],
      // 5.1 / 5
      "fable-5-2": [8, 40],
      "mythos-5-2": [8, 40],
      fable: [8, 40],
      mythos: [8, 40],
      // bare alias → 5.2
      "opus-4-1": [15, 75],
      // retired (Bedrock/Google Cloud only)
      "opus-4-2025": [15, 75],
      // Opus 4, dated id, retired (Google Cloud only)
      "opus-4": [5, 25],
      // Opus 4.8 / 4.7 / 4.6 / 4.5
      "opus-5": [5, 25],
      // Opus 5
      "opus-5-5": [4, 20],
      // Opus 5.5
      opus: [4, 20]
      // bare alias → Opus 5.5
    },
    default: [5, 25],
    // unknown model → Opus-tier
    // Haiku 5.5 is priced by prompt length: a request whose prompt (all input tokens,
    // cache reads and writes included) is over 100K pays this card for the whole request.
    // Keyed on the full id: a bare "haiku" key would also catch Haiku 4.5, which has one card.
    longPrompt: { "haiku-5-5": { overTokens: 1e5, rates: [0.5, 2.5] } },
    fastMult: 2,
    // Fable/Mythos 5.2, Opus 5.5 / 5 / 4.8; cache multipliers stack on top
    cacheReadMult: 0.1,
    // Exceptions to the 0.1× cache-hit rate. The bare aliases resolve to the current
    // generation, so they carry its rate while older generations fall back to 0.1×.
    cacheReadMultByModel: {
      "fable-5-2": 0.025,
      "mythos-5-2": 0.025,
      "fable-5-1": 0.025,
      "mythos-5-1": 0.025,
      fable: 0.025,
      mythos: 0.025,
      "fable-5": 0.1,
      "mythos-5": 0.1,
      "opus-5-5": 0.05,
      opus: 0.05,
      "opus-5": 0.1,
      "opus-4": 0.1,
      "sonnet-5-5": 0.05,
      sonnet: 0.05,
      "sonnet-5": 0.1,
      "sonnet-4": 0.1
    },
    cacheWriteMult: 1.25,
    cacheWrite1hMult: 2
  }
};
function deepMerge(base, over) {
  if (over === null || over === void 0) return base;
  if (typeof base !== "object" || base === null || Array.isArray(base)) return over;
  const out = { ...base };
  for (const k of Object.keys(over)) {
    out[k] = k in base ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}
function loadConfig(cwd2) {
  let cfg2 = DEFAULTS;
  for (const p of [join(yeschefHome(), "config.json"), join(cwd2, ".yeschef.json")]) {
    try {
      if (existsSync(p)) cfg2 = deepMerge(cfg2, JSON.parse(readFileSync(p, "utf8")));
    } catch {
    }
  }
  return cfg2;
}
var READS_RETENTION_MS = 60 * 6e4;
var RUNNING_MAX_AGE_MS = 6 * 36e5;
function telemetryLogPath(cwd2) {
  return join(yeschefHome(), "logs", `${projectSlug(cwd2)}.jsonl`);
}

// src/report.ts
var cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
var cfg = loadConfig(cwd);
var logPath = telemetryLogPath(cwd);
if (!existsSync2(logPath)) {
  console.log(`No telemetry yet for this project (expected at ${logPath}).`);
  process.exit(0);
}
var t = {
  sessions: /* @__PURE__ */ new Set(),
  loopsBlocked: 0,
  loopTools: {},
  dupReadsBlocked: 0,
  dupReadFiles: {},
  compacted: 0,
  savedChars: 0,
  compactByKind: {},
  ctxCompactions: 0,
  digestOps: 0,
  digestCalls: 0,
  tiers: { topMain: 0, topSide: 0, cheapMain: 0, cheapSide: 0 },
  tierSessions: 0,
  paralysis: 0,
  stopBlocks: 0,
  stopBlocksRed: 0,
  brigade: 0,
  brigadeByAgent: {},
  estCost: 0,
  costSessions: 0,
  modelUsage: {},
  modelCostSessions: 0,
  turns: 0,
  turnSessions: 0,
  toolCalls: 0,
  responses: 0,
  batchSessions: 0,
  ctxTokensLast: null,
  firstTs: null,
  lastTs: null
};
var bump = (m, k) => {
  if (k) m[k] = (m[k] ?? 0) + 1;
};
var lines = readFileSync2(logPath, "utf8").split("\n").filter(Boolean).slice(-5e3);
var lastSession = "";
var sessionEnds = /* @__PURE__ */ new Map();
lines.forEach((line, index) => {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  const ts = e.ts ? Date.parse(e.ts) : NaN;
  if (!Number.isNaN(ts)) {
    if (t.firstTs === null || ts < t.firstTs) t.firstTs = ts;
    if (t.lastTs === null || ts > t.lastTs) t.lastTs = ts;
  }
  if (e.session && e.session !== "mcp") {
    t.sessions.add(e.session);
    lastSession = e.session;
  }
  switch (e.event) {
    case "loop-blocked":
      t.loopsBlocked++;
      bump(t.loopTools, e.tool);
      break;
    case "dup-read-blocked":
      t.dupReadsBlocked++;
      bump(t.dupReadFiles, e.file);
      break;
    case "compacted": {
      t.compacted++;
      t.savedChars += e.savedChars ?? 0;
      const k = t.compactByKind[e.kind ?? "other"] ?? (t.compactByKind[e.kind ?? "other"] = { n: 0, chars: 0 });
      k.n++;
      k.chars += e.savedChars ?? 0;
      break;
    }
    case "run-tests": {
      t.compacted++;
      t.savedChars += e.savedChars ?? 0;
      const k = t.compactByKind["run_tests"] ?? (t.compactByKind["run_tests"] = { n: 0, chars: 0 });
      k.n++;
      k.chars += e.savedChars ?? 0;
      break;
    }
    case "batch-digest":
      t.digestCalls++;
      t.digestOps += e.ops ?? 0;
      break;
    case "pre-compact":
    case "post-compact":
      t.ctxCompactions++;
      break;
    case "paralysis-tripped":
      t.paralysis++;
      break;
    case "stop-blocked":
      t.stopBlocks++;
      if (e.testsFailing) t.stopBlocksRed++;
      break;
    // Logs written before 0.6.2 hold stop events with no agent name: one per main
    // turn, fired by Claude Code itself. Those were never brigade runs.
    case "subagentstop":
      if (e.agent) {
        t.brigade++;
        bump(t.brigadeByAgent, e.agent);
      }
      break;
    case "session-end": {
      const key = typeof e.session === "string" && e.session ? e.session : `#${index}`;
      sessionEnds.delete(key);
      sessionEnds.set(key, e);
      break;
    }
  }
});
for (const e of sessionEnds.values()) {
  if (typeof e.estCostUSD === "number") {
    t.estCost += e.estCostUSD;
    t.costSessions++;
  }
  if (e.perModel && typeof e.perModel === "object") {
    t.modelCostSessions++;
    for (const [model, mu] of Object.entries(e.perModel)) {
      const g = t.modelUsage[model] ?? (t.modelUsage[model] = { inTok: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, out: 0, turns: 0, cost: 0 });
      g.inTok += mu.inTok ?? 0;
      g.cacheRead += mu.cacheRead ?? 0;
      g.cacheWrite += mu.cacheWrite ?? 0;
      g.cacheWrite1h += mu.cacheWrite1h ?? 0;
      g.out += mu.out ?? 0;
      g.turns += mu.turns ?? 0;
      g.cost += mu.costUSD ?? 0;
    }
  }
  if (e.tiers && typeof e.tiers === "object") {
    t.tierSessions++;
    for (const k of ["topMain", "topSide", "cheapMain", "cheapSide"]) {
      t.tiers[k] += e.tiers[k] ?? 0;
    }
  }
  if (typeof e.turns === "number") {
    t.turns += e.turns;
    t.turnSessions++;
  }
  if (typeof e.toolCalls === "number" && typeof e.responses === "number" && e.responses > 0) {
    t.toolCalls += e.toolCalls;
    t.responses += e.responses;
    t.batchSessions++;
  }
  if (typeof e.contextTokens === "number") t.ctxTokensLast = e.contextTokens;
}
t.ctxCompactions = Math.ceil(t.ctxCompactions / 2);
var estTokens = Math.round(t.savedChars / 4);
var num = (n) => n.toLocaleString();
var top = (m, n = 3) => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(", ");
var fmtSpan = (ms) => {
  const days = ms / 864e5;
  if (days >= 1) return `${days.toFixed(days >= 10 ? 0 : 1)} days`;
  const hrs = ms / 36e5;
  if (hrs >= 1) return `${hrs.toFixed(1)} hours`;
  return `${Math.max(1, Math.round(ms / 6e4))} min`;
};
console.log(`YesChef kitchen report \u2014 project: ${cwd}`);
var range = "";
if (t.firstTs !== null && t.lastTs !== null && t.lastTs > t.firstTs) {
  range = `, spanning ${fmtSpan(t.lastTs - t.firstTs)} (${new Date(t.firstTs).toISOString().slice(0, 10)} \u2192 ${new Date(t.lastTs).toISOString().slice(0, 10)})`;
}
console.log(`log: ${logPath} (last ${lines.length} events, ${t.sessions.size} session(s)${range})`);
console.log("");
console.log(`tool results compacted : ${t.compacted}  (~${num(t.savedChars)} chars \u2248 ${num(estTokens)} tokens kept OUT of context)`);
if (t.compacted > 0) {
  console.log(`  avg ${num(Math.round(t.savedChars / t.compacted))} chars/compaction` + (Object.keys(t.compactByKind).length ? `  \xB7  by kind: ${top(Object.fromEntries(Object.entries(t.compactByKind).map(([k, v]) => [`${k}(${num(Math.round(v.chars / 4))}tok)`, v.n])))}` : ""));
}
if (t.digestCalls > 0) console.log(`batch_digest discovery  : ${t.digestOps} ops across ${t.digestCalls} call(s) (${(t.digestOps / t.digestCalls).toFixed(1)} ops/call collapsed into one result)`);
if (t.ctxCompactions > 0) console.log(`context compactions     : ${t.ctxCompactions} (full-window auto-compact events)`);
console.log(`duplicate reads blocked: ${t.dupReadsBlocked}` + (Object.keys(t.dupReadFiles).length ? `  \xB7  hottest: ${top(t.dupReadFiles)}` : ""));
console.log(`loops blocked          : ${t.loopsBlocked}` + (Object.keys(t.loopTools).length ? `  \xB7  by tool: ${top(t.loopTools)}` : ""));
console.log(`paralysis aborts       : ${t.paralysis}`);
console.log(`premature stops caught : ${t.stopBlocks}` + (t.stopBlocksRed ? `  (${t.stopBlocksRed} with tests still failing)` : ""));
console.log(`brigade runs finished  : ${t.brigade}` + (Object.keys(t.brigadeByAgent).length ? `  \xB7  ${top(t.brigadeByAgent, 4)}` : ""));
if (t.turnSessions > 0) console.log(`turns (last ${t.turnSessions} ended session(s)): ${num(t.turns)} total, ${(t.turns / t.turnSessions).toFixed(1)} avg/session`);
if (t.batchSessions > 0) {
  console.log(`tool calls per response: ${(t.toolCalls / t.responses).toFixed(2)}  (${num(t.toolCalls)} calls over ${num(t.responses)} API responses, chef and brigade, ${t.batchSessions} ended session(s))`);
  console.log(`  each response is one round trip that resends the context: batching raises this number, one call per turn holds it near 1.`);
}
if (t.costSessions > 0) {
  console.log(`est. cost (last ${t.costSessions} ended session(s)): $${t.estCost.toFixed(2)} total, $${(t.estCost / t.costSessions).toFixed(2)} avg/session \u2014 estimate, not billing data`);
}
var modelRows = Object.entries(t.modelUsage).sort((a, b) => b[1].cost - a[1].cost);
if (modelRows.length) {
  const totalCost = modelRows.reduce((s, [, v]) => s + v.cost, 0) || 1;
  console.log(`cost by model (cache-aware estimate):`);
  const nameWidth = Math.max(20, ...modelRows.map(([model]) => model.length));
  for (const [model, v] of modelRows) {
    const ctx = v.inTok + v.cacheRead + v.cacheWrite;
    console.log(`  ${model.padEnd(nameWidth)} $${v.cost.toFixed(2)}  (${Math.round(v.cost / totalCost * 100)}%)  \xB7  ${num(ctx)} in+cache / ${num(v.out)} out tok \xB7 ${v.turns} turns`);
  }
  console.log(`  cache reads priced ${cfg.pricing.cacheReadMult}\xD7 of base input (0.025\xD7 on Fable/Mythos 5.1+, 0.05\xD7 on Opus/Sonnet 5.5), writes ${cfg.pricing.cacheWriteMult}\xD7 (5m) / ${cfg.pricing.cacheWrite1hMult}\xD7 (1h); brigade (subagent) models included.`);
  console.log(`  a "(long prompt)" or "(fast)" row is the same model's turns billed on its long-prompt or fast-mode rate card.`);
}
var tierTotal = t.tiers.topMain + t.tiers.topSide + t.tiers.cheapMain + t.tiers.cheapSide;
if (tierTotal > 0) {
  const share = (x) => (x / tierTotal * 100).toFixed(1) + "%";
  const topTier = t.tiers.topMain + t.tiers.topSide;
  const delegated = t.tiers.cheapMain + t.tiers.cheapSide;
  const isolated = t.tiers.topSide + t.tiers.cheapSide;
  console.log(`top-tier tokens        : ${num(topTier)}  (${share(topTier)} of all tokens processed)`);
  console.log(`  delegated to cheaper models: ${share(delegated)}  \xB7  isolated in subagents: ${share(isolated)}`);
  console.log(`  delegation moves the top-tier count; isolation moves cost. Across ${t.tierSessions} session(s).`);
}
if (t.costSessions > t.modelCostSessions) {
  const gap = t.costSessions - t.modelCostSessions;
  console.log(`  note: ${gap} earlier cost session(s) predate per-model tracking \u2014 counted in the total above, not broken down by model.`);
}
if (t.ctxTokensLast) console.log(`latest session context : ~${num(t.ctxTokensLast)} tokens`);
console.log("");
console.log(`note: context tokens avoided compound \u2014 every chunk kept out is NOT resent on every later turn.`);
if (lastSession) console.log(`current/latest session id: ${lastSession}`);
