// The porter moves files in a user's project, so most of what is tested here is
// what it must refuse. Each test gets a real git repository in a temp folder.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { recordCreated, scan, move, restore, emptyBin, renderScan, walkInEntries, relInProject, WALK_IN, BIN } from "../src/lib/porter.js";
import { markSubagent } from "../src/lib/core.js";

const DIST = resolve(__dirname, "..", "dist");
let home: string;
let cwd: string;
let savedHome: string | undefined;

const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
function put(rel: string, content = "x\n"): void {
  mkdirSync(dirname(join(cwd, rel)), { recursive: true });
  writeFileSync(join(cwd, rel), content);
}
/** A file an agent created through the Write tool. */
function left(rel: string, by = "yeschef:line-cook", content = "x\n"): void {
  put(rel, content);
  recordCreated(cwd, join(cwd, rel), by);
}
const has = (rel: string) => existsSync(join(cwd, rel));
const binned = () => readdirSync(join(cwd, BIN)).filter((n) => n !== ".gitignore");

beforeEach(() => {
  savedHome = process.env.YESCHEF_HOME;
  home = mkdtempSync(join(tmpdir(), "yeschef-porter-home-"));
  cwd = mkdtempSync(join(tmpdir(), "yeschef-porter-cwd-"));
  process.env.YESCHEF_HOME = home;
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  put("src/app.ts");
  put(".gitignore", "*.log\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.YESCHEF_HOME;
  else process.env.YESCHEF_HOME = savedHome;
});

describe("ledger", () => {
  function writeHook(input: Record<string, any>): void {
    execFileSync(process.execPath, [join(DIST, "post-tool.mjs")], {
      input: JSON.stringify({ session_id: "s1", cwd, hook_event_name: "PostToolUse", tool_name: "Write", ...input }),
      env: { ...process.env, YESCHEF_HOME: home, CLAUDE_PROJECT_DIR: cwd },
      encoding: "utf8",
    });
  }

  it("claims a file the Write tool created, for the agent that wrote it", () => {
    put("scratch/probe.mjs");
    writeHook({ agent_id: "a1", agent_type: "yeschef:line-cook", tool_input: { file_path: join(cwd, "scratch/probe.mjs") }, tool_response: { type: "create" } });
    expect(scan(cwd).left.map((l) => [l.path, l.by])).toEqual([["scratch/probe.mjs", "yeschef:line-cook"]]);
  });

  it("names the main conversation as the chef", () => {
    put("plan.md");
    writeHook({ tool_input: { file_path: join(cwd, "plan.md") }, tool_response: { type: "create" } });
    expect(scan(cwd).left[0]!.by).toBe("chef");
  });

  it("does not claim a file the Write tool only updated", () => {
    put("mine.md");
    writeHook({ tool_input: { file_path: join(cwd, "mine.md") }, tool_response: { type: "update" } });
    const s = scan(cwd);
    expect(s.left).toEqual([]);
    expect(s.unclaimed.map((u) => u.path)).toEqual(["mine.md"]);
  });

  it("does not claim files outside the project or in protected folders", () => {
    const outside = join(mkdtempSync(join(tmpdir(), "yeschef-porter-out-")), "x.txt");
    writeFileSync(outside, "x");
    put(".claude/settings.local.json", "{}");
    writeHook({ tool_input: { file_path: outside }, tool_response: { type: "create" } });
    writeHook({ tool_input: { file_path: join(cwd, ".claude/settings.local.json") }, tool_response: { type: "create" } });
    expect(scan(cwd).left).toEqual([]);
  });
});

describe("scan", () => {
  it("separates what agents left from what is tracked, gone, or of unknown origin", () => {
    left("debug.mjs");
    left("committed.ts");
    git("add", "committed.ts");                // staged counts as tracked: it is a deliverable now
    left("gone.txt");
    execFileSync(process.execPath, ["-e", "require('fs').unlinkSync(process.argv[1])", join(cwd, "gone.txt")]);
    put("users-wip.ts");                       // nobody is on record as creating this
    const s = scan(cwd);
    expect(s.left.map((l) => l.path)).toEqual(["debug.mjs"]);
    expect(s.unclaimed.map((u) => u.path)).toEqual(["users-wip.ts"]);
  });

  it("lists an ignored file an agent left, but not ignored files of unknown origin", () => {
    left("run.log");                           // *.log is ignored
    put("build.log");
    const s = scan(cwd);
    expect(s.left.map((l) => l.path)).toEqual(["run.log"]);
    expect(s.unclaimed).toEqual([]);
  });

  it("works from the ledger alone where there is no git repository", () => {
    cwd = mkdtempSync(join(tmpdir(), "yeschef-porter-nogit-"));
    left("notes.md");
    put("other.md");
    const s = scan(cwd);
    expect(s.git).toBe(false);
    expect(s.left.map((l) => l.path)).toEqual(["notes.md"]);
    expect(s.unclaimed).toEqual([]);
    expect(renderScan(s)).toContain("not a git project");
  });
});

describe("bin", () => {
  it("moves a leftover into a batch, keeps its content, and removes the folder it emptied", () => {
    left("scratch/out.txt", "yeschef:line-cook", "payload\n");
    const r = move(cwd, ["scratch/out.txt"], "bin");
    expect(r.refused).toEqual([]);
    expect(has("scratch")).toBe(false);
    const [batch] = binned();
    expect(readFileSync(join(cwd, BIN, batch!, "scratch/out.txt"), "utf8")).toBe("payload\n");
    expect(scan(cwd).bin).toMatchObject({ batches: 1, files: 1 });
  });

  it("refuses a tracked file, a file of unknown origin, a missing file, and anything outside or protected", () => {
    put("users-wip.ts");
    const r = move(cwd, ["src/app.ts", "users-wip.ts", "nope.txt", "../elsewhere.txt", ".git/config", "."], "bin");
    expect(r.moved).toEqual([]);
    expect(r.refused.map((x) => x.why)).toEqual([
      expect.stringContaining("not a leftover"),
      expect.stringContaining("origin unknown"),
      "no such file",
      "outside the project",
      expect.stringContaining("protected"),
      "outside the project",
    ]);
    expect(has("src/app.ts")).toBe(true);
    expect(has("users-wip.ts")).toBe(true);
    expect(has(".git/config")).toBe(true);
  });

  it("takes only the leftovers under a directory, leaving tracked and unknown files in it", () => {
    left("src/tmp-a.mjs");
    left("src/deep/tmp-b.mjs");
    put("src/users-wip.ts");
    const r = move(cwd, ["src"], "bin");
    expect(r.moved.map((m) => m.from).sort()).toEqual(["src/deep/tmp-b.mjs", "src/tmp-a.mjs"]);
    expect(has("src/app.ts")).toBe(true);
    expect(has("src/users-wip.ts")).toBe(true);
  });

  it("moves a file of unknown origin only when the user's own command asks", () => {
    put("out.txt");
    expect(move(cwd, ["out.txt"], "bin").moved).toEqual([]);
    expect(move(cwd, ["out.txt"], "bin", { any: true }).moved.length).toBe(1);
    expect(move(cwd, ["src/app.ts"], "bin", { any: true }).moved).toEqual([]);   // tracked: still refused
    expect(has("src/app.ts")).toBe(true);
  });

  it("is refused while another subagent is still running, but not because of the porter itself", () => {
    left("a.txt");
    markSubagent(cwd, "s1", "porter1", true, "yeschef:porter");
    expect(scan(cwd).busy).toBe(0);
    markSubagent(cwd, "s2", "cook1", true, "yeschef:line-cook");   // another session's cook counts too
    const r = move(cwd, ["a.txt"], "bin");
    expect(r.moved).toEqual([]);
    expect(r.refused[0]!.why).toContain("still running");
    expect(has("a.txt")).toBe(true);
    markSubagent(cwd, "s2", "cook1", false);
    expect(move(cwd, ["a.txt"], "bin").moved.length).toBe(1);
  });
});

describe("store", () => {
  it("keeps the file in the walk-in under its path and indexes it with the note and who left it", () => {
    left("tools/repro.mjs", "yeschef:line-cook");
    const r = move(cwd, ["tools/repro.mjs"], "store", { note: "Reproduces the tenant bug:\n node tools/repro.mjs" });
    expect(r.refused).toEqual([]);
    expect(has(`${WALK_IN}/tools/repro.mjs`)).toBe(true);
    const [line] = walkInEntries(cwd);
    expect(line).toContain("`tools/repro.mjs` - Reproduces the tenant bug: node tools/repro.mjs (left by yeschef:line-cook, ");
  });

  it("needs a note", () => {
    left("a.mjs");
    const r = move(cwd, ["a.mjs"], "store", { note: "  " });
    expect(r.refused[0]!.why).toContain("needs a note");
    expect(has("a.mjs")).toBe(true);
  });

  it("does not turn what it keeps or bins into new untracked files", () => {
    left("a.mjs");
    left("b.log");
    move(cwd, ["a.mjs"], "store", { note: "probe" });
    move(cwd, ["b.log"], "bin");
    expect(git("status", "--porcelain").trim()).toBe("");
    expect(scan(cwd).unclaimed).toEqual([]);
  });

  it("replaces an older kept copy by binning it, and indexes the path once", () => {
    left("probe.mjs", "yeschef:line-cook", "old\n");
    move(cwd, ["probe.mjs"], "store", { note: "first" });
    left("probe.mjs", "yeschef:line-cook", "new\n");
    move(cwd, ["probe.mjs"], "store", { note: "second" });
    expect(readFileSync(join(cwd, WALK_IN, "probe.mjs"), "utf8")).toBe("new\n");
    expect(walkInEntries(cwd).length).toBe(1);
    expect(walkInEntries(cwd)[0]).toContain("second");
    const [batch] = binned();
    expect(readFileSync(join(cwd, BIN, batch!, "probe.mjs"), "utf8")).toBe("old\n");
  });

  it("lets a kept file that has gone stale be binned, and drops its index line", () => {
    left("probe.mjs");
    move(cwd, ["probe.mjs"], "store", { note: "probe" });
    const r = move(cwd, [`${WALK_IN}/probe.mjs`], "bin");
    expect(r.moved.length).toBe(1);
    expect(walkInEntries(cwd)).toEqual([]);
    expect(has(`${WALK_IN}/probe.mjs`)).toBe(false);
  });
});

describe("restore", () => {
  it("puts a binned file and a kept file back where they came from", () => {
    left("scratch/out.txt", "chef", "payload\n");
    left("tools/repro.mjs");
    move(cwd, ["scratch/out.txt"], "bin");
    move(cwd, ["tools/repro.mjs"], "store", { note: "repro" });
    const r = restore(cwd, ["scratch/out.txt", "tools/repro.mjs"]);
    expect(r.refused).toEqual([]);
    expect(readFileSync(join(cwd, "scratch/out.txt"), "utf8")).toBe("payload\n");
    expect(has("tools/repro.mjs")).toBe(true);
    expect(walkInEntries(cwd)).toEqual([]);
    expect(scan(cwd).bin.files).toBe(0);
  });

  it("accepts the storage path too", () => {
    left("a.txt");
    const { moved } = move(cwd, ["a.txt"], "bin");
    expect(restore(cwd, [moved[0]!.to]).moved).toEqual([{ from: moved[0]!.to, to: "a.txt" }]);
  });

  it("refuses to overwrite what is at the original path now", () => {
    left("a.txt", "chef", "old\n");
    move(cwd, ["a.txt"], "bin");
    put("a.txt", "new\n");
    const r = restore(cwd, ["a.txt"]);
    expect(r.moved).toEqual([]);
    expect(r.refused[0]!.why).toContain("something is at a.txt now");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("new\n");
  });

  it("says so when the porter holds nothing under that path", () => {
    expect(restore(cwd, ["never.txt"]).refused[0]!.why).toContain("not in the walk-in or the bin");
  });
});

describe("empty", () => {
  it("deletes what the bin holds and nothing else", () => {
    left("a.log");
    left("keep.mjs");
    move(cwd, ["a.log"], "bin");
    move(cwd, ["keep.mjs"], "store", { note: "keep" });
    expect(emptyBin(cwd).files).toBe(1);
    expect(binned()).toEqual([]);
    expect(has(`${WALK_IN}/keep.mjs`)).toBe(true);
    expect(has("src/app.ts")).toBe(true);
    expect(emptyBin(cwd)).toEqual({ files: 0, bytes: 0 });
  });
});

describe("command line", () => {
  const cli = (...args: string[]) => execFileSync(process.execPath, [join(DIST, "porter.mjs"), ...args], {
    env: { ...process.env, YESCHEF_HOME: home, CLAUDE_PROJECT_DIR: cwd }, encoding: "utf8",
  });

  it("scans, bins a file the user names, and empties the bin", () => {
    left("probe.mjs");
    put("out.txt");
    const report = cli("scan");
    expect(report).toContain("LEFT BY AGENTS (1)");
    expect(report).toContain("UNCLAIMED (1)");
    expect(cli("bin", "out.txt")).toContain("moved 1, refused 0");
    expect(cli("store", "--note", "probe for the cache", "probe.mjs")).toContain("moved 1, refused 0");
    expect(cli("empty")).toContain("bin emptied: 1 file(s)");
    expect(has(`${WALK_IN}/probe.mjs`)).toBe(true);
  });

  it("exits non-zero on an unknown action", () => {
    expect(() => cli("purge")).toThrow();
  });
});

describe("relInProject", () => {
  it("returns a forward-slash relative path, or null outside the project", () => {
    expect(relInProject(cwd, join(cwd, "a", "b.txt"))).toBe("a/b.txt");
    expect(relInProject(cwd, "a/../../x.txt")).toBeNull();
    expect(relInProject(cwd, tmpdir())).toBeNull();
  });
});
