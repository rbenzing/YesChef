// End-to-end smoke tests: spawn the BUILT dist bundles exactly as Claude Code
// would (JSON on stdin), assert on their JSON stdout. Run `npm run build` first
// (the verify script does).
import { describe, it, expect, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const DIST = resolve(__dirname, "..", "dist");
let home: string;
let cwd: string;
const SID = "hook-smoke";

function runHook(bundle: string, input: Record<string, any>): any {
  const out = execFileSync(process.execPath, [join(DIST, bundle)], {
    input: JSON.stringify({ session_id: SID, cwd, ...input }),
    env: { ...process.env, YESCHEF_HOME: home },
    encoding: "utf8",
  });
  return out.trim() ? JSON.parse(out) : null;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yeschef-hooks-home-"));
  cwd = mkdtempSync(join(tmpdir(), "yeschef-hooks-cwd-"));
});

// mirrors core.ts projectSlug — the path both state and telemetry are keyed by
function slug(p: string): string {
  return resolve(p).replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(-80);
}
function statePathOf(): string {
  return join(home, "state", slug(cwd), `${SID}.json`);
}
function readState(): any {
  return JSON.parse(readFileSync(statePathOf(), "utf8"));
}
/** Marker files of the subagents the hooks believe are running (see core.ts markSubagent). */
function runningMarkers(): string[] {
  try { return readdirSync(join(home, "state", slug(cwd), "running")); } catch { return []; }
}
/** Seed the SHARED kitchen notes — the same notes-kitchen.md the MCP notes tool writes — with one open plan item. */
function openPlanItem(): void {
  const dir = join(home, "state", slug(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "notes-kitchen.md"), "# Mise en place\n## goal\nship\n## plan\n- [ ] unfinished thing\n## discoveries\n## decisions\n");
}
function runCli(bundle: string): string {
  return execFileSync(process.execPath, [join(DIST, bundle)], {
    env: { ...process.env, YESCHEF_HOME: home, CLAUDE_PROJECT_DIR: cwd },
    encoding: "utf8",
  });
}
/** One Opus 4.8 usage line; uncached input at $5/MTok sets the estimated spend. */
function transcriptWith(contextTokens: number): string {
  const p = join(cwd, "transcript.jsonl");
  writeFileSync(p, JSON.stringify({ message: { model: "claude-opus-4-8", usage: { input_tokens: contextTokens, output_tokens: 0 } } }) + "\n");
  return p;
}

describe("pre-tool guard", () => {
  it("denies the 3rd identical call (loop)", () => {
    const call = { hook_event_name: "PreToolUse", tool_name: "Grep", tool_input: { pattern: "x" } };
    expect(runHook("pre-tool.mjs", call)).toBeNull();
    expect(runHook("pre-tool.mjs", call)).toBeNull();
    const third = runHook("pre-tool.mjs", call);
    expect(third.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(third.hookSpecificOutput.permissionDecisionReason).toContain("LoopWarning");
  });
  it("blocks repeated reads of an unchanged file", () => {
    const fp = join(cwd, "a.txt");
    writeFileSync(fp, "hello");
    const read = { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: fp } };
    const post = { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: fp }, tool_response: "hello" };
    expect(runHook("pre-tool.mjs", read)).toBeNull();   // first read: clean
    runHook("post-tool.mjs", post);                      // recorded
    const second = runHook("pre-tool.mjs", read);        // dup #2 -> warn
    expect(second.hookSpecificOutput.additionalContext).toContain("duplicate read");
    const third = runHook("pre-tool.mjs", read);         // dup #3 -> deny
    expect(third.hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("post-tool compression", () => {
  it("replaces huge bash output via hookSpecificOutput.updatedToolOutput (documented placement)", () => {
    const big = Array.from({ length: 900 }, (_, i) => `build line ${i}`).join("\n");
    const r = runHook("post-tool.mjs", {
      hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "make build" }, tool_response: { stdout: big, stderr: "" },
    });
    expect(r.hookSpecificOutput.updatedToolOutput.stdout).toContain("[yeschef] truncated");
    expect(r.hookSpecificOutput.updatedToolOutput.stdout.length).toBeLessThan(big.length / 3);
    expect(r.updatedToolOutput).toBeUndefined(); // no undocumented top-level duplicate
  });
  // Windows sessions run shell commands through the PowerShell tool, whose result
  // has the same stdout/stderr shape as Bash's.
  it("gives PowerShell output the same truncation as Bash output", () => {
    const big = Array.from({ length: 900 }, (_, i) => `build line ${i}`).join("\n");
    const r = runHook("post-tool.mjs", {
      hook_event_name: "PostToolUse", tool_name: "PowerShell",
      tool_input: { command: "msbuild /t:Build" }, tool_response: { stdout: big, stderr: "", interrupted: false, isImage: false },
    });
    const out = r.hookSpecificOutput.updatedToolOutput;
    expect(out.stdout).toContain("[yeschef] truncated");
    expect(out.stdout.length).toBeLessThan(big.length / 3);
    expect(out.interrupted).toBe(false);   // the rest of the result shape survives the rewrite
  });
  it("compacts a PowerShell test run and records its result for the stop guard", () => {
    const green = "progress line\n".repeat(80) + " Test Files  4 passed (4)\n      Tests  93 passed (93)\n";
    const r = runHook("post-tool.mjs", {
      hook_event_name: "PostToolUse", tool_name: "PowerShell",
      tool_input: { command: "Set-Location -LiteralPath 'C:\\proj'; npx vitest run" },
      tool_response: { stdout: green, stderr: "", interrupted: false, isImage: false },
    });
    expect(r.hookSpecificOutput.updatedToolOutput.stdout).toContain("[yeschef] tests green");
    const status = JSON.parse(readFileSync(join(home, "state", slug(cwd), "test-status.json"), "utf8"));
    expect(status.failing).toBe(false);
  });
  it("nudges after a PowerShell command fails twice at the tool level", () => {
    const call = { hook_event_name: "PostToolUseFailure", tool_name: "PowerShell", tool_input: { command: "npm run build" } };
    expect(runHook("post-tool.mjs", call)).toBeNull();
    expect(JSON.stringify(runHook("post-tool.mjs", call))).toContain("failed twice");
  });
  it("still truncates huge test-command output the compactor does not recognize", () => {
    // Unknown reporter: compactTestOutput returns "unchanged" — the generic
    // size cap must catch it (same fallback run_tests applies in server.ts).
    const big = Array.from({ length: 900 }, (_, i) => `unrecognized reporter line ${i}`).join("\n");
    const r = runHook("post-tool.mjs", {
      hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "npx vitest run --reporter=weird" }, tool_response: { stdout: big, stderr: "", exit_code: 0 },
    });
    expect(r.hookSpecificOutput.updatedToolOutput.stdout).toContain("[yeschef] truncated");
  });
  it("compacts failing pytest output and nudges after repeat failures", () => {
    const fail = "=== FAILURES ===\nAssertionError: boom\n=== 1 failed in 1s ===";
    const call = {
      hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "pytest -q" }, tool_response: { stdout: fail, stderr: "", exit_code: 1 },
    };
    runHook("post-tool.mjs", call);
    const second = runHook("post-tool.mjs", call);
    expect(JSON.stringify(second)).toContain("failed twice");
  });
  it("compacts and classifies stderr-only test output (vitest/jest write results there)", () => {
    const fail = Array.from({ length: 50 }, () => "collecting…").join("\n") +
      "\n=== FAILURES ===\nAssertionError: kaboom\n=== 2 failed in 1s ===";
    const r = runHook("post-tool.mjs", {
      hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "npx vitest run" }, tool_response: { stdout: "", stderr: fail, exit_code: 1 },
    });
    const out = r.hookSpecificOutput.updatedToolOutput;
    expect(out.stdout).toContain("kaboom");   // compacted text carried in stdout
    expect(out.stderr).toBe("");               // nothing survives uncompacted
    const status = JSON.parse(readFileSync(join(home, "state", slug(cwd), "test-status.json"), "utf8"));
    expect(status.failing).toBe(true);         // shared marker fed for the stop guard
  });
  it("treats a negative (crash) exit code as failing, not green", () => {
    runHook("post-tool.mjs", {
      hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "npx vitest run" }, tool_response: { stdout: "12 passed", stderr: "", exit_code: -1073741819 },
    });
    const status = JSON.parse(readFileSync(join(home, "state", slug(cwd), "test-status.json"), "utf8"));
    expect(status.failing).toBe(true);
  });
});

describe("post-compaction recovery", () => {
  // Claude Code's hook-output schema rejects hookEventName "PostCompact", so the
  // compact hook must emit NOTHING and hand the notes re-seed to the next
  // context-bearing hook via state.compactRecoveryPending.
  const seedNotes = () => {
    const dir = join(home, "state", slug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes-kitchen.md"), "# Mise en place\n## goal\nship the feature\n## plan\n- [ ] finish relay\n## discoveries\n## decisions\n");
  };
  it("PostCompact emits nothing (schema-safe) and arms the relay flag", () => {
    seedNotes();
    expect(runHook("compact.mjs", { hook_event_name: "PostCompact" })).toBeNull();
    const s = readState();
    expect(s.compactRecoveryPending).toBe(true);
    expect(s.reads).toEqual({}); // dedup records describe a context that no longer exists
  });
  it("PreCompact also emits nothing", () => {
    seedNotes();
    expect(runHook("compact.mjs", { hook_event_name: "PreCompact" })).toBeNull();
  });
  it("the next post-tool relays the notes re-seed exactly once", () => {
    seedNotes();
    runHook("compact.mjs", { hook_event_name: "PostCompact" });
    const fp = join(cwd, "f.txt");
    writeFileSync(fp, "x");
    const post = { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: fp }, tool_response: "x" };
    const r1 = runHook("post-tool.mjs", post);
    expect(r1.hookSpecificOutput.hookEventName).toBe("PostToolUse"); // a schema-valid carrier
    expect(r1.hookSpecificOutput.additionalContext).toContain("mise en place survives");
    expect(r1.hookSpecificOutput.additionalContext).toContain("ship the feature");
    const r2 = runHook("post-tool.mjs", post);
    expect(JSON.stringify(r2 ?? {})).not.toContain("mise en place survives");
  });
  it("a user prompt also relays it, exactly once", () => {
    seedNotes();
    runHook("compact.mjs", { hook_event_name: "PostCompact" });
    const r1 = runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit" });
    expect(r1.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(r1.hookSpecificOutput.additionalContext).toContain("mise en place survives");
    const r2 = runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit" });
    expect(r2.hookSpecificOutput.additionalContext).not.toContain("mise en place survives");
  });
  // Claude Code fires SessionStart (source "compact") as well as PostCompact. Both
  // used to hand the notes back, so every compaction re-seeded them twice.
  it("re-seeds the notes once after a compaction, whichever of the two events comes first", () => {
    openPlanItem();
    const start = () => runHook("session-start.mjs", { hook_event_name: "SessionStart", source: "compact" }).hookSpecificOutput.additionalContext;
    const prompt = () => runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit" }).hookSpecificOutput.additionalContext;
    expect(start()).toContain("unfinished thing");
    runHook("compact.mjs", { hook_event_name: "PostCompact" });
    expect(readState().compactRecoveryPending).toBe(false);
    expect(prompt()).not.toContain("unfinished thing");
    // the other order
    runHook("compact.mjs", { hook_event_name: "PostCompact" });
    writeFileSync(statePathOf(), JSON.stringify({ ...readState(), reseededAt: 0, compactRecoveryPending: true }));
    expect(start()).toContain("unfinished thing");
    expect(prompt()).not.toContain("unfinished thing");
  });
  it("still relays the notes when a compaction brings no session start", () => {
    openPlanItem();
    runHook("compact.mjs", { hook_event_name: "PostCompact" });
    expect(runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit" }).hookSpecificOutput.additionalContext).toContain("unfinished thing");
    // and a resume is not a compaction: it does not cancel a pending relay
    runHook("compact.mjs", { hook_event_name: "PostCompact" });
    runHook("session-start.mjs", { hook_event_name: "SessionStart", source: "resume" });
    expect(readState().compactRecoveryPending).toBe(true);
  });
  it("PostCompact with no notes does not arm the relay", () => {
    expect(runHook("compact.mjs", { hook_event_name: "PostCompact" })).toBeNull();
    expect(readState().compactRecoveryPending).toBe(false);
  });
});

describe("stop guard", () => {
  // The guard must read the shared notes, not a per-session file, or it never
  // sees the plan the model actually keeps.
  it("blocks a stop once while plan items are open; the stop that follows passes", () => {
    openPlanItem();
    const r1 = runHook("stop.mjs", { hook_event_name: "Stop" });
    expect(r1.decision).toBe("block");
    expect(r1.reason).toContain("unfinished thing");
    // Claude Code marks the stop that follows a block; the plan is still open, and it passes.
    expect(runHook("stop.mjs", { hook_event_name: "Stop", stop_hook_active: true })).toBeNull();
    // The next unmarked stop is a new one, and is judged again.
    expect(runHook("stop.mjs", { hook_event_name: "Stop" }).decision).toBe("block");
  });
  // Without the mark every stop would be blocked, forcing the session on unattended.
  it("gives way after two blocks if stop_hook_active never arrives", () => {
    openPlanItem();
    expect(runHook("stop.mjs", { hook_event_name: "Stop" }).decision).toBe("block");
    expect(runHook("stop.mjs", { hook_event_name: "Stop" }).decision).toBe("block");
    expect(runHook("stop.mjs", { hook_event_name: "Stop" })).toBeNull();
  });
  it("never blocks when stop_hook_active is set", () => {
    expect(runHook("stop.mjs", { hook_event_name: "Stop", stop_hook_active: true })).toBeNull();
  });
  // A chef who stops while cooks are at work is waiting for them. 76% of the stop
  // blocks in the field were issued in exactly that state, each one a forced turn.
  it("lets the chef wait while a subagent is running, and judges the stop once all have finished", () => {
    openPlanItem();
    const start = (id: string) => runHook("subagent.mjs", { hook_event_name: "SubagentStart", agent_type: "yeschef:line-cook", agent_id: id });
    const stop = (id: string) => runHook("subagent.mjs", { hook_event_name: "SubagentStop", agent_type: "yeschef:line-cook", agent_id: id });
    start("agent-a1"); start("agent-b2");
    expect(runHook("stop.mjs", { hook_event_name: "Stop" })).toBeNull();
    stop("agent-a1");
    expect(runHook("stop.mjs", { hook_event_name: "Stop" })).toBeNull();   // b2 is still cooking
    stop("agent-b2");
    expect(runHook("stop.mjs", { hook_event_name: "Stop" }).decision).toBe("block");
  });
  it("does not wait on another session's subagent, or on one that died long ago", () => {
    openPlanItem();
    const dir = join(home, "state", slug(cwd), "running");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "some-other-session.agent-x"), "");
    writeFileSync(join(dir, `${SID}.agent-dead`), "");
    const longAgo = new Date(Date.now() - 7 * 3600_000);
    utimesSync(join(dir, `${SID}.agent-dead`), longAgo, longAgo);
    expect(runHook("stop.mjs", { hook_event_name: "Stop" }).decision).toBe("block");
    expect(runningMarkers()).toEqual(["some-other-session.agent-x"]);   // the dead one is swept
  });
  it("blocks on a fresh failing test marker (fed by run_tests or post-tool) but not a stale one", () => {
    const dir = join(home, "state", slug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "test-status.json"), JSON.stringify({ failing: true, t: Date.now() }));
    const r = runHook("stop.mjs", { hook_event_name: "Stop" });
    expect(r.decision).toBe("block");
    expect(r.reason).toContain("FAILING");
    // a red run from a long-dead session must not hold later sessions hostage
    writeFileSync(join(dir, "test-status.json"), JSON.stringify({ failing: true, t: Date.now() - 7 * 3600_000 }));
    expect(runHook("stop.mjs", { hook_event_name: "Stop" })).toBeNull();
  });
  // A red run is the unfinished work of the session that ran it.
  it("holds a session to its own red run, not to another session's", () => {
    const dir = join(home, "state", slug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "test-status.json"), JSON.stringify({ failing: true, t: Date.now(), session: "a-headless-probe" }));
    expect(runHook("stop.mjs", { hook_event_name: "Stop" })).toBeNull();
    writeFileSync(join(dir, "test-status.json"), JSON.stringify({ failing: true, t: Date.now(), session: SID }));
    expect(runHook("stop.mjs", { hook_event_name: "Stop" }).decision).toBe("block");
  });
  // `npm run verify` is not recognizable as a test command by name. Its green run
  // used to leave an earlier red flag standing, and the stop guard kept blocking.
  it("lets a wrapper script's green summary clear the red flag, and nothing less", () => {
    const status = () => JSON.parse(readFileSync(join(home, "state", slug(cwd), "test-status.json"), "utf8"));
    const shell = (command: string, stdout: string, exit_code = 0) => runHook("post-tool.mjs", {
      hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: { stdout, stderr: "", exit_code },
    });
    shell("npx vitest run", " Test Files  1 failed | 4 passed (5)\n      Tests  1 failed | 133 passed (134)\n", 1);
    expect(status()).toMatchObject({ failing: true, session: SID });
    // not green: a failure count, a nonzero exit, or no test summary at all
    shell("npm run verify", " Test Files  1 failed | 4 passed (5)\n      Tests  1 failed | 133 passed (134)\n");
    shell("npm run verify", "      Tests  136 passed (136)\n", 1);
    shell("git status", "ok, nothing to commit\n");
    expect(status().failing).toBe(true);
    expect(runHook("stop.mjs", { hook_event_name: "Stop" }).decision).toBe("block");
    shell("npm run verify 2>&1 | tail -7", " Test Files  5 passed (5)\n      Tests  136 passed (136)\n");
    expect(status()).toMatchObject({ failing: false, session: SID });
    expect(runHook("stop.mjs", { hook_event_name: "Stop" })).toBeNull();
  });
});

// One call as Claude Code runs it: the pre-tool hook, then the post-tool hook with the result.
function call(tool_name: string, tool_input: any, tool_response: any, extra: Record<string, any> = {}): { pre: any; post: any } {
  const pre = runHook("pre-tool.mjs", { hook_event_name: "PreToolUse", tool_name, tool_input, ...extra });
  const denied = pre?.hookSpecificOutput?.permissionDecision === "deny";
  return { pre, post: denied ? null : runHook("post-tool.mjs", { hook_event_name: "PostToolUse", tool_name, tool_input, tool_response, ...extra }) };
}
const denied = (r: { pre: any }) => r.pre?.hookSpecificOutput?.permissionDecision === "deny";

describe("loop guard and results", () => {
  const poll = { command: "gh run view 42 --json status" };
  const out = (stdout: string) => ({ stdout, stderr: "", interrupted: false, exit_code: 0 });
  it("lets a poll repeat while what it returns keeps changing", () => {
    expect(denied(call("Bash", poll, out("queued")))).toBe(false);
    expect(denied(call("Bash", poll, out("in_progress")))).toBe(false);
    expect(denied(call("Bash", poll, out("in_progress 40%")))).toBe(false);
    expect(denied(call("Bash", poll, out("completed")))).toBe(false);
  });
  it("denies the call after it has returned the same thing twice running", () => {
    call("Bash", poll, out("queued"));
    call("Bash", poll, out("in_progress"));
    expect(denied(call("Bash", poll, out("in_progress")))).toBe(false);
    const fourth = call("Bash", poll, out("in_progress"));
    expect(denied(fourth)).toBe(true);
    expect(fourth.pre.hookSpecificOutput.permissionDecisionReason).toContain("no new information");
  });
  // Glob and WebFetch report how long they took, which differs on every call.
  it("ignores timing fields when comparing results", () => {
    const glob = (ms: number) => call("Glob", { pattern: "**/*.ts" }, { filenames: ["a.ts"], numFiles: 1, durationMs: ms });
    expect(denied(glob(12))).toBe(false);
    expect(denied(glob(900))).toBe(false);
    expect(denied(glob(31))).toBe(true);
  });
});

// 40 paralysis trips in the field all came at exactly 36 calls. A successful shell
// command counted as no progress, so releases and scripted work looked like stalling.
describe("stall meter", () => {
  const ok = (stdout: string) => ({ stdout, stderr: "", interrupted: false, exit_code: 0 });
  it("counts a shell command that worked and showed something new as progress", () => {
    call("Bash", { command: "git status" }, { stdout: "", stderr: "fatal: not a repo", interrupted: false, exit_code: 128 });
    expect(readState().progresslessCalls).toBe(1);
    call("Bash", { command: "git log --oneline -3" }, ok("abc first\ndef second"));
    expect(readState().progresslessCalls).toBe(0);
  });
  it("does not count the same command returning the same thing", () => {
    call("Bash", { command: "git status -s" }, ok(" M a.ts"));
    call("Bash", { command: "git status -s" }, ok(" M a.ts"));
    expect(readState().progresslessCalls).toBe(1);
    call("Bash", { command: "make lint" }, { stdout: "", stderr: "boom", interrupted: false, exit_code: 2 });
    expect(readState().progresslessCalls).toBe(2);
    call("Bash", { command: "git status -s" }, ok(" M a.ts\n M b.ts"));   // the same command, with news
    expect(readState().progresslessCalls).toBe(0);
  });
  it("trips once after the configured run of calls without progress, and re-arms on progress", () => {
    writeFileSync(join(cwd, ".yeschef.json"), JSON.stringify({ paralysis: { progresslessToolCalls: 3 } }));
    const fail = (n: number) => call("Bash", { command: `make step${n}` }, { stdout: "", stderr: "boom", interrupted: false, exit_code: 2 });
    expect(fail(1).post?.hookSpecificOutput?.additionalContext ?? "").not.toContain("PARALYSIS");
    fail(2);
    expect(fail(3).post.hookSpecificOutput.additionalContext).toContain("PARALYSIS: 3 consecutive tool calls");
    expect(readState().paralysisTripped).toBe(true);
    expect(fail(4).post?.hookSpecificOutput?.additionalContext ?? "").not.toContain("PARALYSIS");   // said once
    call("Bash", { command: "git log -1" }, ok("abc fixed it"));
    expect(readState()).toMatchObject({ paralysisTripped: false, progresslessCalls: 0 });
  });
  // A subagent's dead ends are its own: they must not run up the chef's meter, and
  // the warning has to land in the context that is stuck.
  it("keeps a subagent's stall apart from the chef's, and drops it when the subagent stops", () => {
    writeFileSync(join(cwd, ".yeschef.json"), JSON.stringify({ paralysis: { progresslessToolCalls: 2 } }));
    const agent = { agent_id: "agent-a1", agent_type: "yeschef:line-cook" };
    const fail = (n: number) => call("Bash", { command: `make step${n}` }, { stdout: "", stderr: "boom", interrupted: false, exit_code: 2 }, agent);
    fail(1);
    expect(fail(2).post.hookSpecificOutput.additionalContext).toContain("PARALYSIS");
    const s = readState();
    expect(s.progresslessCalls).toBe(0);
    expect(s.paralysisTripped).toBe(false);
    expect(Object.values(s.agentStall)).toEqual([{ calls: 2, tripped: true }]);
    runHook("subagent.mjs", { hook_event_name: "SubagentStop", ...agent });
    expect(readState().agentStall).toEqual({});
  });
});

describe("guard context scoping", () => {
  // Claude Code sends a subagent's tool calls with the PARENT's session id and
  // transcript path. Only agent_id tells the contexts apart.
  const fromAgent = (agentId?: string) => ({ transcript_path: "main.jsonl", ...(agentId ? { agent_id: agentId, agent_type: "yeschef:scout" } : {}) });

  it("does not count the parent's reads against a subagent's first read", () => {
    const fp = join(cwd, "shared.txt");
    writeFileSync(fp, "content");
    const read = (agentId?: string) => ({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: fp }, ...fromAgent(agentId) });
    const record = (agentId?: string) => ({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: fp }, tool_response: "content", ...fromAgent(agentId) });
    // the parent escalates to deny in its own ledger
    runHook("pre-tool.mjs", read()); runHook("post-tool.mjs", record());
    runHook("pre-tool.mjs", read());
    expect(runHook("pre-tool.mjs", read()).hookSpecificOutput.permissionDecision).toBe("deny");
    // two subagents each read the same file for the FIRST time: both pass, unwarned
    expect(runHook("pre-tool.mjs", read("agent-a1"))).toBeNull();
    runHook("post-tool.mjs", record("agent-a1"));
    expect(runHook("pre-tool.mjs", read("agent-b2"))).toBeNull();
    // and each subagent's own repeats still escalate in its own ledger
    expect(runHook("pre-tool.mjs", read("agent-a1")).hookSpecificOutput.additionalContext).toContain("duplicate read #2");
    expect(runHook("pre-tool.mjs", read("agent-a1")).hookSpecificOutput.permissionDecision).toBe("deny");
  });
  it("does not count the parent's repeated call toward a subagent's loop", () => {
    const grep = (agentId?: string) => ({ hook_event_name: "PreToolUse", tool_name: "Grep", tool_input: { pattern: "needle" }, ...fromAgent(agentId) });
    expect(runHook("pre-tool.mjs", grep())).toBeNull();
    expect(runHook("pre-tool.mjs", grep())).toBeNull();
    // the same call from a subagent is its first, not the session's third
    expect(runHook("pre-tool.mjs", grep("agent-a1"))).toBeNull();
    expect(runHook("pre-tool.mjs", grep()).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("session-start seed", () => {
  it("emits house rules and a folder digest", () => {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "seed-fixture" }));
    const r = runHook("session-start.mjs", { hook_event_name: "SessionStart", source: "startup" });
    const ctx = r.hookSpecificOutput.additionalContext;
    expect(ctx).toContain("House rules");
    expect(ctx).toContain("seed-fixture");
  });
});

// The budget read used to price the last 256 KB of the main transcript: a fraction
// of a long session, and none of what its subagents spent.
describe("user-prompt budget, whole session", () => {
  beforeEach(() => writeFileSync(join(cwd, ".yeschef.json"), JSON.stringify({ budget: { usd: 5 } })));
  const turn = (inputTokens: number) => JSON.stringify({ message: { model: "claude-opus-4-8", usage: { input_tokens: inputTokens, output_tokens: 0 } } });
  const budgetLine = (transcript: string) => runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit", transcript_path: transcript }).hookSpecificOutput.additionalContext;
  it("counts what the subagents spent", () => {
    const main = transcriptWith(100_000);                       // ~$0.50 = 10% on its own
    expect(budgetLine(main)).not.toMatch(/budget/i);
    const sub = join(cwd, "transcript", "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-a1.jsonl"), turn(800_000) + "\n");   // +$4.00
    expect(budgetLine(main)).toContain("BUDGET: ~$4.50 of $5.00 (90%");
  });
  it("counts the start of a long session, not only its tail", () => {
    const p = join(cwd, "transcript.jsonl");
    const padding = JSON.stringify({ type: "attachment", text: "x".repeat(4000) });
    writeFileSync(p, [turn(900_000), ...Array.from({ length: 100 }, () => padding), turn(1_000)].join("\n") + "\n");   // the big turn sits 400 KB back
    expect(budgetLine(p)).toContain("BUDGET: ~$4.50 of $5.00 (90%");
  });
});

describe("user-prompt budget thresholds", () => {
  // Contract (README/config): warn at warnAt (75%), order wrap-up at wrapUpAt (90%).
  beforeEach(() => writeFileSync(join(cwd, ".yeschef.json"), JSON.stringify({ budget: { usd: 5 } })));
  it("stays quiet below warnAt", () => {
    const r = runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit", transcript_path: transcriptWith(300_000) }); // ~$1.50 = 30%
    const ctx = r.hookSpecificOutput.additionalContext;
    expect(ctx).not.toContain("budget:");
    expect(ctx).not.toContain("BUDGET:");
  });
  it("warns between warnAt and wrapUpAt, without ordering a wrap-up", () => {
    const r = runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit", transcript_path: transcriptWith(780_000) }); // ~$3.90 = 78%
    const ctx = r.hookSpecificOutput.additionalContext;
    expect(ctx).toContain("budget:");
    expect(ctx).not.toContain("BUDGET:");
  });
  it("orders a wrap-up past wrapUpAt", () => {
    const r = runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit", transcript_path: transcriptWith(930_000) }); // ~$4.65 = 93%
    const ctx = r.hookSpecificOutput.additionalContext;
    expect(ctx).toContain("BUDGET:");
    expect(ctx).toContain("Wrap up");
  });
});

describe("subagent brigade counters", () => {
  it("marks a subagent running from start to stop, resets stall accounting, and un-trips paralysis when it finishes", () => {
    runHook("subagent.mjs", { hook_event_name: "SubagentStart", agent_type: "yeschef:scout", agent_id: "agent-a1" });
    expect(runningMarkers()).toEqual([`${SID}.agent-a1`]);
    // simulate a paralysis-tripped kitchen mid-delegation
    mkdirSync(join(home, "state", slug(cwd)), { recursive: true });
    writeFileSync(statePathOf(), JSON.stringify({ paralysisTripped: true, progresslessCalls: 30 }));
    runHook("subagent.mjs", { hook_event_name: "SubagentStop", agent_type: "yeschef:scout", agent_id: "agent-a1" });
    const s = readState();
    expect(runningMarkers()).toEqual([]);
    expect(s.brigade).toEqual({ finished: 1 });
    expect(s.progresslessCalls).toBe(0);
    // "a finished delegation is progress" — progress un-trips paralysis (post-tool
    // does exactly this), otherwise the stop guard stays disabled for the session
    expect(s.paralysisTripped).toBe(false);
  });
  it("counts a stop that had no start, and one from a Claude Code that sends no agent_id", () => {
    runHook("subagent.mjs", { hook_event_name: "SubagentStop", agent_type: "yeschef:scout", agent_id: "agent-orphan" });
    runHook("subagent.mjs", { hook_event_name: "SubagentStart", agent_type: "yeschef:scout" });
    runHook("subagent.mjs", { hook_event_name: "SubagentStop", agent_type: "yeschef:scout" });
    expect(readState().brigade).toEqual({ finished: 2 });
    expect(runningMarkers()).toEqual([]);
  });
  // Claude Code fires SubagentStop with no agent type after each main turn. It is
  // not a delegation, so it must not touch the counters, the stall state or the log.
  it("ignores a stop that names no agent", () => {
    runHook("subagent.mjs", { hook_event_name: "SubagentStart", agent_type: "yeschef:scout", agent_id: "agent-a1" });
    mkdirSync(join(home, "state", slug(cwd)), { recursive: true });
    writeFileSync(statePathOf(), JSON.stringify({ paralysisTripped: true, progresslessCalls: 30, brigade: { finished: 0 } }));
    runHook("subagent.mjs", { hook_event_name: "SubagentStop", agent_id: "agent-internal" });
    runHook("subagent.mjs", { hook_event_name: "SubagentStop", agent_type: "", agent_id: "agent-a1" });
    const s = readState();
    expect(s.brigade).toEqual({ finished: 0 });
    expect(runningMarkers()).toEqual([`${SID}.agent-a1`]);   // the scout is still running
    expect(s.progresslessCalls).toBe(30);
    expect(s.paralysisTripped).toBe(true);
    const log = readFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), "utf8");
    expect(log.match(/"subagentstop"/g)).toBeNull();
    expect(log.match(/"subagentstart"/g)).toHaveLength(1);
  });
});

describe("session-end tally", () => {
  it("logs turns and a cost estimate to the telemetry JSONL", () => {
    runHook("user-prompt.mjs", { hook_event_name: "UserPromptSubmit" }); // turn 1
    runHook("session-end.mjs", { hook_event_name: "SessionEnd", transcript_path: transcriptWith(100_000) });
    const log = readFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), "utf8");
    const end = log.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.event === "session-end");
    expect(end.session).toBe(SID);
    expect(end.turns).toBe(1);
    expect(end.estCostUSD).toBeCloseTo(0.5); // 100k uncached input × $5/MTok (Opus 4.8)
  });
  // BouzeCode's metric is top-tier tokens, so session-end has to record the split,
  // not just the per-model cost breakdown.
  it("records the top-tier / delegated token split", () => {
    runHook("session-end.mjs", { hook_event_name: "SessionEnd", transcript_path: transcriptWith(100_000) });
    const log = readFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), "utf8");
    const end = log.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.event === "session-end");
    expect(end.tiers.topMain).toBe(100_000);   // Opus 4.8 on the main thread
    expect(end.tiers.cheapMain).toBe(0);
    expect(end.tiers.topSide).toBe(0);
    expect(end.tiers.cheapSide).toBe(0);
  });
});

describe("report and 86 CLIs", () => {
  it("report aggregates the telemetry log", () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), [
      { session: "s1", event: "compacted", savedChars: 4000 },
      { session: "s1", event: "compacted", savedChars: 4000 },
      { session: "s1", event: "loop-blocked" },
      { session: "s1", event: "dup-read-blocked" },
      { session: "s1", event: "subagentstop", agent: "yeschef:scout" },
      { session: "s1", event: "subagentstop", agent: "" },   // pre-0.6.2 noise: one per main turn, not a brigade run
      { session: "s1", event: "session-end", estCostUSD: 1.25 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const out = runCli("report.mjs");
    expect(out).toMatch(/tool results compacted\s*:\s*2/);
    expect(out).toMatch(/loops blocked\s*:\s*1/);
    expect(out).toMatch(/duplicate reads blocked\s*:\s*1/);
    expect(out).toMatch(/brigade runs finished\s*:\s*1/);
    expect(out).toContain("$1.25");
  });
  it("report surfaces top-tier tokens and the delegation rate", () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), [
      { session: "s1", event: "session-end", estCostUSD: 1,
        tiers: { topMain: 700, topSide: 100, cheapMain: 100, cheapSide: 100 } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const out = runCli("report.mjs");
    expect(out).toMatch(/top-tier tokens/i);
    expect(out).toContain("800");   // 700 + 100 on the frontier model
    expect(out).toMatch(/20(.0)?%/); // 200 of 1000 tokens delegated to a cheaper tier
  });
  // session-end is logged each time a session ends, with totals for the whole session
  // so far. A resumed session must be counted at its latest total, not once per end.
  it("report counts a resumed session once, at its latest totals", () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    const end = (session: string, cost: number, turns: number, top: number) => ({
      session, event: "session-end", estCostUSD: cost, turns, contextTokens: top,
      perModel: { "claude-opus-5-5": { inTok: top, cacheRead: 0, cacheWrite: 0, out: 0, turns, costUSD: cost } },
      tiers: { topMain: top, topSide: 0, cheapMain: 0, cheapSide: 0 },
    });
    writeFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), [
      end("resumed", 2, 3, 1000),
      end("other", 1, 1, 500),
      end("resumed", 5, 8, 4000),   // the same session, ended again after more work
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const out = runCli("report.mjs");
    expect(out).toContain("est. cost (last 2 ended session(s)): $6.00 total, $3.00 avg/session");   // 5 + 1, not 2 + 1 + 5
    expect(out).toContain("turns (last 2 ended session(s)): 9 total");                               // 8 + 1
    expect(out).toMatch(/claude-opus-5-5\s+\$6\.00/);
    expect(out).toMatch(/top-tier tokens\s*:\s*4,500/);                                              // 4000 + 500
    expect(out).toMatch(/latest session context\s*:\s*~4,000 tokens/);                               // the most recent end
  });
  // Characters trimmed and calls blocked say the plugin was busy. Calls per API
  // response says whether the method's first rule, batching, was followed.
  it("records tool calls and API responses at session end, and the report shows the ratio", () => {
    const p = join(cwd, "transcript.jsonl");
    const reply = (id: string, block: any) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 1 }, content: [block] } });
    const use = (id: string) => ({ type: "tool_use", id, name: "Read", input: { file_path: `${id}.ts` } });
    writeFileSync(p, [
      reply("m1", use("a")), reply("m1", use("b")), reply("m1", use("c")),   // one response, three calls
      reply("m2", use("d")),
      reply("m3", { type: "text", text: "done" }),
    ].join("\n") + "\n");
    const sub = join(cwd, "transcript", "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-a1.jsonl"), [reply("s1", use("e")), reply("s1", use("f"))].join("\n") + "\n");
    runHook("session-end.mjs", { hook_event_name: "SessionEnd", transcript_path: p });
    const end = readFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.event === "session-end");
    expect(end).toMatchObject({ toolCalls: 6, responses: 4 });
    const out = runCli("report.mjs");
    expect(out).toContain("tool calls per response: 1.50  (6 calls over 4 API responses, chef and brigade, 1 ended session(s))");
  });
  it("leaves the ratio out for sessions that ended before it was recorded", () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "logs", `${slug(cwd)}.jsonl`), JSON.stringify({ ts: "2026-12-01T00:00:00Z", session: "old", event: "session-end", turns: 3 }) + "\n");
    expect(runCli("report.mjs")).not.toContain("tool calls per response");
  });
  it("report survives a project with no telemetry", () => {
    expect(runCli("report.mjs")).toContain("No telemetry yet");
  });
  it("86 clears session state but preserves the kitchen notes", () => {
    const dir = join(home, "state", slug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${SID}.json`), "{}");
    writeFileSync(join(dir, "notes-kitchen.md"), "# Mise en place\n## plan\n- [ ] keep me\n");
    runHook("subagent.mjs", { hook_event_name: "SubagentStart", agent_type: "yeschef:scout", agent_id: "agent-stuck" });
    const out = runCli("eighty-six.mjs");
    expect(out).toContain("cleared 2");   // the state file and the stuck subagent's marker
    expect(runningMarkers()).toEqual([]);
    expect(existsSync(join(dir, `${SID}.json`))).toBe(false);
    expect(existsSync(join(dir, "notes-kitchen.md"))).toBe(true);
  });
});

describe("statusline", () => {
  it("renders defensively from partial input", () => {
    const out = execFileSync(process.execPath, [join(DIST, "statusline.mjs")], {
      input: JSON.stringify({ model: { display_name: "Opus 4.6" }, workspace: { current_dir: cwd }, cost: { total_cost_usd: 1.23 } }),
      env: { ...process.env, YESCHEF_HOME: home },
      encoding: "utf8",
    });
    expect(out).toContain("yeschef");
    expect(out).toContain("$1.23");
  });
  it("shows the session effort level next to the model when present", () => {
    const run = (input: object) => execFileSync(process.execPath, [join(DIST, "statusline.mjs")], {
      input: JSON.stringify({ workspace: { current_dir: cwd }, ...input }),
      env: { ...process.env, YESCHEF_HOME: home },
      encoding: "utf8",
    });
    expect(run({ model: { id: "claude-opus-5-5" }, effort: { level: "xhigh" } })).toContain("opus-5-5 xhigh");
    expect(run({ model: { id: "claude-opus-5-5" } })).not.toMatch(/opus-5-5 \w/);
  });
  it("shows how many cooks are on, from the running markers of the session it is drawing", () => {
    const line = () => execFileSync(process.execPath, [join(DIST, "statusline.mjs")], {
      input: JSON.stringify({ session_id: SID, workspace: { current_dir: cwd } }),
      env: { ...process.env, YESCHEF_HOME: home },
      encoding: "utf8",
    });
    runHook("pre-tool.mjs", { hook_event_name: "PreToolUse", tool_name: "Grep", tool_input: { pattern: "x" } });   // gives the session a state file
    expect(line()).not.toContain("cook");
    runHook("subagent.mjs", { hook_event_name: "SubagentStart", agent_type: "yeschef:line-cook", agent_id: "agent-a1" });
    runHook("subagent.mjs", { hook_event_name: "SubagentStart", agent_type: "yeschef:line-cook", agent_id: "agent-b2" });
    expect(line()).toContain("2 cooks on");
    runHook("subagent.mjs", { hook_event_name: "SubagentStop", agent_type: "yeschef:line-cook", agent_id: "agent-b2" });
    expect(line()).toContain("1 cook on");
  });
});
