#!/usr/bin/env node

// src/lib/core.ts
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, appendFileSync, statSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
function readHookInput() {
  try {
    const raw = readFileSync(0, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}
function emit(output) {
  try {
    process.stdout._handle?.setBlocking?.(true);
  } catch {
  }
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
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
var READS_CAP = 500;
function saveState(cwd2, sessionId2, s) {
  try {
    const keys = Object.keys(s.reads);
    if (keys.length > 0) {
      const now = Date.now();
      for (const k of keys) {
        if (now - s.reads[k].t > READS_RETENTION_MS) delete s.reads[k];
      }
      const remaining = Object.keys(s.reads);
      if (remaining.length > READS_CAP) {
        remaining.sort((a, b) => s.reads[a].t - s.reads[b].t).slice(0, remaining.length - READS_CAP).forEach((k) => delete s.reads[k]);
      }
    }
    const p = statePath(cwd2, sessionId2);
    const tmp = `${p}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, p);
  } catch {
  }
}
var RUNNING_MAX_AGE_MS = 6 * 36e5;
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
function costOfModels(models, pricing = DEFAULTS.pricing) {
  return Object.entries(models).reduce((sum, [model, mu]) => sum + costOfBuckets(mu, model, pricing), 0);
}

// src/lib/notes.ts
import { readFileSync as readFileSync2, writeFileSync as writeFileSync2, existsSync as existsSync2 } from "node:fs";
import { join as join2 } from "node:path";
var KITCHEN_ID = "kitchen";
var SECTION_HEADER_RE = /^##\s+(\w+)/;
function notesPath(cwd2) {
  return join2(ensureDir(stateDir(cwd2)), `notes-${KITCHEN_ID}.md`);
}
var TEMPLATE = `# Mise en place
## goal
(unset \u2014 write one sentence)
## plan
## discoveries
## decisions
`;
function readNotes(cwd2) {
  const p = notesPath(cwd2);
  if (!existsSync2(p)) return TEMPLATE;
  try {
    return readFileSync2(p, "utf8");
  } catch {
    return TEMPLATE;
  }
}
function splitSections(text) {
  const out = /* @__PURE__ */ Object.create(null);
  let current = "_preamble";
  out[current] = [];
  for (const line of text.split("\n")) {
    const m = line.match(SECTION_HEADER_RE);
    if (m) {
      current = m[1].toLowerCase();
      out[current] = out[current] ?? [];
      continue;
    }
    out[current].push(line);
  }
  return out;
}
var GOAL_SET_RE = /^\(set (\d{4}-\d{2}-\d{2})\)$/;
var today = () => (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
function openPlanItems(text) {
  const sections = splitSections(text);
  return (sections["plan"] ?? []).filter((l) => /^\s*-\s*\[ \]/.test(l)).map((l) => l.replace(/^\s*-\s*\[ \]\s*/, "").trim());
}
function compactRecoveryContext(cwd2) {
  const summary = notesSummary(cwd2);
  if (!summary) return null;
  return `[yeschef] context was compacted. Your mise en place survives:
${summary}
Full notes: mcp__plugin_yeschef_yeschef__notes(action:"read").`;
}
var clip = (s, n) => s.length > n ? `${s.slice(0, n - 1)}\u2026` : s;
function notesSummary(cwd2, maxChars = 1200, now = today()) {
  const text = readNotes(cwd2);
  const sections = splitSections(text);
  const goalLines = (sections["goal"] ?? []).map((l) => l.trim()).filter((l) => l && !l.startsWith("(unset"));
  const setOn = goalLines.map((l) => GOAL_SET_RE.exec(l)?.[1]).find(Boolean);
  const goal = goalLines.filter((l) => !GOAL_SET_RE.test(l)).join(" ");
  const open = openPlanItems(text);
  const head = [
    goal ? `Goal${setOn ? ` (set ${setOn})` : ""}: ${clip(goal, 300)}` : "",
    // A goal outlives its work unless someone retires it, and every later session is handed it.
    goal && !open.length && setOn !== now ? "No plan items are open: if the work has moved on, set the goal for what you are doing now." : "",
    open.length ? `Open plan items:
${open.slice(0, 8).map((i) => `- [ ] ${clip(i, 160)}`).join("\n")}` : ""
  ].filter(Boolean);
  const disc = (sections["discoveries"] ?? []).map((l) => l.trim().replace(/^-\s+/, "")).filter(Boolean).slice(-5).map((d) => `- ${clip(d, 240)}`);
  const render = () => [...head, ...disc.length ? ["Recent discoveries:", ...disc] : []].join("\n");
  while (disc.length && render().length > maxChars) disc.shift();
  return render();
}

// src/hooks/user-prompt.ts
var REMINDER = `[yeschef] First privately list what you need next; then request every item that doesn't depend on another's result in this one response.`;
var input = readHookInput();
var cwd = input.cwd ?? process.cwd();
var sessionId = input.session_id ?? "unknown";
var cfg = loadConfig(cwd);
try {
  const state = loadState(cwd, sessionId);
  state.turn += 1;
  state.stopBlocks = 0;
  const parts = [];
  if (cfg.reminder.enabled) parts.push(REMINDER);
  if (state.compactRecoveryPending) {
    state.compactRecoveryPending = false;
    const recovery = compactRecoveryContext(cwd);
    if (recovery) parts.push(recovery);
  }
  saveState(cwd, sessionId, state);
  const usd = Number(cfg.budget.usd);
  if (Number.isFinite(usd) && usd > 0) {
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
