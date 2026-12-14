// Behavior digest of one Claude Code session, read from its transcripts: what each
// agent (the main conversation and every subagent) called, how often, how big the
// results were, and what it cost. A transcript line can hold tens of thousands of
// tokens, so reading one to study an agent costs more than the waste being studied;
// this turns a session into a page of counts with line numbers to cite. The raw file
// is a poor thing to search, too: its text is JSON-escaped and most turns are logged
// twice. So the digest also searches the conversation and shows single lines, decoded.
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
  telemetryFile: string;             // the project's telemetry log, where those events are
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

/** A transcript's conversation lines, parsed. Claude Code also logs bookkeeping lines,
 *  and its "api-request-blob" lines carry a second copy of turns already written above.
 *  A line still being written is skipped. */
function* conversation(file: string): Generator<{ line: number; msg: any }> {
  const raws = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < raws.length; i++) {
    if (!raws[i]) continue;
    let obj: any;
    try { obj = JSON.parse(raws[i]!); } catch { continue; }
    if (obj?.type !== undefined && obj.type !== "assistant" && obj.type !== "user") continue;
    yield { line: i + 1, msg: obj?.message };
  }
}

/** One piece of the conversation as an agent would want to read it. */
interface Block {
  line: number;
  kind: "text" | "call" | "result";
  what: string;      // "assistant text", "call Read", "result of Read (L3)"
  text: string;      // decoded: a call's input as "key: value" lines, a result's text
  useId?: string;    // pairs a call with its result
}

function blocks(file: string): Block[] {
  const out: Block[] = [];
  const calls = new Map<string, { name: string; line: number }>();
  for (const { line, msg } of conversation(file)) {
    const who = msg?.role === "assistant" ? "assistant" : "user";
    const content = typeof msg?.content === "string" ? [{ type: "text", text: msg.content }] : msg?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
        out.push({ line, kind: "text", what: `${who} text`, text: b.text });
      } else if (b?.type === "tool_use") {
        const name = String(b.name ?? "?");
        if (typeof b.id === "string") {
          if (calls.has(b.id)) continue;   // one call per tool_use id, however often it is logged
          calls.set(b.id, { name, line });
        }
        const text = Object.entries(b.input ?? {}).map(([key, v]) => `${key}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
        out.push({ line, kind: "call", what: `call ${name}`, text, useId: b.id });
      } else if (b?.type === "tool_result") {
        const call = calls.get(b.tool_use_id);
        const text = typeof b.content === "string" ? b.content
          : Array.isArray(b.content) ? b.content.map((c: any) => (typeof c?.text === "string" ? c.text : `[${c?.type ?? "block"}]`)).join("\n") : "";
        out.push({ line, kind: "result", what: `${b.is_error === true ? "error from" : "result of"} ${call ? `${call.name} (L${call.line})` : "a call not in this transcript"}`, text, useId: b.tool_use_id });
      }
    }
  }
  return out;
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
  for (const { line, msg } of conversation(file)) {
    if (msg?.usage && typeof msg.usage === "object") found.promptMax = Math.max(found.promptMax, promptTokens(msg.usage));
    if (!Array.isArray(msg?.content)) continue;
    let response = 0;
    if (msg.role === "assistant") {
      const known = typeof msg.id === "string" ? responseOf.get(msg.id) : undefined;
      response = known ?? ++responseCount;   // a line without an id is its own response
      if (typeof msg.id === "string") responseOf.set(msg.id, response);
    }
    for (const b of msg.content) {
      if (b?.type === "tool_use") {
        if (typeof b.id === "string" && byUseId.has(b.id)) continue;   // one call per tool_use id, however often it is logged
        const call: ToolCall = { line, response, name: String(b.name ?? "?"), input: b.input ?? {}, resultChars: 0, error: false };
        calls.push(call);
        if (typeof b.id === "string") byUseId.set(b.id, call);
        // A subagent that hands back through the tool puts its report in the call, not in a text block.
        if (call.name === "SubagentHandback" && typeof b.input?.message === "string") found.handback = { line, text: b.input.message };
      } else if (b?.type === "tool_result") {
        const call = byUseId.get(b.tool_use_id);
        if (call) { call.resultChars = resultChars(b.content); call.error = b.is_error === true; }
      } else if (b?.type === "text" && msg.role === "assistant" && typeof b.text === "string" && b.text.trim()) {
        found.text = { line, text: b.text };
      }
    }
  }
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
  const telemetryFile = telemetryLogPath(cwd);
  try {
    for (const line of readFileSync(telemetryFile, "utf8").split("\n")) {
      if (!line.includes(sessionId)) continue;
      try {
        const e = JSON.parse(line);
        if (e.session === sessionId && typeof e.event === "string") events[e.event] = (events[e.event] ?? 0) + 1;
      } catch { /* partial line */ }
    }
  } catch { /* no telemetry for this project */ }
  return { sessionId, file: transcript, agents, events, telemetryFile };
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
  `L<n> is a line number in the agent's transcript: ${s.file} for main, ${join(s.file.replace(/\.jsonl$/i, ""), "subagents", "agent-<id>.jsonl")} for a subagent. ` +
  `Read a line with line:<n> and agent, and search with find, instead of opening the file: its lines are huge, JSON-escaped and mostly logged twice.`;

const who = (a: AgentTrace): string => (a.id === "main" ? "main · chef" : `${a.id} · ${a.type}`);

/** `agent` is "main", an id prefix, or part of an agent type. A string back is the error to show. */
function pickAgent(s: SessionTrace, agent: string): AgentTrace | string {
  const needle = agent.toLowerCase();
  return s.agents.find((x) => x.id.toLowerCase().startsWith(needle)) ?? s.agents.find((x) => x.type.toLowerCase().includes(needle))
    ?? `error: no agent matching "${agent}" in session ${s.sessionId}. Agents: ${s.agents.map((x) => `${x.id} (${x.type})`).join(", ")}`;
}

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
    `Telemetry events, one short JSON line each: ${s.telemetryFile}`,
  ].join("\n");
}

/** One agent's calls in order. */
export function renderAgent(s: SessionTrace, agent: string): string {
  const a = pickAgent(s, agent);
  if (typeof a === "string") return a;
  const row = (c: ToolCall) => `#${c.response} L${c.line} ${c.name} ${target(c)} → ${c.resultChars ? `${k(c.resultChars)} chars` : "no result recorded"}${c.error ? " ERROR" : ""}`;
  const over = a.calls.length > TIMELINE_HEAD + TIMELINE_TAIL;
  const rows = over
    ? [...a.calls.slice(0, TIMELINE_HEAD).map(row), `… ${a.calls.length - TIMELINE_HEAD - TIMELINE_TAIL} calls omitted …`, ...a.calls.slice(-TIMELINE_TAIL).map(row)]
    : a.calls.map(row);
  return [...describe(a), "timeline (#n is the API response; calls sharing a number went out together in one round trip):", ...rows, fileNote(s)].join("\n");
}

// ---------- searching and reading the conversation ----------

const FIND_AROUND = 100;     // characters of context either side of a match in a session-wide search
const FIND_ROWS = 30;
const LINE_AROUND = 1500;    // wider inside one line, where the search is a way to page through it
const LINE_MATCHES = 3;
const LINE_HEAD = 8000;
const LINE_TAIL = 2000;

/** A pattern that is not a valid regex is searched for as the text it is. */
function matcher(pattern: string): RegExp {
  try { return new RegExp(pattern, "gi"); } catch { return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"); }
}

/** Every match of `re` in `text`, the first `max` shown with `around` characters either side.
 *  A match inside the window already shown is counted but not shown again. */
function excerpts(text: string, re: RegExp, around: number, max: number): { shown: string[]; total: number } {
  const shown: string[] = [];
  let total = 0, shownTo = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (!m[0]) { re.lastIndex++; continue; }   // an empty match has nothing to show
    total++;
    if (shown.length >= max || m.index < shownTo) continue;
    const from = Math.max(0, m.index - around);
    shownTo = Math.min(text.length, m.index + m[0].length + around);
    shown.push(`${from > 0 ? "…" : ""}${text.slice(from, m.index)}«${m[0]}»${text.slice(m.index + m[0].length, shownTo)}${shownTo < text.length ? "…" : ""}`);
  }
  return { shown, total };
}

/** Where a text or regex occurs in what the session's agents said, called and got back. */
export function renderFind(s: SessionTrace, pattern: string, agent?: string): string {
  let scope = s.agents;
  if (agent) {
    const a = pickAgent(s, agent);
    if (typeof a === "string") return a;
    scope = [a];
  }
  const re = matcher(pattern);
  const out: string[] = [];
  let matches = 0, places = 0;
  for (const a of scope) {
    const rows: string[] = [];
    for (const b of blocks(a.file)) {
      const { shown, total } = excerpts(b.text, re, FIND_AROUND, 1);
      if (!total) continue;
      matches += total;
      if (++places <= FIND_ROWS) rows.push(`  L${b.line} ${b.what}${total > 1 ? ` (${total} matches)` : ""}: ${shown[0]!.replace(/\s+/g, " ")}`);
    }
    if (rows.length) out.push(who(a), ...rows);
  }
  const where = agent ? who(scope[0]!) : `session ${s.sessionId}`;
  if (!places) return `find /${pattern}/ in ${where}: no match in what was said, called or returned (case ignored).`;
  return [
    `find /${pattern}/ in ${where}: ${matches} match${matches === 1 ? "" : "es"} in ${places} place${places === 1 ? "" : "s"} («» marks the match)`,
    ...out,
    ...(places > FIND_ROWS ? [`… ${places - FIND_ROWS} more places not shown: narrow the pattern${agent ? "" : " or pass agent"}.`] : []),
    `Pass agent and line to read one of these lines.`,
  ].join("\n");
}

/** What one transcript line holds, decoded. A call comes with its result; with `find`, each part is shown around its matches. */
export function renderLine(s: SessionTrace, agent: string, line: number, find?: string): string {
  const a = pickAgent(s, agent);
  if (typeof a === "string") return a;
  const all = blocks(a.file);
  const here = all.filter((b) => b.line === line);
  if (!here.length) {
    const before = all.filter((b) => b.line < line).pop()?.line;
    const after = all.find((b) => b.line > line)?.line;
    const near = [before, after].filter((n) => n !== undefined).map((n) => `L${n}`).join(" and ");
    return `error: L${line} of ${who(a)} is not a conversation line (bookkeeping, a logged copy, or past the end).${near ? ` Nearest: ${near}.` : " This transcript holds no conversation."}`;
  }
  // A call's result is what the reader came for, wherever it was logged.
  const parts = here.flatMap((b) => {
    const answer = b.kind === "call" && b.useId ? all.find((r) => r.kind === "result" && r.useId === b.useId && r.line !== line) : undefined;
    return answer ? [b, answer] : [b];
  });
  const re = find ? matcher(find) : null;
  const out = [`${who(a)} · L${line}`];
  for (const b of parts) {
    out.push(`── L${b.line} ${b.what} · ${k(b.text.length)} chars`);
    if (re) {
      const { shown, total } = excerpts(b.text, re, LINE_AROUND, LINE_MATCHES);
      out.push(total ? shown.join("\n⋯\n") + (total > shown.length ? `\n(${total} matches of /${find}/ in this part)` : "") : `(no match of /${find}/ in this part)`);
    } else if (b.text.length > LINE_HEAD + LINE_TAIL) {
      out.push(`${b.text.slice(0, LINE_HEAD)}\n… ${k(b.text.length - LINE_HEAD - LINE_TAIL)} chars omitted: pass find with a phrase to see the part around it …\n${b.text.slice(-LINE_TAIL)}`);
    } else {
      out.push(b.text);
    }
  }
  return out.join("\n");
}
