#!/usr/bin/env node

// src/statusline.ts
import { readFileSync as readFileSync2, readdirSync as readdirSync2, statSync as statSync2 } from "node:fs";
import { join as join2 } from "node:path";

// src/lib/core.ts
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, appendFileSync, statSync, openSync, readSync, closeSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
var READS_RETENTION_MS = 60 * 6e4;
var RUNNING_MAX_AGE_MS = 6 * 36e5;
var safeId = (id) => id.replace(/[^\w-]/g, "");
var runningDir = (cwd2) => join(stateDir(cwd2), "running");
function subagentsRunning(cwd2, sessionId) {
  let n = 0;
  try {
    const dir = runningDir(cwd2);
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(`${safeId(sessionId)}.`)) continue;
      if (Date.now() - statSync(join(dir, f)).mtimeMs > RUNNING_MAX_AGE_MS) {
        try {
          unlinkSync(join(dir, f));
        } catch {
        }
        continue;
      }
      n++;
    }
  } catch {
  }
  return n;
}

// src/statusline.ts
function latestState(cwd2, sessionId) {
  try {
    const dir = stateDir(cwd2);
    if (sessionId) {
      const id = sessionId.replace(/[^\w-]/g, "");
      try {
        return { state: JSON.parse(readFileSync2(join2(dir, `${id}.json`), "utf8")), id };
      } catch {
      }
    }
    const files = readdirSync2(dir).filter((f) => f.endsWith(".json") && !f.startsWith("notes"));
    let best = null;
    for (const f of files) {
      const m = statSync2(join2(dir, f)).mtimeMs;
      if (!best || m > best.m) best = { f, m };
    }
    return best ? { state: JSON.parse(readFileSync2(join2(dir, best.f), "utf8")), id: best.f.replace(/\.json$/, "") } : null;
  } catch {
    return null;
  }
}
function pick(obj, paths) {
  for (const path of paths) {
    let cur = obj;
    for (const key of path.split(".")) cur = cur?.[key];
    if (cur !== void 0 && cur !== null) return cur;
  }
  return null;
}
var input = {};
try {
  input = JSON.parse(readFileSync2(0, "utf8"));
} catch {
}
var cwd = pick(input, ["workspace.current_dir", "cwd", "workspace.project_dir"]) ?? process.cwd();
var model = pick(input, ["model.display_name", "model.id", "model"]) ?? "";
var effort = pick(input, ["effort.level"]);
var cost = pick(input, ["cost.total_cost_usd", "total_cost_usd"]);
var ctxPct = pick(input, [
  "context.used_percent",
  "context.filled_percent",
  "context_window.used_percent",
  "context_usage_percent"
]);
var found = latestState(String(cwd), pick(input, ["session_id"]) ?? void 0);
var s = found?.state;
var parts = ["\u{1F468}\u200D\u{1F373} yeschef"];
if (model) {
  const name = String(model).toLowerCase().replace(/^claude[- ]?/, "");
  parts.push(typeof effort === "string" ? `${name} ${effort}` : name);
}
if (typeof ctxPct === "number") parts.push(`ctx ${Math.round(ctxPct)}%`);
if (typeof cost === "number") parts.push(`$${cost.toFixed(2)}`);
if (s) {
  const saved = s.compaction?.savedChars ?? 0;
  if (saved > 0) parts.push(`trimmed ~${saved >= 4e3 ? Math.round(saved / 4e3) + "k" : Math.round(saved / 4)} tok`);
  const blocked = (s.blocked?.loops ?? 0) + (s.blocked?.dupReads ?? 0);
  if (blocked > 0) parts.push(`86'd ${blocked}`);
  const cooks = subagentsRunning(String(cwd), found.id);
  if (cooks > 0) parts.push(`${cooks} cook${cooks > 1 ? "s" : ""} on`);
  if (s.paralysisTripped) parts.push("\u26A0 stalled");
}
process.stdout.write(parts.join(" | "));
