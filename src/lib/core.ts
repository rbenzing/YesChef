// Core plumbing shared by every hook, the MCP server, and the statusline.
// Zero runtime dependencies; everything bundles into self-contained dist files.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, appendFileSync, statSync, openSync, readSync, closeSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

// ---------- hook stdin/stdout ----------

export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: any;
  tool_response?: any;
  prompt?: string;
  stop_hook_active?: boolean;
  agent_id?: string;     // set when the hook fires inside a subagent
  agent_type?: string;
  [k: string]: any;
}

export function readHookInput(): HookInput {
  try {
    const raw = readFileSync(0, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/** Emit hook JSON and exit 0. Unknown fields are ignored by Claude Code, so we can be generous. */
export function emit(output: Record<string, any>): never {
  // On Windows, stdout-to-pipe writes are async; process.exit() can truncate a
  // payload larger than the pipe buffer. Force blocking writes so the JSON is
  // fully flushed before exit (no-op where unsupported).
  try { (process.stdout as any)._handle?.setBlocking?.(true); } catch { /* best effort */ }
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

export function emitNothing(): never {
  process.exit(0);
}

// ---------- paths & project identity ----------

export function projectSlug(cwd: string): string {
  const clean = resolve(cwd).replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return clean.slice(-80) || "root";
}

export function yeschefHome(): string {
  return process.env.YESCHEF_HOME || join(homedir(), ".claude", "yeschef");
}

export function stateDir(cwd: string): string {
  return join(yeschefHome(), "state", projectSlug(cwd));
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function overflowDir(cwd: string): string {
  return ensureDir(join(stateDir(cwd), "overflow"));
}

// ---------- config ----------

export type Dial = "off" | "warn" | "block";

export interface YesChefConfig {
  enforcement: { loopGuard: Dial; duplicateReadGuard: Dial; stopGuard: Dial };
  truncation: { enabled: boolean; maxLines: number; maxChars: number; headLines: number; tailLines: number };
  testCompaction: { enabled: boolean };
  failureNudges: { enabled: boolean };
  reminder: { enabled: boolean };
  paralysis: { enabled: boolean; progresslessToolCalls: number };
  budget: { usd: number | null; warnAt: number; wrapUpAt: number };
  notes: { compactAtChars: number };
  loop: { maxCycleSize: number; repeatsToBlock: number; windowSize: number };
  duplicateRead: { ttlMinutes: number; warnOn: number; blockOn: number };
  telemetry: { enabled: boolean };
  pricing: {
    models: Record<string, [number, number]>;  // model-id substring → [inputUSD/MTok, outputUSD/MTok]; longest key wins
    default: [number, number];                  // unknown model → this pair
    // substring → second rate card for a turn whose prompt exceeds overTokens; longest key wins
    longPrompt: Record<string, { overTokens: number; rates: [number, number] }>;
    fastMult: number;                            // fast-mode turns (usage.speed "fast") bill at this multiple of the model's card (2)
    cacheReadMult: number;                       // cache-hit input multiplier (0.1 unless cacheReadMultByModel says otherwise)
    cacheReadMultByModel: Record<string, number>; // substring → cache-hit multiplier override; longest key wins
    cacheWriteMult: number;                      // 5-minute cache-write input multiplier (1.25)
    cacheWrite1hMult: number;                    // 1-hour cache-write input multiplier (2)
  };
}

export const DEFAULTS: YesChefConfig = {
  enforcement: { loopGuard: "block", duplicateReadGuard: "block", stopGuard: "block" },
  truncation: { enabled: true, maxLines: 200, maxChars: 8000, headLines: 80, tailLines: 10 },
  testCompaction: { enabled: true },
  failureNudges: { enabled: true },
  reminder: { enabled: true },
  paralysis: { enabled: true, progresslessToolCalls: 36 },
  budget: { usd: null, warnAt: 0.75, wrapUpAt: 0.9 },
  notes: { compactAtChars: 20000 },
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
      "3-5-haiku": [0.8, 4],        // Haiku 3.5 (claude-3-5-haiku-…), retired (Bedrock/Google Cloud only)
      "haiku-4": [1, 5],            // Haiku 4.5
      haiku: [0.1, 0.5],            // Haiku 5.5, prompts up to 100K tokens (see longPrompt)
      "sonnet-4": [3, 15],          // Sonnet 4.6 / 4.5 / 4
      sonnet: [2, 10],              // Sonnet 5.5 / 5
      "fable-5": [10, 50], "mythos-5": [10, 50],   // 5.1 / 5
      "fable-5-2": [8, 40], "mythos-5-2": [8, 40],
      fable: [8, 40], mythos: [8, 40],             // bare alias → 5.2
      "opus-4-1": [15, 75],         // retired (Bedrock/Google Cloud only)
      "opus-4-2025": [15, 75],      // Opus 4, dated id, retired (Google Cloud only)
      "opus-4": [5, 25],            // Opus 4.8 / 4.7 / 4.6 / 4.5
      "opus-5": [5, 25],            // Opus 5
      "opus-5-5": [4, 20],          // Opus 5.5
      opus: [4, 20],                // bare alias → Opus 5.5
    },
    default: [5, 25],   // unknown model → Opus-tier
    // Haiku 5.5 is priced by prompt length: a request whose prompt (all input tokens,
    // cache reads and writes included) is over 100K pays this card for the whole request.
    // Keyed on the full id: a bare "haiku" key would also catch Haiku 4.5, which has one card.
    longPrompt: { "haiku-5-5": { overTokens: 100_000, rates: [0.5, 2.5] } },
    fastMult: 2,        // Fable/Mythos 5.2, Opus 5.5 / 5 / 4.8; cache multipliers stack on top
    cacheReadMult: 0.1,
    // Exceptions to the 0.1× cache-hit rate. The bare aliases resolve to the current
    // generation, so they carry its rate while older generations fall back to 0.1×.
    cacheReadMultByModel: {
      "fable-5-2": 0.025, "mythos-5-2": 0.025, "fable-5-1": 0.025, "mythos-5-1": 0.025, fable: 0.025, mythos: 0.025,
      "fable-5": 0.1, "mythos-5": 0.1,
      "opus-5-5": 0.05, opus: 0.05,
      "opus-5": 0.1, "opus-4": 0.1,
      "sonnet-5-5": 0.05, sonnet: 0.05,
      "sonnet-5": 0.1, "sonnet-4": 0.1,
    },
    cacheWriteMult: 1.25,
    cacheWrite1hMult: 2,
  },
};

function deepMerge<T>(base: T, over: any): T {
  if (over === null || over === undefined) return base;
  if (typeof base !== "object" || base === null || Array.isArray(base)) return over as T;
  const out: any = { ...base };
  for (const k of Object.keys(over)) {
    out[k] = k in (base as any) ? deepMerge((base as any)[k], over[k]) : over[k];
  }
  return out;
}

export function loadConfig(cwd: string): YesChefConfig {
  let cfg = DEFAULTS;
  for (const p of [join(yeschefHome(), "config.json"), join(cwd, ".yeschef.json")]) {
    try {
      if (existsSync(p)) cfg = deepMerge(cfg, JSON.parse(readFileSync(p, "utf8")));
    } catch {
      /* bad config never breaks a session */
    }
  }
  return cfg;
}

// ---------- session state ----------

export interface SessionState {
  calls: string[];                           // ring buffer of scoped (tool+input) hashes
  reads: Record<string, { count: number; t: number; mtime: number }>;
  failures: Record<string, number>;          // normalized bash cmd -> consecutive failures
  progresslessCalls: number;
  paralysisTripped: boolean;
  stopBlocks: number;
  blocked: { loops: number; dupReads: number };
  compaction: { results: number; savedChars: number };
  brigade: { finished: number };             // subagents that have finished; the running ones are marker files (subagentsRunning)
  lastTestsFailing: boolean;
  turn: number;
  // Set by the PostCompact hook (whose own output cannot carry context — the
  // schema rejects hookEventName "PostCompact"); cleared by the next
  // PostToolUse or UserPromptSubmit hook after it relays the notes re-seed.
  compactRecoveryPending: boolean;
}

const EMPTY_STATE: SessionState = {
  calls: [], reads: {}, failures: {}, progresslessCalls: 0, paralysisTripped: false,
  stopBlocks: 0, blocked: { loops: 0, dupReads: 0 }, compaction: { results: 0, savedChars: 0 },
  brigade: { finished: 0 }, lastTestsFailing: false, turn: 0, compactRecoveryPending: false,
};

export function statePath(cwd: string, sessionId: string): string {
  return join(ensureDir(stateDir(cwd)), `${sessionId.replace(/[^\w-]/g, "")}.json`);
}

export function loadState(cwd: string, sessionId: string): SessionState {
  try {
    // Deep merge so partial nested objects from older schema versions keep their
    // missing subfields (a shallow spread left e.g. blocked.dupReads undefined,
    // and a later += produced NaN that persisted to disk forever).
    const s = deepMerge(structuredClone(EMPTY_STATE), JSON.parse(readFileSync(statePath(cwd, sessionId), "utf8")));
    // legacy migration: calls used to be [{h, t}] objects
    s.calls = (s.calls ?? []).map((c: any) => (typeof c === "string" ? c : c?.h)).filter(Boolean);
    return s;
  } catch {
    return structuredClone(EMPTY_STATE);
  }
}

const READS_RETENTION_MS = 60 * 60000; // > any configurable dup-read TTL
const READS_CAP = 500;

/** Last-writer-wins; hooks for parallel tool calls may interleave. Counters are heuristics, not ledgers. */
export function saveState(cwd: string, sessionId: string, s: SessionState): void {
  try {
    // Prune the read ledger: entries past retention are dead to the TTL-based
    // guard anyway, and unbounded growth makes every hook invocation pay
    // parse+stringify on hundreds of KB after a few thousand reads.
    const keys = Object.keys(s.reads);
    if (keys.length > 0) {
      const now = Date.now();
      for (const k of keys) {
        if (now - s.reads[k]!.t > READS_RETENTION_MS) delete s.reads[k];
      }
      const remaining = Object.keys(s.reads);
      if (remaining.length > READS_CAP) {
        remaining.sort((a, b) => s.reads[a]!.t - s.reads[b]!.t)
          .slice(0, remaining.length - READS_CAP)
          .forEach((k) => delete s.reads[k]);
      }
    }
    const p = statePath(cwd, sessionId);
    const tmp = `${p}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, p);
  } catch {
    /* state loss degrades guards gracefully */
  }
}

// ---------- shared test-run status ----------

/**
 * Project-level "did the last test run fail?" marker. Both test paths write it —
 * the post-tool hook (raw Bash test commands) and the MCP run_tests tool (which
 * runs in the server process and has no session id, so per-session state can't
 * carry this signal). The stop guard reads it with a freshness window so a stale
 * red flag from a long-dead run can't block unrelated sessions forever.
 * A writer that knows its session names it: a red run is that session's unfinished
 * work, and holding another session of the same project to it is a false alarm.
 */
export function setTestStatus(cwd: string, failing: boolean, sessionId?: string): void {
  try {
    writeFileSync(join(ensureDir(stateDir(cwd)), "test-status.json"), JSON.stringify({ failing, t: Date.now(), ...(sessionId ? { session: sessionId } : {}) }));
  } catch { /* marker loss just weakens the stop guard */ }
}

export function getTestStatus(cwd: string, maxAgeMs: number): { failing: boolean; t: number; session?: string } | null {
  try {
    const s = JSON.parse(readFileSync(join(stateDir(cwd), "test-status.json"), "utf8"));
    if (typeof s?.failing !== "boolean" || typeof s?.t !== "number") return null;
    if (Date.now() - s.t > maxAgeMs) return null;
    return s;
  } catch {
    return null;
  }
}

// ---------- delegated work in flight ----------

/** A marker older than this belongs to a subagent that died without a stop event. */
const RUNNING_MAX_AGE_MS = 6 * 3600_000;
const safeId = (id: string): string => id.replace(/[^\w-]/g, "");
const runningDir = (cwd: string): string => join(stateDir(cwd), "running");

/**
 * One marker file per running subagent, written at SubagentStart and removed at
 * SubagentStop. A file per agent needs no read-modify-write, so hooks running in
 * parallel cannot lose or resurrect it the way they can a counter in the session state.
 */
export function markSubagent(cwd: string, sessionId: string, agentId: string, running: boolean): void {
  try {
    const name = `${safeId(sessionId)}.${safeId(agentId)}`;
    if (running) writeFileSync(join(ensureDir(runningDir(cwd)), name), "");
    else unlinkSync(join(runningDir(cwd), name));
  } catch { /* a lost marker only costs the stop guard its patience */ }
}

/** How many of this session's subagents are still running. */
export function subagentsRunning(cwd: string, sessionId: string): number {
  let n = 0;
  try {
    const dir = runningDir(cwd);
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(`${safeId(sessionId)}.`)) continue;
      if (Date.now() - statSync(join(dir, f)).mtimeMs > RUNNING_MAX_AGE_MS) { try { unlinkSync(join(dir, f)); } catch { /* gone already */ } continue; }
      n++;
    }
  } catch { /* none were ever started */ }
  return n;
}

// ---------- shared file-walk exclusions ----------

/** One ignore set for every tree walker (batch_digest, folder_desc) — these drifted when defined per-file. */
export const WALK_IGNORE = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "target", ".next", ".nuxt",
  "__pycache__", ".venv", "venv", ".tox", ".pytest_cache", ".mypy_cache", "coverage",
  ".idea", ".vscode", "bin", "obj", ".gradle", ".terraform", "vendor", ".yeschef",
]);

/** Dot-directories that ARE worth walking despite the leading dot. */
export const WALK_DOT_ALLOW = new Set([".github", ".claude", ".claude-plugin"]);

// ---------- telemetry ----------

/** The project's telemetry log: one JSON event per line. */
export function telemetryLogPath(cwd: string): string {
  return join(yeschefHome(), "logs", `${projectSlug(cwd)}.jsonl`);
}

export function logEvent(cwd: string, sessionId: string, event: string, data: Record<string, any> = {}): void {
  try {
    ensureDir(join(yeschefHome(), "logs"));
    const line = JSON.stringify({ ts: new Date().toISOString(), session: sessionId, event, ...data });
    appendFileSync(telemetryLogPath(cwd), line + "\n");
  } catch {
    /* telemetry must never break the session */
  }
}

// ---------- hashing ----------

/**
 * Guard scope for the loop/dup-read ledgers: one per context, so a subagent's
 * FIRST read of a file does not count as the parent's third (observed live:
 * fresh subagents warned and denied with "already in context").
 * A tool call made inside a subagent arrives with the parent's session_id AND
 * the parent's transcript_path (seen on Claude Code 2.1.346), so neither tells
 * contexts apart. `agent_id` does: it names the subagent, and the main
 * conversation's calls carry none, so those are keyed by the transcript.
 */
export function contextScope(input: Pick<HookInput, "agent_id" | "transcript_path">): string {
  return createHash("md5").update(input.agent_id || input.transcript_path || "").digest("hex").slice(0, 8);
}

export function hashCall(toolName: string, toolInput: any): string {
  return createHash("md5").update(toolName + "\u0000" + JSON.stringify(toolInput ?? {})).digest("hex");
}

// ---------- transcript usage (estimated budget) ----------

export interface TokenBuckets {
  inTok: number;        // uncached input tokens (billed 1×)
  cacheRead: number;    // cache-hit tokens (billed 0.1× base input unless the model has its own rate)
  cacheWrite: number;   // ALL cache-write tokens, both TTLs
  cacheWrite1h?: number; // of which 1-hour-TTL writes, billed 2× instead of 1.25×; absent in pre-existing telemetry
  out: number;          // output tokens
}

export interface UsageSnapshot {
  contextTokens: number;   // last turn's input+cache tokens ≈ live context window size
  buckets: TokenBuckets;   // summed across the read window — for cache-aware cost
  model: string | null;
}

export interface ModelUsage extends TokenBuckets {
  turns: number;           // usage-bearing turns attributed to this model
}

/**
 * BouzeCode's headline metric counts tokens consumed by the TOP-TIER model, so
 * YesChef adopts the same yardstick. Sonnet and Haiku are the delegated tiers;
 * anything unrecognised counts as top-tier, so an unclassified model can never
 * flatter the number.
 */
export function isTopTierModel(model: string | null | undefined): boolean {
  const m = (model ?? "").toLowerCase();
  if (!m) return true;
  return !/haiku|sonnet/.test(m);
}

/**
 * Tokens processed, split on the two levers that are easy to confuse:
 *   - tier   (top vs cheap)  — DELEGATION. The only thing that moves BouzeCode's metric.
 *   - thread (main vs side)  — ISOLATION. Kills the quadratic tail, so it moves COST,
 *                              but a subagent on the frontier model is still top-tier.
 */
export interface TierTokens {
  topMain: number;
  topSide: number;
  cheapMain: number;
  cheapSide: number;
}
const emptyTiers = (): TierTokens => ({ topMain: 0, topSide: 0, cheapMain: 0, cheapSide: 0 });

// $/MTok prices and cache multipliers live in config (YesChefConfig.pricing,
// overridable via ~/.claude/yeschef/config.json or <cwd>/.yeschef.json); the
// cost functions default to DEFAULTS.pricing so callers without a config still work.
export type Pricing = YesChefConfig["pricing"];

/** Match a model id against substring keys, longest key first so "sonnet-5" beats "sonnet". */
function matchBySubstring<T>(model: string | null, table: Record<string, T>): T | undefined {
  const m = (model ?? "").toLowerCase();
  for (const key of Object.keys(table).sort((a, b) => b.length - a.length)) {
    if (m.includes(key)) return table[key];
  }
  return undefined;
}

/** A request's prompt size: all input tokens, cache reads and cache writes included. */
export const promptTokens = (u: any): number =>
  (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);

// Marks billedModel appends to a model id; priceFor reads them back.
const LONG_PROMPT_MARK = " (long prompt)";
const FAST_MARK = " (fast)";

/**
 * The rate card ONE turn bills on, as a model id: the turn's own model, marked when
 * its usage block selects a card other than the standard one — a long prompt on a
 * model priced by prompt length, or fast mode. The API prices each request on its
 * own, so the card is chosen per turn; a marked id is accumulated and reported as
 * its own row, which also shows when scouts have grown past the cheap card.
 */
export function billedModel(model: string, u: any, pricing: Pricing = DEFAULTS.pricing): string {
  const long = matchBySubstring(model, pricing.longPrompt);
  return model
    + (long && promptTokens(u) > long.overTokens ? LONG_PROMPT_MARK : "")
    + (u.speed === "fast" ? FAST_MARK : "");
}

export function priceFor(model: string | null, pricing: Pricing = DEFAULTS.pricing): { in: number; out: number } {
  const m = model ?? "";
  const long = m.includes(LONG_PROMPT_MARK) ? matchBySubstring(m, pricing.longPrompt) : undefined;
  const [inP, outP] = long?.rates ?? matchBySubstring(m, pricing.models) ?? pricing.default;
  const mult = m.includes(FAST_MARK) ? pricing.fastMult : 1;
  return { in: inP * mult, out: outP * mult };
}

/** Cache-hit multiplier: 0.1× of base input unless the model has its own (Fable/Mythos 5.1+ 0.025×, Opus/Sonnet 5.5 0.05×). */
export function cacheReadMultFor(model: string | null, pricing: Pricing = DEFAULTS.pricing): number {
  return matchBySubstring(model, pricing.cacheReadMultByModel ?? {}) ?? pricing.cacheReadMult;
}

/** Cache-aware cost of a token bucket at a model's rates. Estimate only, not billing data. */
export function costOfBuckets(b: TokenBuckets, model: string | null, pricing: Pricing = DEFAULTS.pricing): number {
  const { in: rIn, out: rOut } = priceFor(model, pricing);
  const write1h = Math.min(b.cacheWrite1h ?? 0, b.cacheWrite);
  const write5m = b.cacheWrite - write1h;
  return (
    b.inTok * rIn +
    b.cacheRead * rIn * cacheReadMultFor(model, pricing) +
    write5m * rIn * pricing.cacheWriteMult +
    write1h * rIn * (pricing.cacheWrite1hMult ?? pricing.cacheWriteMult) +
    b.out * rOut
  ) / 1e6;
}

const emptyBuckets = (): TokenBuckets => ({ inTok: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, out: 0 });
function addUsage(b: TokenBuckets, u: any): void {
  b.inTok += u.input_tokens ?? 0;
  b.cacheRead += u.cache_read_input_tokens ?? 0;
  b.cacheWrite += u.cache_creation_input_tokens ?? 0;
  // Claude Code reports the TTL split under cache_creation; 1-hour writes bill at 2×, not 1.25×.
  b.cacheWrite1h = (b.cacheWrite1h ?? 0) + (u.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  b.out += u.output_tokens ?? 0;
}

/**
 * The usage-bearing turns in transcript lines, ONE per API response. Claude Code
 * writes a line per content block (thinking, text, each tool call), and every line
 * of one response repeats that response's message id and usage — counting lines
 * would bill a response once per block. The last line of an id wins; a line
 * without an id is its own turn. Unparseable lines (a tail read can start
 * mid-line) are skipped.
 */
function usageTurns(lines: string[]): Array<{ obj: any; u: any }> {
  const turns: Array<{ obj: any; u: any }> = [];
  const indexById = new Map<string, number>();
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    try {
      const obj = JSON.parse(line);
      const u = obj?.message?.usage ?? obj?.usage;
      if (!u || typeof u !== "object") continue;
      const id = obj?.message?.id;
      const at = typeof id === "string" ? indexById.get(id) : undefined;
      if (at !== undefined) { turns[at] = { obj, u }; continue; }
      if (typeof id === "string") indexById.set(id, turns.length);
      turns.push({ obj, u });
    } catch { /* partial or non-JSON line */ }
  }
  return turns;
}

const USAGE_TAIL_BYTES = 262144;

/**
 * Read only the tail of the transcript JSONL and pull the most recent usage block.
 * Estimates only: `model` is the LAST turn's billed model (see billedModel), and the
 * whole tail is priced at it.
 */
export function readUsage(transcriptPath: string | undefined, pricing: Pricing = DEFAULTS.pricing): UsageSnapshot | null {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let fd = -1;
  try {
    const size = statSync(transcriptPath).size;
    // Read at most the last USAGE_TAIL_BYTES bytes instead of the whole file —
    // transcripts grow unbounded and this runs on every prompt when a budget is set.
    const start = Math.max(0, size - USAGE_TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(transcriptPath, "r");
    let read = 0;
    while (read < len) {
      const n = readSync(fd, buf, read, len - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const turns = usageTurns(buf.toString("utf8", 0, read).split("\n"));
    if (turns.length === 0) return null;
    const buckets = emptyBuckets();
    let model: string | null = null;
    let contextTokens = 0;
    for (const { obj, u } of turns) {
      addUsage(buckets, u);                 // sum across the tail window (each response is billed separately)
      const turnModel = obj?.message?.model;
      if (turnModel) model = billedModel(turnModel, u, pricing);
      contextTokens = promptTokens(u);
    }
    return { contextTokens, buckets, model };
  } catch {
    return null;
  } finally {
    if (fd >= 0) { try { closeSync(fd); } catch { /* already gone */ } }
  }
}

/** Cache-aware cost of a tail snapshot. Estimate only, not billing data. */
export function estimateCostUSD(u: UsageSnapshot, pricing: Pricing = DEFAULTS.pricing): number {
  return costOfBuckets(u.buckets, u.model, pricing);
}

/** Accumulate every usage-bearing turn in a JSONL file into `models`, grouped by model. */
function scanUsageInto(
  filePath: string,
  models: Record<string, ModelUsage>,
  tiers: TierTokens,
  fromSubagentFile: boolean,
  pricing: Pricing,
): { seen: boolean; contextTokensLast: number | null } {
  let contextTokensLast: number | null = null;
  const turns = usageTurns(readFileSync(filePath, "utf8").split("\n"));
  for (const { obj, u } of turns) {
    const model = billedModel(obj?.message?.model ?? obj?.model ?? "unknown", u, pricing);
    const mu = models[model] ?? (models[model] = { ...emptyBuckets(), turns: 0 });
    addUsage(mu, u);
    mu.turns++;
    const tok = promptTokens(u) + (u.output_tokens ?? 0);
    // Subagent turns carry isSidechain; the file's origin is the fallback.
    const side = obj?.isSidechain === true || fromSubagentFile;
    if (isTopTierModel(model)) {
      if (side) tiers.topSide += tok; else tiers.topMain += tok;
    } else {
      if (side) tiers.cheapSide += tok; else tiers.cheapMain += tok;
    }
    contextTokensLast = promptTokens(u);
  }
  return { seen: turns.length > 0, contextTokensLast };
}

/** Usage of ONE transcript file by billed model, without its subagents. */
export function readUsageOfFile(filePath: string, pricing: Pricing = DEFAULTS.pricing): { models: Record<string, ModelUsage> } {
  const models: Record<string, ModelUsage> = {};
  scanUsageInto(filePath, models, emptyTiers(), false, pricing);
  return { models };
}

/**
 * Group every usage-bearing turn by model — for the per-model cost breakdown in
 * /yeschef:report. Scans the main transcript AND its subagent transcripts, which
 * Claude Code writes to a sibling `<transcript>/subagents/*.jsonl` directory (brigade
 * turns don't appear in the main file — that's where scout/line-cook/expeditor cost
 * lives). Runs once per session (SessionEnd), so full reads are fine here, unlike the
 * tail-only readUsage on the hot path. Buckets are summed per turn because each turn
 * is a separately billed API call, under its billed model (see billedModel), so a
 * model can appear once per rate card. contextTokensLast reflects the MAIN
 * transcript's last turn (the live window), ignoring subagents.
 */
export function readUsageByModel(
  transcriptPath: string | undefined,
  pricing: Pricing = DEFAULTS.pricing,
): { models: Record<string, ModelUsage>; contextTokensLast: number | null; tiers: TierTokens } | null {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  try {
    const models: Record<string, ModelUsage> = {};
    const tiers = emptyTiers();
    const main = scanUsageInto(transcriptPath, models, tiers, false, pricing);
    let seen = main.seen;
    const subDir = join(transcriptPath.replace(/\.jsonl$/i, ""), "subagents");
    if (existsSync(subDir)) {
      for (const f of readdirSync(subDir)) {
        if (!f.endsWith(".jsonl")) continue;   // skip .meta.json siblings
        try { if (scanUsageInto(join(subDir, f), models, tiers, true, pricing).seen) seen = true; } catch { /* skip unreadable */ }
      }
    }
    if (!seen) return null;
    return { models, contextTokensLast: main.contextTokensLast, tiers };
  } catch {
    return null;
  }
}

// ---------- shell invocation ----------

export interface ShellInvocation { file: string; args: string[]; verbatim: boolean }

/**
 * Build the argv for running a shell command line, matching child_process.exec's
 * platform behavior. On Windows we invoke `cmd.exe /d /s /c` with the WHOLE
 * command wrapped in one extra quote pair and windowsVerbatimArguments enabled;
 * `/s` then strips exactly that outer pair, so a command that itself starts with
 * a quoted path (e.g. `"C:\Program Files\nodejs\node.exe" script.js`) survives
 * intact instead of losing its leading quote. On POSIX we invoke `/bin/sh -c`
 * with the command passed as a single argument.
 */
export function buildShellCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): ShellInvocation {
  if (platform === "win32") {
    return { file: "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true };
  }
  return { file: "/bin/sh", args: ["-c", command], verbatim: false };
}

/**
 * A Windows path with its drive letter uppercased. A child process inherits its
 * working directory as the exact string it was given, and tools that compare
 * paths as strings break on the case: handed `c:\proj` (what VS Code passes),
 * vitest resolves its own modules under `C:\proj`, loads itself twice and
 * reports "No test suite found". Other paths are returned unchanged.
 */
export function canonicalDrive(path: string): string {
  return /^[a-z]:/.test(path) ? path.charAt(0).toUpperCase() + path.slice(1) : path;
}
