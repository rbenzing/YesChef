import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Claude Code exposes a plugin's MCP tools as mcp__plugin_<plugin>_<server>__<tool>.
// A wrong name silently strips the tool from agent `tools:` allowlists and
// points the model at a tool that doesn't exist.
const ROOT = join(__dirname, "..");
const PREFIX = "mcp__plugin_yeschef_yeschef__";
const SCANNED = ["agents", "commands", "skills", "workflows", "src"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

const sources = SCANNED.flatMap((d) => files(join(ROOT, d))).map((p) => ({ p, text: readFileSync(p, "utf8") }));
const registered = new Set(
  [...readFileSync(join(ROOT, "src/mcp/server.ts"), "utf8").matchAll(/server\.tool\(\s*"(\w+)"/g)].map((m) => m[1]),
);

// The shell tool is Bash on POSIX and PowerShell on Windows. A matcher that names
// only one silently drops the guards and output compaction on the other platform.
describe("hook matchers", () => {
  it("name PowerShell wherever they name Bash", () => {
    const hooks = JSON.parse(readFileSync(join(ROOT, "hooks/hooks.json"), "utf8")).hooks as Record<string, Array<{ matcher?: string }>>;
    const matchers = Object.values(hooks).flat().flatMap((h) => (h.matcher ? [h.matcher.split("|")] : []));
    const withBash = matchers.filter((names) => names.includes("Bash"));
    expect(withBash.length).toBeGreaterThan(0);
    expect(withBash.filter((names) => !names.includes("PowerShell"))).toEqual([]);
  });
});

// The model never loaded either skill on its own (0 of 42 recorded sessions, and no
// eval run of the released plugin), so their descriptions cost every session for nothing.
// They are reference text a person loads by name; the house rules carry the method.
describe("skills", () => {
  it("are offered to the user only, not to the model", () => {
    const skills = sources.filter(({ p }) => p.endsWith("SKILL.md"));
    expect(skills.length).toBe(2);
    for (const { p, text } of skills) {
      expect(text.split(/^---$/m)[1], p).toMatch(/^disable-model-invocation: true$/m);
    }
  });
});

// A command that deletes must be typed by a person, never chosen by the model.
describe("commands that delete", () => {
  it("cannot be invoked by the model", () => {
    for (const name of ["eighty-six.md", "porter.md"]) {
      const text = readFileSync(join(ROOT, "commands", name), "utf8");
      expect(text.split(/^---$/m)[1], name).toMatch(/^disable-model-invocation: true$/m);
    }
  });
});

describe("plugin MCP tool references", () => {
  it("finds the registered tools", () => {
    expect([...registered].sort()).toEqual(["batch_digest", "folder_desc", "notes", "porter", "run_tests", "trace"]);
  });

  it("never uses a non-plugin yeschef MCP prefix", () => {
    const bad = sources.filter(({ text }) => /mcp__yeschef__/.test(text)).map(({ p }) => p);
    expect(bad).toEqual([]);
  });

  it("only references tools the server registers", () => {
    const unknown = sources.flatMap(({ p, text }) =>
      [...text.matchAll(new RegExp(`${PREFIX}(\\w+)`, "g"))].filter((m) => !registered.has(m[1])).map((m) => `${p}: ${m[0]}`),
    );
    expect(unknown).toEqual([]);
  });

  it("grants every agent the plugin tools its body tells it to use", () => {
    for (const { p, text } of sources.filter(({ p }) => p.includes(join(ROOT, "agents")))) {
      const tools = text.match(/^tools:(.*)$/m)?.[1] ?? "";
      const body = text.split(/^---$/m).slice(2).join("---");
      for (const [, tool] of body.matchAll(new RegExp(`${PREFIX}(\\w+)`, "g"))) {
        expect(tools, `${p} body uses ${tool}`).toContain(PREFIX + tool);
      }
    }
  });
});
