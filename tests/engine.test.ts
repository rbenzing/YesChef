import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectLoop, ownCalls, pushOwnCall, stampResult } from "../src/lib/loop.js";
import { compactTestOutput, truncateGeneric, looksLikeTestCommand, extractResponseText, isTestFailure } from "../src/lib/compact.js";
import { runBatchDigest } from "../src/lib/digest.js";
import { buildFolderDescription } from "../src/lib/folderdesc.js";
import { buildShellCommand, canonicalDrive, isTopTierModel, readUsageByModel, billedModel, costOfBuckets, costOfModels } from "../src/lib/core.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "yeschef-test-"));
}

describe("loop detection", () => {
  // The ring holds "<scope>:<hash>" entries; these cases all run in one context.
  const push = (h: string[], x: string, window = 24, scope = "main") => pushOwnCall(h, scope, `${scope}:${x}`, window);
  it("flags 3x identical single calls", () => {
    let h = push([], "aaa");
    h = push(h, "aaa");
    expect(detectLoop(h, "main:aaa", 8, 3).looping).toBe(true);
  });
  it("flags an A-B-A-B-A-B cycle", () => {
    let h: string[] = [];
    for (const x of ["a", "b", "a", "b", "a"]) h = push(h, x);
    expect(detectLoop(h, "main:b", 8, 3).looping).toBe(true);
  });
  it("does not flag varied work", () => {
    let h: string[] = [];
    for (const x of ["a", "b", "c", "a", "d", "e"]) h = push(h, x);
    expect(detectLoop(h, "main:f", 8, 3).looping).toBe(false);
  });
  it("does not flag a single retry", () => {
    const h = push([], "aaa");
    expect(detectLoop(h, "main:aaa", 8, 3).looping).toBe(false);
  });
  it("respects the window cap", () => {
    let h: string[] = [];
    for (let i = 0; i < 40; i++) h = push(h, `x${i}`, 10);
    expect(h.length).toBe(10);
  });
  // A subagent's call between two of the parent's must not hide the parent's loop.
  it("finds a context's loop through another context's calls", () => {
    let h = push([], "aaa");
    h = push(h, "other", 24, "scout");
    h = push(h, "aaa");
    h = push(h, "other2", 24, "scout");
    expect(detectLoop(h, "main:aaa", 8, 3).looping).toBe(false);                  // read as one ring, it is hidden
    expect(detectLoop(ownCalls(h, "main"), "main:aaa", 8, 3).looping).toBe(true);
    expect(detectLoop(ownCalls(h, "scout"), "scout:aaa", 8, 3).looping).toBe(false);
  });
  it("lets no context push another's history out of the ring", () => {
    let h = push([], "keep", 10);
    for (let i = 0; i < 40; i++) h = push(h, `busy${i}`, 10, "scout");
    expect(ownCalls(h, "main")).toEqual(["main:keep"]);
    expect(ownCalls(h, "scout")).toHaveLength(10);
    expect(ownCalls(h, "scout")[9]).toBe("scout:busy39");
    // the ring as a whole stays bounded however many contexts come and go
    for (let s = 0; s < 30; s++) for (let i = 0; i < 10; i++) h = push(h, `c${i}`, 10, `agent${s}`);
    expect(h.length).toBe(80);
  });
});

// The guard used to deny the third identical call "with no new information" without
// knowing what came back. Polling a build, a log or a file someone else is editing
// repeats the call, not the result.
describe("loop detection by result", () => {
  it("does not flag a repeated call whose result changed", () => {
    expect(detectLoop(["main:poll#aaaa", "main:poll#bbbb"], "main:poll", 8, 3).looping).toBe(false);
  });
  it("flags it once the same call has returned the same thing twice running", () => {
    expect(detectLoop(["main:poll#aaaa", "main:poll#bbbb", "main:poll#bbbb"], "main:poll", 8, 3).looping).toBe(true);
  });
  it("still flags a repeat when a result was never recorded, such as a call that errored", () => {
    expect(detectLoop(["main:read#aaaa", "main:read"], "main:read", 8, 3).looping).toBe(true);
  });
  it("needs every call of a longer cycle to repeat its result", () => {
    expect(detectLoop(["s:a#1", "s:b#1", "s:a#1", "s:b#1", "s:a#1"], "s:b", 8, 3).looping).toBe(true);
    expect(detectLoop(["s:a#1", "s:b#1", "s:a#2", "s:b#1", "s:a#3"], "s:b", 8, 3).looping).toBe(false);
  });
  it("stamps a call's result on its newest entry and says whether the result is news", () => {
    const first = stampResult(["main:poll"], "main:poll", "aaaa");
    expect(first).toEqual({ history: ["main:poll#aaaa"], fresh: true });
    const again = stampResult([...first.history, "main:poll"], "main:poll", "aaaa");
    expect(again).toEqual({ history: ["main:poll#aaaa", "main:poll#aaaa"], fresh: false });
    expect(stampResult([...again.history, "main:poll"], "main:poll", "bbbb").fresh).toBe(true);   // it answered differently
    expect(stampResult(["main:other#aaaa"], "main:poll", "aaaa")).toEqual({ history: ["main:other#aaaa"], fresh: true });
  });
});

describe("test output compaction", () => {
  const dir = tmp();
  it("recognizes test commands", () => {
    expect(looksLikeTestCommand("python -m pytest -q tests/")).toBe(true);
    expect(looksLikeTestCommand("npx vitest run")).toBe(true);
    expect(looksLikeTestCommand("npm test")).toBe(true);
    expect(looksLikeTestCommand("npm t")).toBe(true);
    expect(looksLikeTestCommand("make test")).toBe(true);
    expect(looksLikeTestCommand("./gradlew test")).toBe(true);
    expect(looksLikeTestCommand("mvn clean test")).toBe(true);
    expect(looksLikeTestCommand("ctest --output-on-failure")).toBe(true);
    expect(looksLikeTestCommand("node_modules/.bin/jest --ci")).toBe(true);
    expect(looksLikeTestCommand("CI=true jest")).toBe(true);
    expect(looksLikeTestCommand("npm run build && npx vitest run")).toBe(true);
    expect(looksLikeTestCommand("git status")).toBe(false);
  });
  it("does not classify runner names in ARGUMENTS as test runs", () => {
    // A false positive routes output through the test path (skipping the
    // generic size cap) and can flip the shared red/green signal the stop
    // guard reads — from a grep result.
    expect(looksLikeTestCommand("cat jest.config.js")).toBe(false);
    expect(looksLikeTestCommand("grep -r vitest src/")).toBe(false);
    expect(looksLikeTestCommand("git log --grep=mocha")).toBe(false);
    expect(looksLikeTestCommand("ls tests/jest/")).toBe(false);
    expect(looksLikeTestCommand("cat ./scripts/jest-report.sh")).toBe(false);
    expect(looksLikeTestCommand("make build")).toBe(false);
    expect(looksLikeTestCommand("mvn clean install")).toBe(false);
  });
  it("compacts green pytest to a one-liner", () => {
    const out = Array.from({ length: 300 }, (_, i) => `tests/test_x.py::test_${i} PASSED`).join("\n") +
      "\n========== 300 passed in 2.41s ==========";
    const r = compactTestOutput(out, false, dir);
    expect(r.kind).toBe("tests-green");
    expect(r.text.length).toBeLessThan(400);
    expect(r.text).toContain("300 passed");
  });
  it("trusts a zero exit + green summary over 'Error'/'FAILED' in test names", () => {
    // A passing run whose test NAMES mention error/fail must stay green — the
    // FAIL_MARK substring heuristic must not override a known-zero exit.
    const out = [
      "✓ throws Error when input is invalid (12ms)",
      "✓ returns 500 on the FAILED-auth path (4ms)",
      "✓ handles error recovery gracefully (3ms)",
      "✓ logs Error details without crashing (2ms)",
      "",
      "Test Files  1 passed (1)",
      "Tests  4 passed (4)",
      "Duration  1.2s",
    ].join("\n");
    const r = compactTestOutput(out, false, dir);
    expect(r.kind).toBe("tests-green");
  });
  it("keeps failure sections on red runs", () => {
    const out = [
      ...Array.from({ length: 100 }, (_, i) => `collecting item ${i}`),
      "=================================== FAILURES ===================================",
      "_______ test_login _______",
      "AssertionError: expected 200 got 401",
      "=========================== short test summary info ============================",
      "FAILED tests/test_auth.py::test_login - AssertionError",
      "========================= 1 failed, 41 passed in 3.02s =========================",
    ].join("\n");
    const r = compactTestOutput(out, true, dir);
    expect(r.kind).toBe("tests-failed");
    expect(r.text).toContain("AssertionError: expected 200 got 401");
    expect(r.text).not.toContain("collecting item 50");
  });
  it("char-caps the kept failure section (one-line jest diffs must not flood context)", () => {
    // 100 kept lines × 5k chars sails under the 220-LINE cap at ~500KB —
    // the char ceiling has to bound it.
    const out = "=== FAILURES ===\n" +
      Array.from({ length: 100 }, (_, i) => `AssertionError ${i}: ${"x".repeat(5000)}`).join("\n") +
      "\n=== 100 failed in 3s ===";
    const r = compactTestOutput(out, true, dir);
    expect(r.kind).toBe("tests-failed");
    expect(r.text.length).toBeLessThan(25_000);
    expect(r.text).toContain("char-capped");
  });
});

describe("generic truncation", () => {
  const dir = tmp();
  it("leaves small output alone", () => {
    expect(truncateGeneric("hello\nworld", 200, 8000, 80, 10, dir).kind).toBe("unchanged");
  });
  it("enforces the char cap even when the output is few huge lines", () => {
    // Truncation must bound CHARS, not just lines: a minified bundle / one-line
    // JSON blob of 50k chars in a single line must not sail through the "head"
    // untouched and land in context anyway.
    const out = "x".repeat(50_000);
    const r = truncateGeneric(out, 200, 8000, 80, 10, dir);
    expect(r.kind).toBe("truncated");
    expect(r.text.length).toBeLessThan(12_000); // maxChars + tail + pointer slack
    expect(r.savedChars).toBeGreaterThan(30_000);
  });
  it("truncates huge output with head, tail and pointer", () => {
    const out = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
    const r = truncateGeneric(out, 200, 8000, 80, 10, dir);
    expect(r.kind).toBe("truncated");
    expect(r.text).toContain("line 0");
    expect(r.text).toContain("line 999");
    expect(r.text).toContain("Full output:");
    expect(r.savedChars).toBeGreaterThan(0);
  });
});

describe("response text extraction", () => {
  it("handles strings, {stdout}, and content blocks", () => {
    expect(extractResponseText("x")!.text).toBe("x");
    const o = extractResponseText({ stdout: "out", stderr: "" })!;
    expect(o.rebuild("new")).toEqual({ stdout: "new", stderr: "" });
    const c = extractResponseText({ content: [{ type: "text", text: "t" }] })!;
    expect(c.rebuild("u").content[0].text).toBe("u");
  });
  it("includes stderr in the extracted text and empties it on rebuild", () => {
    // vitest/jest/npm write results to stderr; extraction that only saw stdout
    // let 200KB of stderr enter context uncompacted (and skipped the failing-
    // tests signal entirely when stdout was empty).
    const r = extractResponseText({ stdout: "", stderr: "3 failed", exit_code: 1 })!;
    expect(r.text).toBe("3 failed");
    expect(r.rebuild("compacted")).toEqual({ stdout: "compacted", stderr: "", exit_code: 1 });
    const both = extractResponseText({ stdout: "out", stderr: "err" })!;
    expect(both.text).toBe("out\nerr");
  });
  it("extracts ALL content text blocks and empties the extras on rebuild", () => {
    // Rewriting only the largest block let a dump split across several medium
    // blocks stay over the size cap while the savings were credited anyway.
    const dump = "x".repeat(500);
    const r = extractResponseText({ content: [{ type: "text", text: "summary" }, { type: "text", text: dump }, { type: "image", data: "d" }] })!;
    expect(r.text).toBe(`summary\n${dump}`);
    const rebuilt = r.rebuild("small");
    expect(rebuilt.content[0].text).toBe("small");     // compacted text lands in the first text block
    expect(rebuilt.content[1].text).toBe("");          // nothing survives uncompacted
    expect(rebuilt.content[2]).toEqual({ type: "image", data: "d" }); // non-text untouched
  });
});

describe("batch digest", () => {
  let root: string;
  beforeEach(() => {
    root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "main.ts"), "export function handler() {\n  return 42;\n}\n");
    writeFileSync(join(root, "src", "util.ts"), "export const helper = () => 'handler-adjacent';\n");
    writeFileSync(join(root, "readme.md"), "# Fixture\n");
  });
  it("runs glob, grep and read ops in one call", () => {
    const out = runBatchDigest(root, [
      { glob: "**/*.ts" },
      { grep: "handler", glob: "**/*.ts" },
      { read: "src/main.ts", start: 1, end: 3 },
    ]);
    expect(out).toContain("GLOB **/*.ts → 2 file(s)");
    expect(out).toContain("src/main.ts:1");
    expect(out).toContain("READ src/main.ts lines 1-3");
    expect(out).toContain("export function handler()");
  });
  it("caps oversized digests", () => {
    writeFileSync(join(root, "big.txt"), Array.from({ length: 500 }, (_, i) => `match ${i}`).join("\n"));
    const out = runBatchDigest(root, [{ read: "big.txt", start: 1, end: 500 }], 1000);
    expect(out.length).toBeLessThan(1200);
    expect(out).toContain("capped");
  });
});

describe("folder description", () => {
  it("annotates dirs with counts and key files", () => {
    const root = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture-pkg", description: "a fixture" }));
    writeFileSync(join(root, "src", "index.ts"), "//");
    const text = buildFolderDescription(root, 2);
    expect(text).toContain("npm:fixture-pkg");
    expect(text).toContain("src/");
    expect(text).toContain("key: package.json");
  });
});

describe("test-outcome classification", () => {
  it("treats a zero exit + green summary as passing despite failure words in test names", () => {
    expect(isTestFailure("✓ handles the FAILED-auth case\nTests  2 passed (2)", false)).toBe(false);
    expect(isTestFailure("✓ throws Error on bad input\n5 passed", false)).toBe(false);
  });
  it("flags a nonzero exit, or failure markers with no green summary", () => {
    expect(isTestFailure("panic: boom", true)).toBe(true);
    expect(isTestFailure("Error: crash with no green summary here", false)).toBe(true);
  });
  it("lets an explicit failure count beat a green summary even on a zero exit", () => {
    // `vitest run | tail` exits 0 (pipe takes tail's code) — the OUTPUT is the
    // only truth. "1 failed | 16 passed" satisfies both regexes; failed must win.
    expect(isTestFailure("Tests  1 failed | 16 passed (17)", false)).toBe(true);
    expect(isTestFailure("Tests: 2 failed, 5 passed, 7 total", false)).toBe(true);
    expect(isTestFailure("1 failed, 41 passed in 3.02s", false)).toBe(true);
    expect(isTestFailure("5 examples, 2 failures", false)).toBe(true); // rspec, no colon
    expect(isTestFailure("Tests  0 failed | 38 passed (38)", false)).toBe(false); // zero failed stays green
    expect(isTestFailure("5 examples, 0 failures", false)).toBe(false);
  });
  it("does not let a failure count INSIDE a passing test's name flip a green run", () => {
    // The count signal is line-scoped: "✓ retries 3 failed requests" names the
    // test's subject; only summary-style lines carry the failure verdict.
    expect(isTestFailure("✓ retries 3 failed requests (2ms)\nTests  5 passed (5)", false)).toBe(false);
    expect(isTestFailure("ok 4 - handles 2 failed logins\n1..4", false)).toBe(false);
  });
  it("classifies TAP output correctly despite the exit-code laundering", () => {
    // "not ok" must not satisfy the green \bok\b, and TAP's lowercase
    // "# fail  1" summary must register as a failure.
    expect(isTestFailure("not ok 1 - thing\n# fail  1", false)).toBe(true);
    expect(isTestFailure("ok 1 - thing\nok 2 - other\n# pass  2", false)).toBe(false);
    expect(isTestFailure("ok  \texample.com/pkg\t0.31s", false)).toBe(false); // go test green
  });
});

describe("transcript usage (budget estimation)", () => {
  it("returns null for a missing or absent transcript", () => {
    expect(readUsageByModel(undefined)).toBeNull();
    expect(readUsageByModel(join(tmp(), "does-not-exist.jsonl"))).toBeNull();
  });
  it("sums token buckets per model, takes context from the LAST block, skips junk lines", () => {
    const p = join(tmp(), "transcript.jsonl");
    writeFileSync(p, [
      JSON.stringify({ message: { model: "claude-haiku-4-5", usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50 } } }),
      JSON.stringify({ type: "note", text: "no usage on this line" }),
      '{ "usage": this-is-not-valid-json',   // contains "usage" but unparseable → skipped
      JSON.stringify({ message: { model: "claude-sonnet-5", usage: { input_tokens: 200, output_tokens: 20, cache_creation_input_tokens: 30 } } }),
    ].join("\n") + "\n");
    const u = readUsageByModel(p)!;
    expect(u.contextTokensLast).toBe(230);   // last block only: 200 input + 30 cache_creation
    expect(u.models["claude-haiku-4-5"]).toMatchObject({ inTok: 100, cacheRead: 50, out: 10, turns: 1 });
    expect(u.models["claude-sonnet-5"]).toMatchObject({ inTok: 200, cacheWrite: 30, out: 20, turns: 1 });
    // each turn at its own model's rates: Haiku 4.5 $1/$5 with reads at 0.1x, Sonnet 5 $2/$10 with writes at 1.25x
    expect(costOfModels(u.models)).toBeCloseTo((100 * 1 + 50 * 0.1 + 10 * 5 + 200 * 2 + 30 * 2 * 1.25 + 20 * 10) / 1e6, 9);
  });
  // Claude Code writes one transcript line per content block, and every line of one API
  // response repeats that response's message id and usage. Summing lines would bill a
  // response with a thinking block, a text block and three tool calls five times.
  it("counts an API response once however many transcript lines repeat its usage", () => {
    const p = join(tmp(), "transcript-blocks.jsonl");
    const line = (id: string | undefined, u: any) => JSON.stringify({ message: { id, model: "claude-opus-5", usage: u } });
    const first = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000 };
    const second = { input_tokens: 200, output_tokens: 20 };
    writeFileSync(p, [
      line("msg_a", first), line("msg_a", first), line("msg_a", first),   // thinking, text, tool_use
      line("msg_b", second), line("msg_b", second),
      line(undefined, { input_tokens: 1, output_tokens: 1 }),              // no id → its own turn
      line(undefined, { input_tokens: 1, output_tokens: 1 }),
    ].join("\n") + "\n");
    const all = readUsageByModel(p)!;
    expect(all.models["claude-opus-5"]!.turns).toBe(4);
    expect(all.models["claude-opus-5"]!.inTok).toBe(302);       // 100 + 200 + 1 + 1
    expect(all.models["claude-opus-5"]!.cacheRead).toBe(1000);
    expect(all.models["claude-opus-5"]!.out).toBe(32);          // 10 + 20 + 1 + 1
    expect(all.tiers.topMain).toBe(1334);       // 1110 + 220 + 2 + 2
  });
  // If a later line of a response carries fuller usage (output still streaming when
  // the first block was written), the last line is the billed figure.
  it("takes the last line's usage when one response's lines disagree", () => {
    const p = join(tmp(), "transcript-streaming.jsonl");
    const line = (out: number) => JSON.stringify({ message: { id: "msg_a", model: "claude-opus-5", usage: { input_tokens: 100, output_tokens: out } } });
    writeFileSync(p, [line(1), line(40), line(75)].join("\n") + "\n");
    expect(readUsageByModel(p)!.models["claude-opus-5"]!.out).toBe(75);
  });
  // Claude Code splits cache writes by TTL under cache_creation; the 1h slice bills at
  // 2x base input instead of 1.25x, so it has to survive into its own bucket.
  it("captures the 1-hour slice of cache writes without double-counting the total", () => {
    const p = join(tmp(), "transcript-ttl.jsonl");
    writeFileSync(p, [
      JSON.stringify({ message: { model: "claude-opus-5", usage: {
        input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1000,
        cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
      } } }),
      JSON.stringify({ message: { model: "claude-opus-5", usage: {
        input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 500,
      } } }),   // no TTL breakdown → treated as 5-minute
    ].join("\n") + "\n");
    const models = readUsageByModel(p)!.models;
    expect(models["claude-opus-5"]!.cacheWrite).toBe(1500);    // total across both blocks
    expect(models["claude-opus-5"]!.cacheWrite1h).toBe(600);   // subset billed at 2x
    // 20 in x $5 + 10 out x $25 + 900 write @1.25x$5 + 600 write @2x$5 = per MTok
    expect(costOfModels(models)).toBeCloseTo((20 * 5 + 10 * 25 + 900 * 6.25 + 600 * 10) / 1e6, 9);
  });
});

describe("cost estimation (cache-aware, by model tier)", () => {
  const cost = (model: string | null, b: Partial<{ inTok: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; out: number }>) =>
    costOfBuckets({ inTok: 0, cacheRead: 0, cacheWrite: 0, out: 0, ...b }, model);
  it("prices input + output per tier, defaulting unknown to Opus", () => {
    expect(cost("claude-haiku-4-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(6);   // 1 + 5
    expect(cost("claude-sonnet-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(12);   // 2 + 10
    expect(cost("claude-opus-4-8", { inTok: 1e6, out: 1e6 })).toBeCloseTo(30);   // 5 + 25
    expect(cost("claude-fable-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(60);    // 10 + 50
    expect(cost(null, { inTok: 1e6, out: 1e6 })).toBeCloseTo(30);
  });
  // Each generation below repriced its family: Fable 5.2 dropped to $8/$40 and Haiku 5.5
  // to $0.10/$0.50, while the generations before them kept their rates.
  it("prices the current generation apart from the one before it", () => {
    expect(cost("claude-fable-5-2", { inTok: 1e6, out: 1e6 })).toBeCloseTo(48);  // 8 + 40
    expect(cost("claude-mythos-5-2", { inTok: 1e6, out: 1e6 })).toBeCloseTo(48);
    expect(cost("claude-fable-5-1", { inTok: 1e6, out: 1e6 })).toBeCloseTo(60);  // 10 + 50
    expect(cost("claude-mythos-5-1", { inTok: 1e6, out: 1e6 })).toBeCloseTo(60);
    expect(cost("claude-haiku-5-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(0.6); // 0.1 + 0.5
    expect(cost("claude-haiku-4-5-20251001", { inTok: 1e6, out: 1e6 })).toBeCloseTo(6); // 1 + 5
    expect(cost("claude-3-5-haiku-20241022", { inTok: 1e6, out: 1e6 })).toBeCloseTo(4.8); // 0.8 + 4
  });
  // Sonnet 5 is $2/$10 while Sonnet 4.6 and 4.5 stayed at $3/$15, so the specific
  // key has to beat the family key regardless of declaration order.
  it("matches the most specific model key, not the first one declared", () => {
    expect(cost("claude-sonnet-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(12);   // 2 + 10
    expect(cost("claude-sonnet-4-6", { inTok: 1e6, out: 1e6 })).toBeCloseTo(18); // 3 + 15
    expect(cost("claude-sonnet-4-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(18); // 3 + 15
    expect(cost("sonnet", { inTok: 1e6, out: 1e6 })).toBeCloseTo(12);            // bare alias → current gen
    expect(cost("opus", { inTok: 1e6, out: 1e6 })).toBeCloseTo(24);              // bare alias → Opus 5.5
    expect(cost("haiku", { inTok: 1e6, out: 1e6 })).toBeCloseTo(0.6);            // bare alias → Haiku 5.5
    expect(cost("fable", { inTok: 1e6, out: 1e6 })).toBeCloseTo(48);             // bare alias → Fable 5.2
    expect(cost("claude-opus-4-1", { inTok: 1e6, out: 1e6 })).toBeCloseTo(90);   // 15 + 75
    expect(cost("claude-opus-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(30);     // 5 + 25
    expect(cost("claude-opus-5-5", { inTok: 1e6, out: 1e6 })).toBeCloseTo(24);   // 4 + 20
    expect(cost("claude-opus-4-20250514", { inTok: 1e6, out: 1e6 })).toBeCloseTo(90); // Opus 4 dated id
    expect(cost("claude-opus-4-5-20251101", { inTok: 1e6, out: 1e6 })).toBeCloseTo(30); // Opus 4.5 dated id
  });
  it("discounts cache reads (0.1×) and surcharges cache writes (1.25× at 5m, 2× at 1h)", () => {
    expect(cost("claude-opus-4-8", { cacheRead: 1e6 })).toBeCloseTo(0.5);   // 5 × 0.1
    expect(cost("claude-opus-4-8", { cacheWrite: 1e6 })).toBeCloseTo(6.25); // 5 × 1.25, no TTL split → 5m
    // cacheWrite1h is a SUBSET of cacheWrite: 1M total of which 1M at the 1h rate.
    expect(cost("claude-opus-4-8", { cacheWrite: 1e6, cacheWrite1h: 1e6 })).toBeCloseTo(10);   // 5 × 2
    expect(cost("claude-opus-4-8", { cacheWrite: 2e6, cacheWrite1h: 1e6 })).toBeCloseTo(16.25); // 6.25 + 10
  });
  // Cache hits on Fable/Mythos 5.1+ are 0.025× base input and on Opus/Sonnet 5.5 0.05×, not the usual 0.1×.
  it("applies the per-model cache-read exceptions", () => {
    expect(cost("claude-fable-5-2", { cacheRead: 1e6 })).toBeCloseTo(0.2);   // 8 × 0.025
    expect(cost("claude-mythos-5-2", { cacheRead: 1e6 })).toBeCloseTo(0.2);  // 8 × 0.025
    expect(cost("claude-sonnet-5-5", { cacheRead: 1e6 })).toBeCloseTo(0.1);  // 2 × 0.05
    expect(cost("claude-sonnet-5", { cacheRead: 1e6 })).toBeCloseTo(0.2);    // 2 × 0.1
    expect(cost("claude-haiku-5-5", { cacheRead: 1e6 })).toBeCloseTo(0.01);  // 0.1 × 0.1
    expect(cost("claude-fable-5-1", { cacheRead: 1e6 })).toBeCloseTo(0.25);  // 10 × 0.025
    expect(cost("claude-mythos-5-1", { cacheRead: 1e6 })).toBeCloseTo(0.25); // 10 × 0.025
    expect(cost("claude-fable-5", { cacheRead: 1e6 })).toBeCloseTo(1);       // 10 × 0.1
    expect(cost("claude-mythos-5", { cacheRead: 1e6 })).toBeCloseTo(1);      // 10 × 0.1
    expect(cost("claude-opus-5-5", { cacheRead: 1e6 })).toBeCloseTo(0.2);    // 4 × 0.05
    expect(cost("claude-opus-5", { cacheRead: 1e6 })).toBeCloseTo(0.5);      // 5 × 0.1
  });
  // Claude Code writes bare aliases into transcripts; they resolve to the current generation.
  it("prices bare aliases' cache reads at the current generation's rate", () => {
    expect(cost("opus", { cacheRead: 1e6 })).toBeCloseTo(0.2);     // Opus 5.5: 4 × 0.05
    expect(cost("fable", { cacheRead: 1e6 })).toBeCloseTo(0.2);    // Fable 5.2: 8 × 0.025
    expect(cost("mythos", { cacheRead: 1e6 })).toBeCloseTo(0.2);   // Mythos 5.2: 8 × 0.025
    expect(cost("sonnet", { cacheRead: 1e6 })).toBeCloseTo(0.1);   // Sonnet 5.5: 2 × 0.05
  });
});

// The API prices each request on its own, and two things move a request off its
// model's standard card: a prompt over 100K tokens on Haiku 5.5, and fast mode.
describe("per-turn rate cards (long prompt, fast mode)", () => {
  const haiku = "claude-haiku-5-5";
  const cost = (model: string, b: Partial<{ inTok: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; out: number }>) =>
    costOfBuckets({ inTok: 0, cacheRead: 0, cacheWrite: 0, out: 0, ...b }, model);

  it("moves a Haiku 5.5 turn to the long-prompt card only above 100K prompt tokens", () => {
    expect(billedModel(haiku, { input_tokens: 100_000 })).toBe(haiku);          // "over 100,000": the boundary stays cheap
    expect(billedModel(haiku, { input_tokens: 100_001 })).toBe(`${haiku} (long prompt)`);
  });
  it("counts cache reads and cache writes toward the prompt length", () => {
    const u = { input_tokens: 10, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 10_000 };
    expect(billedModel(haiku, u)).toBe(`${haiku} (long prompt)`);               // 100,010 in total
    expect(billedModel(haiku, { ...u, cache_creation_input_tokens: 0 })).toBe(haiku);
  });
  it("leaves models with a single rate card alone, whatever the prompt length", () => {
    for (const m of ["claude-haiku-4-5", "claude-sonnet-5-5", "claude-fable-5-2", "haiku"])
      expect(billedModel(m, { input_tokens: 900_000 })).toBe(m);
  });
  it("prices the long-prompt card at $0.50/$2.50 with the usual cache multipliers", () => {
    const long = `${haiku} (long prompt)`;
    expect(cost(long, { inTok: 1e6, out: 1e6 })).toBeCloseTo(3);      // 0.5 + 2.5
    expect(cost(long, { cacheRead: 1e6 })).toBeCloseTo(0.05);         // 0.5 × 0.1
    expect(cost(long, { cacheWrite: 1e6 })).toBeCloseTo(0.625);       // 0.5 × 1.25
    expect(cost(long, { cacheWrite: 1e6, cacheWrite1h: 1e6 })).toBeCloseTo(1); // 0.5 × 2
  });
  it("marks a fast-mode turn and prices it at twice the standard card, cache multipliers on top", () => {
    expect(billedModel("claude-opus-5-5", { input_tokens: 5, speed: "fast" })).toBe("claude-opus-5-5 (fast)");
    expect(billedModel("claude-opus-5-5", { input_tokens: 5, speed: "standard" })).toBe("claude-opus-5-5");
    expect(cost("claude-opus-5-5 (fast)", { inTok: 1e6, out: 1e6 })).toBeCloseTo(48);   // 8 + 40
    expect(cost("claude-fable-5-2 (fast)", { inTok: 1e6, out: 1e6 })).toBeCloseTo(96);  // 16 + 80
    expect(cost("claude-opus-5-5 (fast)", { cacheRead: 1e6 })).toBeCloseTo(0.4);        // 8 × 0.05
  });

  // The same model on two cards must not be summed into one bucket: the report
  // prices each bucket at one rate.
  it("keeps a model's turns on different cards in separate per-model buckets", () => {
    const p = join(tmp(), "transcript-cards.jsonl");
    const turn = (u: any) => JSON.stringify({ message: { model: haiku, usage: u } });
    writeFileSync(p, [
      turn({ input_tokens: 1_000, output_tokens: 100 }),
      turn({ input_tokens: 500, cache_read_input_tokens: 150_000, output_tokens: 200 }),
    ].join("\n") + "\n");
    const u = readUsageByModel(p)!;
    expect(Object.keys(u.models).sort()).toEqual([haiku, `${haiku} (long prompt)`]);
    expect(u.models[haiku]!.inTok).toBe(1_000);
    expect(u.models[`${haiku} (long prompt)`]!.cacheRead).toBe(150_000);
    expect(u.tiers.cheapMain).toBe(151_800);   // both cards are still the delegated tier
    expect(u.tiers.topMain).toBe(0);
  });
  // The old budget read priced a whole tail at its last turn's card.
  it("prices each turn of a session at its own card", () => {
    const p = join(tmp(), "transcript-two-cards.jsonl");
    const turn = (input: number) => JSON.stringify({ message: { model: haiku, usage: { input_tokens: input, output_tokens: 0 } } });
    writeFileSync(p, [turn(50_000), turn(200_000)].join("\n") + "\n");
    expect(costOfModels(readUsageByModel(p)!.models)).toBeCloseTo(0.005 + 0.1, 9);   // 50K × $0.10/MTok + 200K × $0.50/MTok
  });
});

// BouzeCode's headline metric counts tokens consumed by the TOP-TIER model. Adopting
// it means YesChef has to tell frontier tokens apart from delegated ones, and main-thread
// tokens apart from subagent ones - isolation and delegation are different levers.
describe("model tier classification", () => {
  it("counts the frontier family as top-tier", () => {
    for (const m of ["claude-opus-5", "claude-opus-4-8", "claude-fable-5-1", "claude-mythos-5-1", "claude-fable-5-2", "claude-opus-5-5 (fast)", "opus"])
      expect(isTopTierModel(m)).toBe(true);
  });
  it("counts sonnet and haiku as delegated, not top-tier", () => {
    for (const m of ["claude-sonnet-5", "claude-sonnet-4-6", "claude-haiku-4-5-20251001", "claude-haiku-5-5", "claude-haiku-5-5 (long prompt)", "haiku", "sonnet"])
      expect(isTopTierModel(m)).toBe(false);
  });
  it("treats an unknown model as top-tier, so the metric never flatters itself", () => {
    expect(isTopTierModel("some-future-model")).toBe(true);
    expect(isTopTierModel(null)).toBe(true);
  });
});

describe("tier accounting across main and subagent transcripts", () => {
  function fixture(): string {
    const dir = tmp();
    const main = join(dir, "transcript.jsonl");
    const turn = (model: string, u: any) => JSON.stringify({ message: { model, usage: u } });
    writeFileSync(main, [
      turn("claude-opus-5", { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 5 }),
      turn("claude-haiku-4-5", { input_tokens: 1, output_tokens: 1 }),
    ].join("\n") + "\n");
    const sub = join(dir, "transcript", "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "agent-1.jsonl"), [
      turn("claude-haiku-4-5", { input_tokens: 1000, output_tokens: 50 }),
      turn("claude-opus-5", { input_tokens: 200, output_tokens: 10 }),
    ].join("\n") + "\n");
    return main;
  }

  it("splits tokens by tier and by thread", () => {
    const u = readUsageByModel(fixture())!;
    expect(u.tiers.topMain).toBe(135);     // 10 + 100 + 20 + 5
    expect(u.tiers.cheapMain).toBe(2);     // 1 + 1
    expect(u.tiers.topSide).toBe(210);     // 200 + 10, a subagent still on the frontier model
    expect(u.tiers.cheapSide).toBe(1050);  // 1000 + 50, the scout absorbing bulk
  });

  it("reports the top-tier total that BouzeCode's metric counts", () => {
    const u = readUsageByModel(fixture())!;
    expect(u.tiers.topMain + u.tiers.topSide).toBe(345);
  });

  // Isolation moves work off the main thread but NOT off the frontier model. Only
  // delegation to a cheaper model reduces the top-tier count, and the report must
  // not conflate the two.
  it("does not credit isolation as delegation", () => {
    const u = readUsageByModel(fixture())!;
    expect(u.tiers.topSide).toBeGreaterThan(0);
    const delegated = u.tiers.cheapMain + u.tiers.cheapSide;
    const topTier = u.tiers.topMain + u.tiers.topSide;
    expect(delegated).toBe(1052);
    expect(topTier).toBe(345);
  });
});

describe("shell invocation (run_tests)", () => {
  // Model what `cmd.exe /s /c` does to its command string: if the first char is
  // a quote, strip the first and last quote. The whole reason run_tests wraps the
  // command is so this strip recovers exactly the original — no lost leading quote.
  const cmdSlashS = (s: string) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);

  // VS Code hands the plugin `c:\proj`; a child spawned there sees that exact string
  // as its cwd, and vitest then finds no suites because its modules resolve under `C:\`.
  it("uppercases a lowercase Windows drive letter and leaves every other path alone", () => {
    expect(canonicalDrive("c:\\GIT\\YesChef")).toBe("C:\\GIT\\YesChef");
    expect(canonicalDrive("c:/GIT/YesChef")).toBe("C:/GIT/YesChef");
    expect(canonicalDrive("C:\\GIT\\YesChef")).toBe("C:\\GIT\\YesChef");
    expect(canonicalDrive("/home/me/proj")).toBe("/home/me/proj");
    expect(canonicalDrive("\\\\server\\share\\proj")).toBe("\\\\server\\share\\proj");
    expect(canonicalDrive("")).toBe("");
  });
  it.runIf(process.platform === "win32")("gives a child process the uppercase drive as its working directory", () => {
    const dir = tmp();
    const lower = dir.charAt(0).toLowerCase() + dir.slice(1);
    const sh = buildShellCommand(`"${process.execPath}" -e "process.stdout.write(process.cwd())"`);
    const run = (cwd: string) => spawnSync(sh.file, sh.args, { cwd, encoding: "utf8", windowsVerbatimArguments: sh.verbatim }).stdout;
    expect(run(lower).charAt(0)).toBe(lower.charAt(0));                  // the bug: the child inherits the lowercase string
    expect(run(canonicalDrive(lower)).charAt(0)).toBe(dir.charAt(0).toUpperCase());
  });

  it("uses /bin/sh -c and passes the command verbatim on POSIX", () => {
    const sh = buildShellCommand("npx vitest run", "linux");
    expect(sh).toEqual({ file: "/bin/sh", args: ["-c", "npx vitest run"], verbatim: false });
  });

  it("wraps the command for cmd.exe /d /s /c with verbatim args on Windows", () => {
    const sh = buildShellCommand("npm test", "win32");
    expect(sh.file).toBe("cmd.exe");
    expect(sh.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(sh.args[3]).toBe('"npm test"');
    expect(sh.verbatim).toBe(true);
  });

  it("survives cmd /s stripping for plain, quoted-path, and internal-quote commands", () => {
    for (const command of [
      "npm test",
      '"C:\\Program Files\\nodejs\\node.exe" script.js',   // starts with a quoted path
      'node "C:\\My Tests\\run.js" --flag',                 // internal quotes
      "pytest -q && echo done",                             // shell operator preserved
    ]) {
      const passedToCmd = buildShellCommand(command, "win32").args[3]!;
      expect(cmdSlashS(passedToCmd)).toBe(command);
    }
  });

  it("actually executes on the host and captures stdout", () => {
    const sh = buildShellCommand("echo yeschef-marker");
    // @types/node@18 omits windowsVerbatimArguments from the sync options type
    // (the async execFile the server uses has it); pass as any and stringify.
    const opts: any = { windowsVerbatimArguments: sh.verbatim, encoding: "utf8" };
    const out = String(execFileSync(sh.file, sh.args, opts));
    expect(out).toContain("yeschef-marker");
  });
});
