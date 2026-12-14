// The trace digest turns a session's transcripts into counts an agent can act on.
// These fixtures are shaped like Claude Code's transcripts: one JSON line per
// content block, each line of an API response repeating its message id and usage.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTranscript, traceSession, traceTranscript, renderSession, renderAgent, renderFind, renderLine, type SessionTrace } from "../src/lib/trace.js";
import { telemetryLogPath } from "../src/lib/core.js";

const SESSION = "11111111-aaaa-bbbb-cccc-222222222222";
let root: string;        // stands in for ~/.claude
let cwd: string;
let transcript: string;
const saved = { config: process.env.CLAUDE_CONFIG_DIR, home: process.env.YESCHEF_HOME };

const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output });
const assistant = (id: string, model: string, u: any, block: any) => JSON.stringify({ type: "assistant", message: { id, model, role: "assistant", usage: u, content: [block] } });
const toolUse = (id: string, name: string, input: any) => ({ type: "tool_use", id, name, input });
const result = (useId: string, content: any, isError = false) =>
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: useId, content, ...(isError ? { is_error: true } : {}) }] } });
/** A session of one transcript with no subagents, for the cases that need their own file. */
const only = (file: string): SessionTrace => ({ sessionId: "s", file, agents: [traceTranscript(file, { id: "main", type: "chef" })], events: {}, telemetryFile: "" });
/** A transcript whose first turn Claude Code logged a second time, as it does. */
const withCopies = (file: string): string => {
  const read = toolUse("t1", "Read", { file_path: "C:\\proj\\a.ts" });
  writeFileSync(file, [
    assistant("msg_1", "claude-opus-5-5", usage(100, 10), read),
    result("t1", "contents"),
    JSON.stringify({ type: "api-request-blob", message: { role: "assistant", content: [{ type: "text", text: "a copy" }, read] } }),
    JSON.stringify({ type: "api-request-blob", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "contents" }] } }),
    JSON.stringify({ type: "attachment", attachment: { type: "hook_success" } }),
    assistant("msg_2", "claude-opus-5-5", usage(200, 10), { type: "text", text: "DONE" }),
    JSON.stringify({ type: "api-request-blob", message: { role: "assistant", content: [{ type: "text", text: "a later copy" }] } }),
  ].join("\n") + "\n");
  return file;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yeschef-trace-"));
  cwd = join(root, "work", "My.Project");
  mkdirSync(cwd, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.YESCHEF_HOME = join(root, "yeschef");
  const projectDir = join(root, "claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(projectDir, { recursive: true });
  transcript = join(projectDir, `${SESSION}.jsonl`);

  const big = "x".repeat(9000);
  writeFileSync(transcript, [
    JSON.stringify({ type: "user", message: { role: "user", content: "fix the bug" } }),
    // One API response written as three lines: text, then two tool calls.
    assistant("msg_1", "claude-opus-5-5", usage(1000, 50), { type: "text", text: "Looking." }),
    assistant("msg_1", "claude-opus-5-5", usage(1000, 50), toolUse("t1", "Read", { file_path: "C:\\proj\\src\\app.ts" })),
    assistant("msg_1", "claude-opus-5-5", usage(1000, 50), toolUse("t2", "Grep", { pattern: "TODO" })),
    result("t1", big),
    result("t2", "src/app.ts:3: TODO"),
    assistant("msg_2", "claude-opus-5-5", usage(12_000, 20), toolUse("t3", "Read", { file_path: "C:\\proj\\src\\app.ts" })),   // identical repeat
    result("t3", big),
    assistant("msg_3", "claude-opus-5-5", usage(22_000, 10), toolUse("t4", "Bash", { command: "npm test" })),
    result("t4", "exit 1", true),
    assistant("msg_4", "claude-opus-5-5", usage(23_000, 30), { type: "text", text: "\nDONE: fixed the bug\nTESTS: red" }),
  ].join("\n") + "\n");

  const subDir = join(projectDir, SESSION, "subagents");
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, "agent-abc123.meta.json"), JSON.stringify({ agentType: "yeschef:scout", description: "Map the auth flow" }));
  writeFileSync(join(subDir, "agent-abc123.jsonl"), [
    assistant("msg_s1", "claude-haiku-5-5", usage(150_000, 100), toolUse("s1", "Read", { file_path: "C:\\proj\\src\\auth.ts", offset: 10, limit: 20 })),
    result("s1", [{ type: "text", text: "line a" }, { type: "text", text: "line b" }]),
    assistant("msg_s2", "claude-haiku-5-5", usage(2_000, 40), toolUse("s2", "SubagentHandback", { message: "ANSWER: login lives in auth.ts\nPOINTERS: src/auth.ts:12" })),
    assistant("msg_s3", "claude-haiku-5-5", usage(2_100, 5), { type: "text", text: "Handed back." }),
  ].join("\n") + "\n");

  mkdirSync(join(root, "yeschef", "logs"), { recursive: true });
  writeFileSync(telemetryLogPath(cwd), [
    JSON.stringify({ ts: "t", session: SESSION, event: "compacted" }),
    JSON.stringify({ ts: "t", session: SESSION, event: "compacted" }),
    JSON.stringify({ ts: "t", session: SESSION, event: "stop-blocked" }),
    JSON.stringify({ ts: "t", session: "some-other-session", event: "loop-blocked" }),
  ].join("\n") + "\n");
});

afterEach(() => {
  for (const [key, value] of [["CLAUDE_CONFIG_DIR", saved.config], ["YESCHEF_HOME", saved.home]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

describe("finding a session's transcript", () => {
  it("defaults to the project's most recently written transcript", () => {
    expect(findTranscript(cwd)).toEqual({ path: transcript });
  });
  it("accepts a session id prefix or a full path", () => {
    expect(findTranscript(cwd, "11111111")).toEqual({ path: transcript });
    expect(findTranscript(cwd, transcript)).toEqual({ path: transcript });
  });
  it("says where it looked when there is nothing to read", () => {
    expect(findTranscript(cwd, "nope")).toEqual({ error: expect.stringContaining('no transcript starting with "nope"') });
    expect(findTranscript(join(root, "elsewhere"))).toEqual({ error: expect.stringContaining("Pass session as the full path") });
    expect(findTranscript(cwd, join(root, "missing.jsonl"))).toEqual({ error: expect.stringContaining("no such transcript") });
  });
});

describe("tracing a session", () => {
  it("counts each API response once and prices it at its own model", () => {
    const [main, scout] = traceSession(transcript, cwd).agents;
    expect(main!.responses).toBe(4);                  // msg_1 spans three lines but is one response
    expect(main!.models).toEqual({ "claude-opus-5-5": 4 });
    expect(main!.promptMax).toBe(23_000);
    expect(main!.outTokens).toBe(110);                // 50 + 20 + 10 + 30
    expect(main!.costUSD).toBeCloseTo((58_000 * 4 + 110 * 20) / 1e6);   // Opus 5.5 at $4 / $20
    // The scout's 150K-token prompt bills on Haiku 5.5's long-prompt card, apart from its short turns.
    expect(scout!.models).toEqual({ "claude-haiku-5-5 (long prompt)": 1, "claude-haiku-5-5": 2 });
  });
  it("pairs each call with the size and outcome of its result", () => {
    const main = traceSession(transcript, cwd).agents[0]!;
    expect(main.calls.map((c) => [c.line, c.name, c.resultChars, c.error])).toEqual([
      [3, "Read", 9000, false], [4, "Grep", 18, false], [7, "Read", 9000, false], [9, "Bash", 6, true],
    ]);
  });
  it("names each subagent from the meta file beside its transcript", () => {
    const scout = traceSession(transcript, cwd).agents[1]!;
    expect([scout.id, scout.type, scout.description]).toEqual(["abc123", "yeschef:scout", "Map the auth flow"]);
    expect(scout.calls[0]!.resultChars).toBe(12);     // text blocks of an array result are summed
  });
  // A subagent that hands back through the tool leaves only a closing remark as its
  // last text; the report itself is the tool call's message.
  it("takes a handback message over the closing text as the agent's report", () => {
    const [main, scout] = traceSession(transcript, cwd).agents;
    expect(scout!.final).toEqual({ line: 3, text: "ANSWER: login lives in auth.ts\nPOINTERS: src/auth.ts:12" });
    expect(main!.final!.line).toBe(11);
  });
  it("counts only this session's telemetry events", () => {
    expect(traceSession(transcript, cwd).events).toEqual({ compacted: 2, "stop-blocked": 1 });
  });
  // Claude Code logs a second copy of turns it has already written, as
  // "api-request-blob" lines with no message id. Counting them doubled every call
  // and made each one look like an identical repeat with no result.
  it("counts a call once when the transcript logs its turn a second time", () => {
    const session = only(withCopies(join(root, "blobs.jsonl")));
    const a = session.agents[0]!;
    expect(a.calls.map((c) => [c.line, c.name, c.resultChars])).toEqual([[1, "Read", 8]]);
    expect(a.final).toEqual({ line: 6, text: "DONE" });
    expect(renderAgent(session, "main")).not.toContain("identical calls repeated");
  });
  // Even among conversation lines, a tool_use id is one call.
  it("counts a tool_use id once if a conversation line repeats it", () => {
    const file = join(root, "repeat-id.jsonl");
    const grep = toolUse("g1", "Grep", { pattern: "x" });
    writeFileSync(file, [assistant("m1", "claude-opus-5-5", usage(10, 1), grep), assistant("m1", "claude-opus-5-5", usage(10, 1), grep)].join("\n") + "\n");
    expect(traceTranscript(file, { id: "main", type: "chef" }).calls).toHaveLength(1);
  });
  it("survives a transcript whose last line is still being written", () => {
    const partial = join(root, "partial.jsonl");
    writeFileSync(partial, assistant("m", "claude-opus-5-5", usage(10, 1), toolUse("a", "Glob", { pattern: "*.ts" })) + '\n{"type":"assist');
    expect(traceTranscript(partial, { id: "main", type: "chef" }).calls).toHaveLength(1);
  });
});

describe("rendering the digest", () => {
  it("flags the behaviors worth a look, each with a line to cite", () => {
    const text = renderSession(traceSession(transcript, cwd));
    expect(text).toContain(`session ${SESSION} · 2 agents · 7 API responses`);
    expect(text).toContain("telemetry: compacted 2, stop-blocked 1");
    expect(text).toContain("calls 4 over 3 responses (up to 2 in one): Read 2, Grep 1, Bash 1 · 1 errors (L9)");
    expect(text).toContain("identical calls repeated: Read src/app.ts ×2 (L3)");
    expect(text).toContain("files read more than once: src/app.ts ×2 · whole-file reads over 8.0K chars: 2 (L3, L7)");
    expect(text).toContain("largest results: Read 9.0K chars (L3)");
    expect(text).toContain('final message (L11): 31 chars, 3 lines — "DONE: fixed the bug"');
    expect(text).toContain('abc123 · yeschef:scout · "Map the auth flow"');
    expect(text).toContain("prompt max 150.0K tok");
  });
  it("leaves tool-result contents out", () => {
    expect(renderSession(traceSession(transcript, cwd))).not.toContain("xxxxxxxx");
  });
  it("names the telemetry file, so nobody has to guess it", () => {
    expect(renderSession(traceSession(transcript, cwd))).toContain(`Telemetry events, one short JSON line each: ${telemetryLogPath(cwd)}`);
  });
  it("says so when a session logged no telemetry", () => {
    writeFileSync(telemetryLogPath(cwd), "");
    expect(renderSession(traceSession(transcript, cwd))).toContain("telemetry: no events logged for this session");
  });
  it("lists one agent's calls in order, found by id prefix or agent type", () => {
    const traced = traceSession(transcript, cwd);
    const timeline = renderAgent(traced, "scout");
    expect(timeline).toContain("L1 Read src/auth.ts [10+20] → 12 chars");
    expect(timeline).toContain("L3 SubagentHandback");
    expect(renderAgent(traced, "abc")).toBe(timeline);
    expect(renderAgent(traced, "main")).toContain("L9 Bash npm test → 6 chars ERROR");
  });
  // Eleven edits sent in one response are one round trip; eleven responses with one
  // edit each are eleven. Line numbers alone cannot tell them apart.
  it("numbers each call by the response that made it, so a parallel batch reads as one turn", () => {
    const traced = traceSession(transcript, cwd);
    expect(traced.agents[0]!.calls.map((c) => [c.response, c.name])).toEqual([[1, "Read"], [1, "Grep"], [2, "Read"], [3, "Bash"]]);
    const timeline = renderAgent(traced, "main");
    expect(timeline).toContain("#1 L3 Read src/app.ts");
    expect(timeline).toContain("#1 L4 Grep TODO");
    expect(timeline).toContain("#2 L7 Read src/app.ts");
    expect(timeline).toContain("calls sharing a number went out together");
  });
  it("names the agents it does have when asked for one it does not", () => {
    expect(renderAgent(traceSession(transcript, cwd), "line-cook")).toContain("Agents: main (chef), abc123 (yeschef:scout)");
  });
  it("keeps a long timeline to its head and tail", () => {
    const long = join(root, "long.jsonl");
    writeFileSync(long, Array.from({ length: 200 }, (_, i) => assistant(`m${i}`, "claude-opus-5-5", usage(10, 1), toolUse(`u${i}`, "Grep", { pattern: `p${i}` }))).join("\n") + "\n");
    const timeline = renderAgent(only(long), "main");
    expect(timeline).toContain("… 70 calls omitted …");
    expect(timeline).toContain("L1 Grep p0");
    expect(timeline).toContain("L200 Grep p199");
    expect(timeline).not.toContain("L150 Grep");
  });
});

// A transcript is a poor thing to grep: its text is JSON-escaped, a line can hold a
// whole file, and most turns are logged twice. The search runs over the decoded
// conversation and brings each match back with the words around it.
describe("searching the conversation", () => {
  it("finds a phrase in what was called and returned, with the line to cite", () => {
    const text = renderFind(traceSession(transcript, cwd), "todo");
    expect(text).toContain("2 matches in 2 places");
    expect(text).toContain("main · chef");
    expect(text).toContain("L4 call Grep: pattern: «TODO»");
    expect(text).toContain("L6 result of Grep (L4): src/app.ts:3: «TODO»");
  });
  it("searches every agent, and counts the matches it does not show apart", () => {
    const text = renderFind(traceSession(transcript, cwd), "auth\\.ts");
    expect(text).toContain("abc123 · yeschef:scout");
    expect(text).toContain("L1 call Read: file_path: C:\\proj\\src\\«auth.ts»");
    expect(text).toContain("L3 call SubagentHandback (2 matches): message: ANSWER: login lives in «auth.ts» POINTERS: src/auth.ts:12");
    expect(text).not.toContain("main · chef");
  });
  it("keeps to one agent when one is named", () => {
    const traced = traceSession(transcript, cwd);
    expect(renderFind(traced, "handed", "scout")).toContain("L4 assistant text: «Handed» back.");
    expect(renderFind(traced, "handed", "main")).toContain("no match");
    expect(renderFind(traced, "handed", "line-cook")).toContain("Agents: main (chef), abc123 (yeschef:scout)");
  });
  it("matches the text as it was, not as the file escapes it", () => {
    const file = join(root, "escapes.jsonl");
    writeFileSync(file, [
      assistant("m1", "claude-opus-5-5", usage(10, 1), toolUse("e1", "Bash", { command: "run" })),
      result("e1", 'she said "stop"\nthen call foo( twice'),
    ].join("\n") + "\n");
    expect(renderFind(only(file), '"stop"\\sthen')).toContain('L2 result of Bash (L1): she said «"stop" then» call foo( twice');
    // "foo(" is not a regex, so it is searched for as written.
    expect(renderFind(only(file), "foo(")).toContain("1 match in 1 place");
  });
  it("finds a turn once when the transcript logged it twice", () => {
    const text = renderFind(only(withCopies(join(root, "blobs.jsonl"))), "contents|copy");
    expect(text).toContain("1 match in 1 place");
    expect(text).toContain("L2 result of Read (L1): «contents»");
  });
  it("says how many places it left out", () => {
    const long = join(root, "long.jsonl");
    writeFileSync(long, Array.from({ length: 45 }, (_, i) => assistant(`m${i}`, "claude-opus-5-5", usage(10, 1), toolUse(`u${i}`, "Grep", { pattern: `needle${i}` }))).join("\n") + "\n");
    const text = renderFind(only(long), "needle");
    expect(text).toContain("45 matches in 45 places");
    expect(text).toContain("L30 call Grep");
    expect(text).not.toContain("L31 call Grep");
    expect(text).toContain("… 15 more places not shown");
  });
});

describe("reading one line", () => {
  it("shows a call together with its result", () => {
    const text = renderLine(traceSession(transcript, cwd), "main", 9);
    expect(text).toContain("main · chef · L9");
    expect(text).toContain("── L9 call Bash · 17 chars\ncommand: npm test");
    expect(text).toContain("── L10 error from Bash (L9) · 6 chars\nexit 1");
  });
  it("shows a result with the call it answers", () => {
    expect(renderLine(traceSession(transcript, cwd), "main", 6)).toContain("── L6 result of Grep (L4) · 18 chars\nsrc/app.ts:3: TODO");
  });
  it("shows a subagent's handed-back report as written", () => {
    expect(renderLine(traceSession(transcript, cwd), "scout", 3)).toContain("message: ANSWER: login lives in auth.ts\nPOINTERS: src/auth.ts:12");
  });
  it("cuts a long part to its head and tail, and shows the middle around a phrase on request", () => {
    const file = join(root, "huge.jsonl");
    writeFileSync(file, [
      assistant("m1", "claude-opus-5-5", usage(10, 1), toolUse("h1", "Read", { file_path: "C:\\proj\\big.log" })),
      result("h1", "HEAD" + "a".repeat(20_000) + " the NEEDLE here " + "b".repeat(20_000) + "TAIL"),
    ].join("\n") + "\n");
    const cutText = renderLine(only(file), "main", 2);
    expect(cutText).toContain("HEAD");
    expect(cutText).toContain("TAIL");
    expect(cutText).toContain("30.0K chars omitted");
    expect(cutText).not.toContain("NEEDLE");
    expect(cutText.length).toBeLessThan(10_500);
    const around = renderLine(only(file), "main", 2, "needle");
    expect(around).toContain(" the «NEEDLE» here ");
    expect(around).not.toContain("HEAD");
    expect(around.length).toBeLessThan(3_500);
    expect(renderLine(only(file), "main", 2, "absent")).toContain("(no match of /absent/ in this part)");
  });
  it("points at the nearest conversation lines when the line holds none", () => {
    const session = only(withCopies(join(root, "blobs.jsonl")));
    expect(renderLine(session, "main", 3)).toContain("L3 of main · chef is not a conversation line");
    expect(renderLine(session, "main", 3)).toContain("Nearest: L2 and L6.");
    expect(renderLine(session, "main", 99)).toContain("Nearest: L6.");
    expect(renderLine(session, "nobody", 1)).toContain('no agent matching "nobody"');
  });
});
