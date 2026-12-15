#!/usr/bin/env node

// src/hooks/session-end.ts
import { readdirSync as readdirSync3, statSync as statSync3, unlinkSync as unlinkSync2 } from "node:fs";
import { join as join3 } from "node:path";

// src/lib/core.ts
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, appendFileSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
function readHookInput() {
  try {
    const raw = readFileSync(0, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}
function emitNothing() {
  process.exit(0);
}
function projectSlug(cwd2) {
  const clean = resolve(cwd2).replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return clean.slice(-80) || "root";
}
function yeschefHome() {
  return process.env.YESCHEF_HOME || join(homedir(), ".claude", "yeschef");
}
function stateDir(cwd2) {
  return join(yeschefHome(), "state", projectSlug(cwd2));
}
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}
function overflowDir(cwd2) {
  return ensureDir(join(stateDir(cwd2), "overflow"));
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
  let cfg = DEFAULTS;
  for (const p of [join(yeschefHome(), "config.json"), join(cwd2, ".yeschef.json")]) {
    try {
      if (existsSync(p)) cfg = deepMerge(cfg, JSON.parse(readFileSync(p, "utf8")));
    } catch {
    }
  }
  return cfg;
}
var EMPTY_STATE = {
  calls: [],
  reads: {},
  failures: {},
  progresslessCalls: 0,
  paralysisTripped: false,
  agentStall: {},
  stopBlocks: 0,
  blocked: { loops: 0, dupReads: 0 },
  compaction: { results: 0, savedChars: 0 },
  brigade: { finished: 0 },
  lastTestsFailing: false,
  turn: 0,
  compactRecoveryPending: false,
  reseededAt: 0
};
function statePath(cwd2, sessionId2) {
  return join(ensureDir(stateDir(cwd2)), `${sessionId2.replace(/[^\w-]/g, "")}.json`);
}
function loadState(cwd2, sessionId2) {
  try {
    const s = deepMerge(structuredClone(EMPTY_STATE), JSON.parse(readFileSync(statePath(cwd2, sessionId2), "utf8")));
    s.calls = (s.calls ?? []).map((c) => typeof c === "string" ? c : c?.h).filter(Boolean);
    return s;
  } catch {
    return structuredClone(EMPTY_STATE);
  }
}
var READS_RETENTION_MS = 60 * 6e4;
var RUNNING_MAX_AGE_MS = 6 * 36e5;
function telemetryLogPath(cwd2) {
  return join(yeschefHome(), "logs", `${projectSlug(cwd2)}.jsonl`);
}
function logEvent(cwd2, sessionId2, event, data = {}) {
  try {
    ensureDir(join(yeschefHome(), "logs"));
    const line = JSON.stringify({ ts: (/* @__PURE__ */ new Date()).toISOString(), session: sessionId2, event, ...data });
    appendFileSync(telemetryLogPath(cwd2), line + "\n");
  } catch {
  }
}
function isTopTierModel(model) {
  const m = (model ?? "").toLowerCase();
  if (!m) return true;
  return !/haiku|sonnet/.test(m);
}
var emptyTiers = () => ({ topMain: 0, topSide: 0, cheapMain: 0, cheapSide: 0 });
function matchBySubstring(model, table) {
  const m = (model ?? "").toLowerCase();
  for (const key of Object.keys(table).sort((a, b) => b.length - a.length)) {
    if (m.includes(key)) return table[key];
  }
  return void 0;
}
var promptTokens = (u) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
var LONG_PROMPT_MARK = " (long prompt)";
var FAST_MARK = " (fast)";
function billedModel(model, u, pricing = DEFAULTS.pricing) {
  const long = matchBySubstring(model, pricing.longPrompt);
  return model + (long && promptTokens(u) > long.overTokens ? LONG_PROMPT_MARK : "") + (u.speed === "fast" ? FAST_MARK : "");
}
function priceFor(model, pricing = DEFAULTS.pricing) {
  const m = model ?? "";
  const long = m.includes(LONG_PROMPT_MARK) ? matchBySubstring(m, pricing.longPrompt) : void 0;
  const [inP, outP] = long?.rates ?? matchBySubstring(m, pricing.models) ?? pricing.default;
  const mult = m.includes(FAST_MARK) ? pricing.fastMult : 1;
  return { in: inP * mult, out: outP * mult };
}
function cacheReadMultFor(model, pricing = DEFAULTS.pricing) {
  return matchBySubstring(model, pricing.cacheReadMultByModel ?? {}) ?? pricing.cacheReadMult;
}
function costOfBuckets(b, model, pricing = DEFAULTS.pricing) {
  const { in: rIn, out: rOut } = priceFor(model, pricing);
  const write1h = Math.min(b.cacheWrite1h ?? 0, b.cacheWrite);
  const write5m = b.cacheWrite - write1h;
  return (b.inTok * rIn + b.cacheRead * rIn * cacheReadMultFor(model, pricing) + write5m * rIn * pricing.cacheWriteMult + write1h * rIn * (pricing.cacheWrite1hMult ?? pricing.cacheWriteMult) + b.out * rOut) / 1e6;
}
var emptyBuckets = () => ({ inTok: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, out: 0 });
function addUsage(b, u) {
  b.inTok += u.input_tokens ?? 0;
  b.cacheRead += u.cache_read_input_tokens ?? 0;
  b.cacheWrite += u.cache_creation_input_tokens ?? 0;
  b.cacheWrite1h = (b.cacheWrite1h ?? 0) + (u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  b.out += u.output_tokens ?? 0;
}
function usageTurns(lines) {
  const turns = [];
  const indexById = /* @__PURE__ */ new Map();
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    try {
      const obj = JSON.parse(line);
      const u = obj?.message?.usage ?? obj?.usage;
      if (!u || typeof u !== "object") continue;
      const id = obj?.message?.id;
      const at = typeof id === "string" ? indexById.get(id) : void 0;
      if (at !== void 0) {
        turns[at] = { obj, u };
        continue;
      }
      if (typeof id === "string") indexById.set(id, turns.length);
      turns.push({ obj, u });
    } catch {
    }
  }
  return turns;
}
function scanUsageInto(filePath, models, tiers, fromSubagentFile, pricing) {
  let contextTokensLast = null;
  const turns = usageTurns(readFileSync(filePath, "utf8").split("\n"));
  for (const { obj, u } of turns) {
    const model = billedModel(obj?.message?.model ?? obj?.model ?? "unknown", u, pricing);
    const mu = models[model] ?? (models[model] = { ...emptyBuckets(), turns: 0 });
    addUsage(mu, u);
    mu.turns++;
    const tok = promptTokens(u) + (u.output_tokens ?? 0);
    const side = obj?.isSidechain === true || fromSubagentFile;
    if (isTopTierModel(model)) {
      if (side) tiers.topSide += tok;
      else tiers.topMain += tok;
    } else {
      if (side) tiers.cheapSide += tok;
      else tiers.cheapMain += tok;
    }
    contextTokensLast = promptTokens(u);
  }
  return { seen: turns.length > 0, contextTokensLast };
}
function readUsageOfFile(filePath, pricing = DEFAULTS.pricing) {
  const models = {};
  scanUsageInto(filePath, models, emptyTiers(), false, pricing);
  return { models };
}
function readUsageByModel(transcriptPath, pricing = DEFAULTS.pricing) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  try {
    const models = {};
    const tiers = emptyTiers();
    const main = scanUsageInto(transcriptPath, models, tiers, false, pricing);
    let seen = main.seen;
    const subDir = join(transcriptPath.replace(/\.jsonl$/i, ""), "subagents");
    if (existsSync(subDir)) {
      for (const f of readdirSync(subDir)) {
        if (!f.endsWith(".jsonl")) continue;
        try {
          if (scanUsageInto(join(subDir, f), models, tiers, true, pricing).seen) seen = true;
        } catch {
        }
      }
    }
    if (!seen) return null;
    return { models, contextTokensLast: main.contextTokensLast, tiers };
  } catch {
    return null;
  }
}

// src/lib/trace.ts
import { existsSync as existsSync2, readFileSync as readFileSync2, readdirSync as readdirSync2, statSync as statSync2 } from "node:fs";
import { basename, join as join2 } from "node:path";
function resultChars(content) {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) return content.reduce((n, b) => n + (typeof b?.text === "string" ? b.text.length : 0), 0);
  return 0;
}
function* conversation(file) {
  const raws = readFileSync2(file, "utf8").split("\n");
  for (let i = 0; i < raws.length; i++) {
    if (!raws[i]) continue;
    let obj;
    try {
      obj = JSON.parse(raws[i]);
    } catch {
      continue;
    }
    if (obj?.type !== void 0 && obj.type !== "assistant" && obj.type !== "user") continue;
    yield { line: i + 1, msg: obj?.message };
  }
}
function traceTranscript(file, who, pricing = DEFAULTS.pricing) {
  const calls = [];
  const byUseId = /* @__PURE__ */ new Map();
  const found = { text: null, handback: null, promptMax: 0 };
  const responseOf = /* @__PURE__ */ new Map();
  let responseCount = 0;
  for (const { line, msg } of conversation(file)) {
    if (msg?.usage && typeof msg.usage === "object") found.promptMax = Math.max(found.promptMax, promptTokens(msg.usage));
    if (!Array.isArray(msg?.content)) continue;
    let response = 0;
    if (msg.role === "assistant") {
      const known = typeof msg.id === "string" ? responseOf.get(msg.id) : void 0;
      response = known ?? ++responseCount;
      if (typeof msg.id === "string") responseOf.set(msg.id, response);
    }
    for (const b of msg.content) {
      if (b?.type === "tool_use") {
        if (typeof b.id === "string" && byUseId.has(b.id)) continue;
        const call = { line, response, name: String(b.name ?? "?"), input: b.input ?? {}, resultChars: 0, error: false };
        calls.push(call);
        if (typeof b.id === "string") byUseId.set(b.id, call);
        if (call.name === "SubagentHandback" && typeof b.input?.message === "string") found.handback = { line, text: b.input.message };
      } else if (b?.type === "tool_result") {
        const call = byUseId.get(b.tool_use_id);
        if (call) {
          call.resultChars = resultChars(b.content);
          call.error = b.is_error === true;
        }
      } else if (b?.type === "text" && msg.role === "assistant" && typeof b.text === "string" && b.text.trim()) {
        found.text = { line, text: b.text };
      }
    }
  }
  const usage = readUsageOfFile(file, pricing);
  const models = {};
  let responses = 0, outTokens = 0, costUSD = 0;
  for (const [model, mu] of Object.entries(usage.models)) {
    models[model] = mu.turns;
    responses += mu.turns;
    outTokens += mu.out;
    costUSD += costOfBuckets(mu, model, pricing);
  }
  return {
    id: who.id,
    type: who.type,
    description: who.description ?? "",
    file,
    models,
    responses,
    promptMax: found.promptMax,
    outTokens,
    costUSD,
    calls,
    final: found.handback ?? found.text
  };
}
function traceSession(transcript, cwd2, pricing = DEFAULTS.pricing) {
  const sessionId2 = basename(transcript).replace(/\.jsonl$/i, "");
  const agents = [traceTranscript(transcript, { id: "main", type: "chef" }, pricing)];
  const subDir = join2(transcript.replace(/\.jsonl$/i, ""), "subagents");
  if (existsSync2(subDir)) {
    const subs = [];
    for (const f of readdirSync2(subDir)) {
      const id = /^agent-(.+)\.jsonl$/.exec(f)?.[1];
      if (!id) continue;
      const file = join2(subDir, f);
      let meta = {};
      try {
        meta = JSON.parse(readFileSync2(join2(subDir, `agent-${id}.meta.json`), "utf8"));
      } catch {
      }
      try {
        const trace = traceTranscript(file, { id, type: String(meta.agentType ?? "unknown"), description: typeof meta.description === "string" ? meta.description : "" }, pricing);
        subs.push({ trace, born: statSync2(file).birthtimeMs });
      } catch {
      }
    }
    agents.push(...subs.sort((a, b) => a.born - b.born).map((s) => s.trace));
  }
  const events = {};
  const telemetryFile = telemetryLogPath(cwd2);
  try {
    for (const line of readFileSync2(telemetryFile, "utf8").split("\n")) {
      if (!line.includes(sessionId2)) continue;
      try {
        const e = JSON.parse(line);
        if (e.session === sessionId2 && typeof e.event === "string") events[e.event] = (events[e.event] ?? 0) + 1;
      } catch {
      }
    }
  } catch {
  }
  return { sessionId: sessionId2, file: transcript, agents, events, telemetryFile };
}

// src/hooks/session-end.ts
var OVERFLOW_RETENTION_MS = 7 * 24 * 36e5;
var BATCH_SCAN_MAX_BYTES = 40 * 1024 * 1024;
var input = readHookInput();
var cwd = input.cwd ?? process.cwd();
var sessionId = input.session_id ?? "unknown";
try {
  const dir = overflowDir(cwd);
  const now = Date.now();
  for (const f of readdirSync3(dir)) {
    try {
      if (now - statSync3(join3(dir, f)).mtimeMs > OVERFLOW_RETENTION_MS) unlinkSync2(join3(dir, f));
    } catch {
    }
  }
} catch {
}
try {
  const cfg = loadConfig(cwd);
  if (cfg.telemetry.enabled) {
    const state = loadState(cwd, sessionId);
    const usage = readUsageByModel(input.transcript_path, cfg.pricing);
    let perModel = null;
    let estCostUSD = null;
    if (usage) {
      perModel = {};
      let total = 0;
      for (const [model, mu] of Object.entries(usage.models)) {
        const cost = costOfBuckets(mu, model, cfg.pricing);
        total += cost;
        perModel[model] = {
          inTok: mu.inTok,
          cacheRead: mu.cacheRead,
          cacheWrite: mu.cacheWrite,
          cacheWrite1h: mu.cacheWrite1h ?? 0,
          out: mu.out,
          turns: mu.turns,
          costUSD: Number(cost.toFixed(4))
        };
      }
      estCostUSD = Number(total.toFixed(4));
    }
    let toolCalls = null;
    let responses = null;
    try {
      if (input.transcript_path && statSync3(input.transcript_path).size <= BATCH_SCAN_MAX_BYTES) {
        const agents = traceSession(input.transcript_path, cwd, cfg.pricing).agents;
        toolCalls = agents.reduce((n, a) => n + a.calls.length, 0);
        responses = agents.reduce((n, a) => n + a.responses, 0);
      }
    } catch {
    }
    logEvent(cwd, sessionId, "session-end", {
      turns: state.turn,
      toolCalls,
      responses,
      blocked: state.blocked,
      compaction: state.compaction,
      brigade: state.brigade,
      contextTokens: usage?.contextTokensLast ?? null,
      tiers: usage?.tiers ?? null,
      // BouzeCode's metric: top-tier vs delegated tokens
      estCostUSD,
      perModel
    });
  }
} catch {
}
emitNothing();
