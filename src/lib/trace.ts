// Behavior digest of one Claude Code session, read from its transcripts: what each
// agent (the main conversation and every subagent) called, how often, how big the
// results were, and what it cost. A transcript line can hold tens of thousands of
// tokens, so reading one to study an agent costs more than the waste being studied;
// this turns a session into a page of counts with line numbers to cite.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DEFAULTS, costOfBuckets, hashCall, promptTokens, readUsageOfFile, telemetryLogPath, type Pricing } from "./core.js";

export interface ToolCall {
  line: number;          // 1-based line of the tool_use block in the transcript
  response: number;      // ordinal of the API response that made it; calls sharing one were sent together
  name: string;
  input: any;
  resultChars: number;   // size of the tool result's text; 0 when none was recorded
  error: boolean;
}

export interface AgentTrace {
  id: string;            // "main", or the subagent id from agent-<id>.jsonl
  type: string;          // "chef" for the main conversation, else the agent type
  description: string;   // the brief's short description; "" for the main conversation
  file: string;
  models: Record<string, number>;   // billed model → API responses
  responses: number;
  promptMax: number;     // largest prompt of any response, in tokens
  outTokens: number;
  costUSD: number;
  calls: ToolCall[];
  final: { line: number; text: string } | null;   // the report: a SubagentHandback message, else the last assistant text
}

export interface SessionTrace {
  sessionId: string;
  file: string;
  agents: AgentTrace[];              // main first, then subagents in start order
  events: Record<string, number>;    // YesChef telemetry events logged for this session
}

// ---------- locating transcripts ----------

/** Claude Code keeps a project's transcripts under ~/.claude/projects/<cwd with every non-alphanumeric as "-">. */
function claudeProjectDir(cwd: string): { dir: string | null; expected: string } {
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  const name = cwd.replace(/[^A-Za-z0-9]/g, "-");
  const expected = join(root, name);
  if (existsSync(expected)) return { dir: expected, expected };
  // The folder keeps the case the session was started with (c--GIT vs C--GIT).
  try {
    const hit = readdirSync(root).find((d) => d.toLowerCase() === name.toLowerCase());
    return { dir: hit ? join(root, hit) : null, expected };
  } catch {
    return { dir: null, expected };
  }
}

/** A session's main transcript: by full path, by id or id prefix, or the project's most recently written one. */
export function findTranscript(cwd: string, session?: string): { path: string } | { error: string } {
  if (session && /\.jsonl$/i.test(session)) {
    return existsSync(session) ? { path: session } : { error: `no such transcript: ${session}` };
  }
  const { dir, expected } = claudeProjectDir(cwd);
  if (!dir) return { error: `no Claude Code transcripts for this project (looked in ${expected}). Pass session as the full path of a .jsonl transcript.` };
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  if (session) {
    const hit = files.find((f) => f.startsWith(session));
    return hit ? { path: join(dir, hit) } : { error: `no transcript starting with "${session}" in ${dir}` };
  }
  let newest: { path: string; mtime: number } | null = null;
  for (const f of files) {
    const path = join(dir, f);
    const mtime = statSync(path).mtimeMs;
    if (!newest || mtime > newest.mtime) newest = { path, mtime };
  }
  return newest ? { path: newest.path } : { error: `no transcripts in ${dir}` };
}

// ---------- reading ----------

function resultChars(content: any): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) return content.reduce((n, b) => n + (typeof b?.text === "string" ? b.text.length : 0), 0);
  return 0;
}

export function traceTranscript(
  file: string,
  who: { id: string; type: string; description?: string },
  pricing: Pricing = DEFAULTS.pricing,
): AgentTrace {
  const calls: ToolCall[] = [];
  const byUseId = new Map<string, ToolCall>();
  const found: { text: AgentTrace["final"]; handback: AgentTrace["final"]; promptMax: number } = { text: null, handback: null, promptMax: 0 };
  // A response is written as several lines sharing one message id. Numbering them
  // tells a batch of parallel calls (one round trip) from a run of separate turns.
  const responseOf = new Map<string, number>();
  let responseCount = 0;
  readFileSync(file, "utf8").split("\n").forEach((raw, i) => {
    if (!raw) return;
    let obj: any;
    try { obj = JSON.parse(raw); } catch { return; }   // a line still being written
    // Only conversation lines count. Claude Code also logs bookkeeping lines, and its
    // "api-request-blob" lines carry a second copy of turns already written above.
    if (obj?.type !== undefined && obj.type !== "assistant" && obj.type !== "user") return;
    const msg = obj?.message;
    if (msg?.usage && typeof msg.usage === "object") found.promptMax = Math.max(found.promptMax, promptTokens(msg.usage));
    if (!Array.isArray(msg?.content)) return;
    let response = 0;
    if (msg.role === "assistant") {
      const known = typeof msg.id === "string" ? responseOf.get(msg.id) : undefined;
      response = known ?? ++responseCount;   // a line without an id is its own response
      if (typeof msg.id === "string") responseOf.set(msg.id, response);
    }
    for (const b of msg.content) {
      if (b?.type === "tool_use") {
        if (typeof b.id === "string" && byUseId.has(b.id)) continue;   // one call per tool_use id, however often it is logged
        const call: ToolCall = { line: i + 1, response, name: String(b.name ?? "?"), input: b.input ?? {}, resultChars: 0, error: false };
        calls.push(call);
        if (typeof b.id === "string") byUseId.set(b.id, call);
        // A subagent that hands back through the tool puts its report in the call, not in a text block.
        if (call.name === "SubagentHandback" && typeof b.input?.message === "string") found.handback = { line: i + 1, text: b.input.message };
      } else if (b?.type === "tool_result") {
        const call = byUseId.get(b.tool_use_id);
        if (call) { call.resultChars = resultChars(b.content); call.error = b.is_error === true; }
      } else if (b?.type === "text" && msg.role === "assistant" && typeof b.text === "string" && b.text.trim()) {
        found.text = { line: i + 1, text: b.text };
      }
    }
  });
  const usage = readUsageOfFile(file, pricing);
  const models: Record<string, number> = {};
  let responses = 0, outTokens = 0, costUSD = 0;
  for (const [model, mu] of Object.entries(usage.models)) {
    models[model] = mu.turns;
    responses += mu.turns;
    outTokens += mu.out;
    costUSD += costOfBuckets(mu, model, pricing);
  }
  return {
    id: who.id, type: who.type, description: who.description ?? "", file,
    models, responses, promptMax: found.promptMax, outTokens, costUSD, calls,
    final: found.handback ?? found.text,
  };
}

export function traceSession(transcript: string, cwd: string, pricing: Pricing = DEFAULTS.pricing): SessionTrace {
  const sessionId = basename(transcript).replace(/\.jsonl$/i, "");
  const agents = [traceTranscript(transcript, { id: "main", type: "chef" }, pricing)];
  const subDir = join(transcript.replace(/\.jsonl$/i, ""), "subagents");
  if (existsSync(subDir)) {
    const subs: Array<{ trace: AgentTrace; born: number }> = [];
    for (const f of readdirSync(subDir)) {
      const id = /^agent-(.+)\.jsonl$/.exec(f)?.[1];
      if (!id) continue;
      const file = join(subDir, f);
      let meta: any = {};
      try { meta = JSON.parse(readFileSync(join(subDir, `agent-${id}.meta.json`), "utf8")); } catch { /* no meta beside it */ }
      try {
        const trace = traceTranscript(file, { id, type: String(meta.agentType ?? "unknown"), description: typeof meta.description === "string" ? meta.description : "" }, pricing);
        subs.push({ trace, born: statSync(file).birthtimeMs });
      } catch { /* unreadable transcript: skip it */ }
    }
    agents.push(...subs.sort((a, b) => a.born - b.born).map((s) => s.trace));
  }
  const events: Record<string, number> = {};
  try {
    for (const line of readFileSync(telemetryLogPath(cwd), "utf8").split("\n")) {
      if (!line.includes(sessionId)) continue;
      try {
        const e = JSON.parse(line);
        if (e.session === sessionId && typeof e.event === "string") events[e.event] = (events[e.event] ?? 0) + 1;
      } catch { /* partial line */ }
    }
  } catch { /* no telemetry for this project */ }
  return { sessionId, file: transcript, agents, events };
}

// ---------- rendering ----------

/** A whole-file Read is only worth flagging when what came back was big. */
const WHOLE_READ_CHARS = 8000;
const MAX_AGENTS = 20;
const TIMELINE_HEAD = 100;
const TIMELINE_TAIL = 30;

const k = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const shortPath = (p: string): string => p.split(/[\\/]/).filter(Boolean).slice(-2).join("/");
const lineList = (lines: number[]): string => lines.slice(0, 4).map((l) => `L${l}`).join(", ") + (lines.length > 4 ? ", …" : "");

/** The one field of a call's input that says what it was aimed at. */
function target(call: ToolCall): string {
  const i = call.input ?? {};
  const path = i.file_path ?? i.notebook_path ?? i.path;
  if (typeof path === "string" && path) {
    const range = i.offset !== undefined || i.limit !== undefined ? ` [${i.offset ?? 1}+${i.limit ?? "…"}]` : "";
    const pattern = typeof i.pattern === "string" ? ` /${cut(i.pattern, 40)}/` : "";
    return `${shortPath(path)}${range}${pattern}`;
  }
  const other = i.pattern ?? i.command ?? i.url ?? i.query ?? i.description ?? i.skill ?? i.prompt;
  if (typeof other === "string" && other) return cut(other.replace(/\s+/g, " ").trim(), 70);
  const json = JSON.stringify(i);
  return json === "{}" ? "" : cut(json, 70);
}

function describe(a: AgentTrace): string[] {
  const models = Object.entries(a.models).map(([m, n]) => `${m} ×${n}`).join(", ") || "no usage recorded";
  const who = a.id === "main" ? "main · chef" : `${a.id} · ${a.type}${a.description ? ` · "${cut(a.description, 50)}"` : ""}`;
  const out = [`${who} · ${models} · prompt max ${k(a.promptMax)} tok · out ${k(a.outTokens)} tok · $${a.costUSD.toFixed(2)}`];

  const counts: Record<string, number> = {};
  for (const c of a.calls) counts[c.name] = (counts[c.name] ?? 0) + 1;
  const byCount = Object.entries(counts).sort((x, y) => y[1] - x[1]);
  const errors = a.calls.filter((c) => c.error);
  const perResponse = new Map<number, number>();
  for (const c of a.calls) perResponse.set(c.response, (perResponse.get(c.response) ?? 0) + 1);
  const batching = perResponse.size ? ` over ${perResponse.size} responses (up to ${Math.max(...perResponse.values())} in one)` : "";
  out.push(`  calls ${a.calls.length}${batching}${byCount.length ? `: ${byCount.slice(0, 8).map(([n, c]) => `${n} ${c}`).join(", ")}${byCount.length > 8 ? ", …" : ""}` : ""}` +
    (errors.length ? ` · ${errors.length} errors (${lineList(errors.map((c) => c.line))})` : ""));

  const groups = new Map<string, ToolCall[]>();
  for (const c of a.calls) {
    const key = hashCall(c.name, c.input);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const repeated = [...groups.values()].filter((g) => g.length > 1).sort((x, y) => y.length - x.length);
  if (repeated.length) {
    out.push(`  identical calls repeated: ${repeated.slice(0, 4).map((g) => `${g[0]!.name} ${target(g[0]!)} ×${g.length} (L${g[0]!.line})`).join(" · ")}` +
      (repeated.length > 4 ? ` · +${repeated.length - 4} more` : ""));
  }

  const reads = a.calls.filter((c) => c.name === "Read" && typeof c.input?.file_path === "string");
  const perFile = new Map<string, number>();
  for (const c of reads) perFile.set(c.input.file_path, (perFile.get(c.input.file_path) ?? 0) + 1);
  const reread = [...perFile.entries()].filter(([, n]) => n > 1).sort((x, y) => y[1] - x[1]);
  const whole = reads.filter((c) => c.input.offset === undefined && c.input.limit === undefined && c.resultChars > WHOLE_READ_CHARS);
  if (reread.length || whole.length) {
    out.push("  " + [
      reread.length ? `files read more than once: ${reread.slice(0, 4).map(([f, n]) => `${shortPath(f)} ×${n}`).join(", ")}${reread.length > 4 ? `, +${reread.length - 4} more` : ""}` : "",
      whole.length ? `whole-file reads over ${k(WHOLE_READ_CHARS)} chars: ${whole.length} (${lineList(whole.map((c) => c.line))})` : "",
    ].filter(Boolean).join(" · "));
  }

  const big = a.calls.filter((c) => c.resultChars > 0).sort((x, y) => y.resultChars - x.resultChars).slice(0, 3);
  if (big.length) out.push(`  largest results: ${big.map((c) => `${c.name} ${k(c.resultChars)} chars (L${c.line})`).join(", ")}`);

  if (a.final) {
    const first = a.final.text.split("\n").find((l) => l.trim()) ?? "";
    out.push(`  final message (L${a.final.line}): ${k(a.final.text.length)} chars, ${a.final.text.split("\n").length} lines — "${cut(first.trim(), 80)}"`);
  }
  return out;
}

const fileNote = (s: SessionTrace): string =>
  `L<n> is a line number in the agent's transcript: ${s.file} for main, ${join(s.file.replace(/\.jsonl$/i, ""), "subagents", "agent-<id>.jsonl")} for a subagent.`;

export function renderSession(s: SessionTrace): string {
  const responses = s.agents.reduce((n, a) => n + a.responses, 0);
  const cost = s.agents.reduce((n, a) => n + a.costUSD, 0);
  const events = Object.entries(s.events).sort((x, y) => y[1] - x[1]).map(([e, n]) => `${e} ${n}`).join(", ");
  const [main, ...subs] = s.agents;
  // Costliest subagents first when there are too many to show.
  const shown = subs.length > MAX_AGENTS - 1 ? [...subs].sort((x, y) => y.costUSD - x.costUSD).slice(0, MAX_AGENTS - 1) : subs;
  return [
    `session ${s.sessionId} · ${s.agents.length} agent${s.agents.length === 1 ? "" : "s"} · ${responses} API responses · est. $${cost.toFixed(2)} (estimate, not billing data)`,
    `telemetry: ${events || "no events logged for this session"}`,
    ...(main ? describe(main) : []),
    ...shown.flatMap(describe),
    ...(shown.length < subs.length ? [`… ${subs.length - shown.length} cheaper subagents not shown`] : []),
    `Pass agent:"<id>" for one agent's call-by-call timeline. ${fileNote(s)}`,
  ].join("\n");
}

/** One agent's calls in order. `agent` is "main", an id prefix, or part of an agent type. */
export function renderAgent(s: SessionTrace, agent: string): string {
  const needle = agent.toLowerCase();
  const a = s.agents.find((x) => x.id.toLowerCase().startsWith(needle)) ?? s.agents.find((x) => x.type.toLowerCase().includes(needle));
  if (!a) return `error: no agent matching "${agent}" in session ${s.sessionId}. Agents: ${s.agents.map((x) => `${x.id} (${x.type})`).join(", ")}`;
  const row = (c: ToolCall) => `#${c.response} L${c.line} ${c.name} ${target(c)} → ${c.resultChars ? `${k(c.resultChars)} chars` : "no result recorded"}${c.error ? " ERROR" : ""}`;
  const over = a.calls.length > TIMELINE_HEAD + TIMELINE_TAIL;
  const rows = over
    ? [...a.calls.slice(0, TIMELINE_HEAD).map(row), `… ${a.calls.length - TIMELINE_HEAD - TIMELINE_TAIL} calls omitted …`, ...a.calls.slice(-TIMELINE_TAIL).map(row)]
    : a.calls.map(row);
  return [...describe(a), "timeline (#n is the API response; calls sharing a number went out together in one round trip):", ...rows, fileNote(s)].join("\n");
}
