#!/usr/bin/env node

// src/lib/porter.ts
import { execFileSync } from "node:child_process";
import {
  appendFileSync as appendFileSync2,
  copyFileSync,
  existsSync as existsSync2,
  mkdirSync as mkdirSync2,
  readFileSync as readFileSync2,
  readdirSync as readdirSync2,
  realpathSync,
  renameSync as renameSync2,
  rmSync,
  rmdirSync,
  statSync as statSync2,
  unlinkSync as unlinkSync2,
  writeFileSync as writeFileSync2
} from "node:fs";
import { basename, dirname, isAbsolute, join as join2, relative, resolve as resolve2, sep } from "node:path";

// src/lib/core.ts
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, appendFileSync, statSync, readdirSync, unlinkSync } from "node:fs";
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
var runningDir = (cwd2) => join(stateDir(cwd2), "running");
function cooksRunning(cwd2, except) {
  let n = 0;
  try {
    const dir = runningDir(cwd2);
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > RUNNING_MAX_AGE_MS) continue;
      if (except?.test(readFileSync(p, "utf8"))) continue;
      n++;
    }
  } catch {
  }
  return n;
}

// src/lib/porter.ts
var WALK_IN = ".yeschef/walk-in";
var BIN = ".yeschef/bin";
var INDEX = `${WALK_IN}/INDEX.md`;
var PROTECTED = /* @__PURE__ */ new Set([".git", ".claude", ".yeschef"]);
var PORTER_TYPE = /(^|:)porter$/;
var LEDGER_COMPACT_BYTES = 512 * 1024;
var INDEX_HEAD = "# Walk-in\n\nFiles agents left behind that are worth keeping. Each sits under this folder at the path it had in the project.\n\n";
function real(p) {
  const tail = [];
  for (let cur = resolve2(p); ; ) {
    try {
      return join2(realpathSync.native(cur), ...tail);
    } catch {
    }
    const parent = dirname(cur);
    if (parent === cur) return resolve2(p);
    tail.unshift(basename(cur));
    cur = parent;
  }
}
var fold = (p) => process.platform === "win32" ? p.toLowerCase() : p;
var isProtected = (rel) => PROTECTED.has(rel.split("/")[0]);
var under = (path, dir) => fold(path) === fold(dir) || fold(path).startsWith(fold(dir) + "/");
var isFile = (p) => {
  try {
    return statSync2(p).isFile();
  } catch {
    return false;
  }
};
var sizeOf = (p) => {
  try {
    return statSync2(p).size;
  } catch {
    return 0;
  }
};
function relInProject(cwd2, file) {
  const abs = resolve2(cwd2, file);
  const rel = relative(real(cwd2), join2(real(dirname(abs)), basename(abs)));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}
function filesUnder(dir, prefix = "") {
  let names;
  try {
    names = readdirSync2(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const p = join2(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    try {
      return statSync2(p).isDirectory() ? filesUnder(p, rel) : [rel];
    } catch {
      return [];
    }
  });
}
var ledgerPath = (cwd2) => join2(stateDir(cwd2), "porter-ledger.jsonl");
function readLedger(cwd2) {
  const claims = /* @__PURE__ */ new Map();
  let raw = "";
  try {
    raw = readFileSync2(ledgerPath(cwd2), "utf8");
  } catch {
    return claims;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      if (typeof c.path === "string") claims.set(fold(c.path), c);
    } catch {
    }
  }
  return claims;
}
function git(cwd2, args) {
  try {
    const out = execFileSync("git", ["-c", "core.quotepath=off", ...args, "-z"], {
      cwd: cwd2,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15e3,
      maxBuffer: 128 * 1024 * 1024
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}
function walkInEntries(cwd2) {
  try {
    return readFileSync2(join2(cwd2, INDEX), "utf8").split("\n").filter((l) => l.startsWith("- `"));
  } catch {
    return [];
  }
}
function scan(cwd2) {
  const ledger = readLedger(cwd2);
  const live = [...ledger.values()].filter((c) => !isProtected(c.path) && isFile(join2(cwd2, c.path)));
  const trackedList = git(cwd2, ["ls-files"]);
  const tracked = new Set((trackedList ?? []).map(fold));
  const left = live.filter((c) => !tracked.has(fold(c.path))).map((c) => ({ ...c, bytes: sizeOf(join2(cwd2, c.path)) })).sort((a, b) => a.path.localeCompare(b.path));
  const claimed = new Set(left.map((c) => fold(c.path)));
  const unclaimed = (trackedList ? git(cwd2, ["ls-files", "--others", "--exclude-standard"]) ?? [] : []).filter((p) => !isProtected(p) && !claimed.has(fold(p))).map((p) => ({ path: p, bytes: sizeOf(join2(cwd2, p)) }));
  try {
    if (statSync2(ledgerPath(cwd2)).size > LEDGER_COMPACT_BYTES) {
      writeFileSync2(ledgerPath(cwd2), left.map(({ path, by, ts }) => JSON.stringify({ ts, path, by }) + "\n").join(""));
    }
  } catch {
  }
  const binRoot = join2(cwd2, BIN);
  let batches = 0, files = 0, bytes = 0;
  for (const batch of batchesOf(cwd2)) {
    batches++;
    for (const f of filesUnder(join2(binRoot, batch))) {
      files++;
      bytes += sizeOf(join2(binRoot, batch, f));
    }
  }
  return {
    git: trackedList !== null,
    left,
    unclaimed,
    stored: walkInEntries(cwd2).length,
    bin: { batches, files, bytes },
    busy: cooksRunning(cwd2, PORTER_TYPE)
  };
}
function batchesOf(cwd2) {
  try {
    return readdirSync2(join2(cwd2, BIN)).filter((n) => {
      try {
        return statSync2(join2(cwd2, BIN, n)).isDirectory();
      } catch {
        return false;
      }
    }).sort();
  } catch {
    return [];
  }
}
var kb = (bytes) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
function renderScan(s, listMax = 60) {
  const out = [];
  out.push(`LEFT BY AGENTS (${s.left.length}) - created by an agent, not tracked by git; store, bin or leave each:`);
  for (const l of s.left.slice(0, listMax)) out.push(`  ${l.path} \xB7 ${kb(l.bytes)} \xB7 ${l.by} \xB7 ${l.ts.slice(0, 10)}`);
  if (s.left.length > listMax) out.push(`  \u2026 ${s.left.length - listMax} more`);
  if (!s.git) {
    out.push("UNCLAIMED: not a git project, so files of unknown origin cannot be told from the user's own; none are listed.");
  } else {
    out.push(`UNCLAIMED (${s.unclaimed.length}) - untracked, origin unknown (a shell command, a script, or the user); only the user can send these: /yeschef:porter <path>`);
    for (const u of s.unclaimed.slice(0, listMax)) out.push(`  ${u.path} \xB7 ${kb(u.bytes)}`);
    if (s.unclaimed.length > listMax) out.push(`  \u2026 ${s.unclaimed.length - listMax} more`);
  }
  out.push(`WALK-IN: ${s.stored} file(s) kept${s.stored ? `, indexed in ${INDEX}` : ""}`);
  out.push(`BIN: ${s.bin.files} file(s), ${kb(s.bin.bytes)} in ${s.bin.batches} batch(es)${s.bin.files ? " - the user empties it with /yeschef:porter empty" : ""}`);
  if (s.busy) out.push(`BUSY: ${s.busy} other subagent(s) still running - store and bin are refused until they finish`);
  return out.join("\n");
}
function storage(cwd2, dir) {
  const abs = join2(cwd2, dir);
  mkdirSync2(abs, { recursive: true });
  if (!existsSync2(join2(abs, ".gitignore"))) writeFileSync2(join2(abs, ".gitignore"), "*\n");
}
function moveFile(cwd2, from, to) {
  const src = join2(cwd2, from), dst = join2(cwd2, to);
  mkdirSync2(dirname(dst), { recursive: true });
  try {
    renameSync2(src, dst);
  } catch (e) {
    if (e?.code !== "EXDEV") throw e;
    copyFileSync(src, dst);
    unlinkSync2(src);
  }
  const root = resolve2(cwd2);
  for (let d = dirname(src); d.startsWith(root + sep); d = dirname(d)) {
    try {
      rmdirSync(d);
    } catch {
      break;
    }
  }
}
function setIndexLine(cwd2, rel, line) {
  const lines = walkInEntries(cwd2).filter((l) => !l.startsWith(`- \`${rel}\` `));
  if (line) lines.push(line);
  if (lines.length) writeFileSync2(join2(cwd2, INDEX), INDEX_HEAD + lines.join("\n") + "\n");
  else try {
    unlinkSync2(join2(cwd2, INDEX));
  } catch {
  }
}
var batchId = () => (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
function move(cwd2, paths2, dest, opts = {}) {
  const result = { moved: [], refused: [] };
  const refuseAll = (why) => ({ moved: [], refused: paths2.map((path) => ({ path, why })) });
  const note2 = (opts.note ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (dest === "store" && !note2) return refuseAll("store needs a note: one line saying what the file is and how to use it");
  const s = scan(cwd2);
  if (s.busy) return refuseAll(`${s.busy} other subagent(s) still running: wait for them, or clear stale markers with /yeschef:eighty-six`);
  const origin = new Map(s.left.map((l) => [l.path, l.by]));
  if (opts.any) for (const u of s.unclaimed) origin.set(u.path, "unknown");
  const batch = batchId();
  const date = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  for (const path of paths2) {
    const rel = relInProject(cwd2, path);
    if (!rel) {
      result.refused.push({ path, why: "outside the project" });
      continue;
    }
    if (under(rel, WALK_IN) && rel !== WALK_IN) {
      if (dest !== "bin") {
        result.refused.push({ path, why: "already in the walk-in" });
        continue;
      }
      const kept = filesUnder(join2(cwd2, WALK_IN)).filter((f) => f !== ".gitignore" && f !== "INDEX.md" && under(`${WALK_IN}/${f}`, rel));
      if (!kept.length) {
        result.refused.push({ path, why: "no such file in the walk-in" });
        continue;
      }
      storage(cwd2, BIN);
      for (const f of kept) {
        try {
          moveFile(cwd2, `${WALK_IN}/${f}`, `${BIN}/${batch}/${f}`);
          setIndexLine(cwd2, f, null);
          result.moved.push({ from: `${WALK_IN}/${f}`, to: `${BIN}/${batch}/${f}` });
        } catch (e) {
          result.refused.push({ path: `${WALK_IN}/${f}`, why: String(e?.code ?? e?.message ?? e) });
        }
      }
      continue;
    }
    if (isProtected(rel)) {
      result.refused.push({ path, why: "protected (.git, .claude and .yeschef are never moved)" });
      continue;
    }
    const matches = [...origin.keys()].filter((p) => under(p, rel));
    if (!matches.length) {
      const why = !existsSync2(join2(cwd2, rel)) ? "no such file" : s.unclaimed.some((u) => under(u.path, rel)) ? "origin unknown: only the user can send it, with /yeschef:porter <path>" : "not a leftover: tracked by git, ignored, or not created by an agent";
      result.refused.push({ path, why });
      continue;
    }
    storage(cwd2, dest === "store" ? WALK_IN : BIN);
    for (const p of matches) {
      const to = dest === "store" ? `${WALK_IN}/${p}` : `${BIN}/${batch}/${p}`;
      try {
        if (dest === "store" && existsSync2(join2(cwd2, to))) {
          storage(cwd2, BIN);
          moveFile(cwd2, to, `${BIN}/${batch}/${p}`);
        }
        moveFile(cwd2, p, to);
        if (dest === "store") setIndexLine(cwd2, p, `- \`${p}\` - ${note2} (left by ${origin.get(p)}, ${date})`);
        result.moved.push({ from: p, to });
      } catch (e) {
        result.refused.push({ path: p, why: String(e?.code ?? e?.message ?? e) });
      }
    }
  }
  return result;
}
function restore(cwd2, paths2) {
  const result = { moved: [], refused: [] };
  const held = [
    ...filesUnder(join2(cwd2, WALK_IN)).filter((f) => f !== ".gitignore" && f !== "INDEX.md").map((f) => ({ at: `${WALK_IN}/${f}`, orig: f, kept: true })),
    ...batchesOf(cwd2).reverse().flatMap((b) => filesUnder(join2(cwd2, BIN, b)).map((f) => ({ at: `${BIN}/${b}/${f}`, orig: f, kept: false })))
  ];
  for (const path of paths2) {
    const rel = relInProject(cwd2, path);
    if (!rel) {
      result.refused.push({ path, why: "outside the project" });
      continue;
    }
    let matches = isProtected(rel) ? held.filter((h) => under(h.at, rel)) : held.filter((h) => under(h.orig, rel));
    if (matches.length) {
      const first = matches[0];
      const source = first.kept ? WALK_IN : first.at.split("/").slice(0, 3).join("/");
      matches = matches.filter((h) => under(h.at, source));
    }
    if (!matches.length) {
      result.refused.push({ path, why: "not in the walk-in or the bin" });
      continue;
    }
    for (const h of matches) {
      if (existsSync2(join2(cwd2, h.orig))) {
        result.refused.push({ path: h.at, why: `something is at ${h.orig} now` });
        continue;
      }
      try {
        moveFile(cwd2, h.at, h.orig);
        if (h.kept) setIndexLine(cwd2, h.orig, null);
        result.moved.push({ from: h.at, to: h.orig });
      } catch (e) {
        result.refused.push({ path: h.at, why: String(e?.code ?? e?.message ?? e) });
      }
    }
  }
  return result;
}
function emptyBin(cwd2) {
  let files = 0, bytes = 0;
  for (const batch of batchesOf(cwd2)) {
    const dir = join2(cwd2, BIN, batch);
    for (const f of filesUnder(dir)) {
      files++;
      bytes += sizeOf(join2(dir, f));
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return { files, bytes };
}
function renderMoves(r) {
  const out = [`moved ${r.moved.length}, refused ${r.refused.length}`];
  for (const m of r.moved) out.push(`  ${m.from} -> ${m.to}`);
  for (const x of r.refused) out.push(`  REFUSED ${x.path}: ${x.why}`);
  return out.join("\n");
}

// src/porter.ts
var cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
var [action, ...rest] = process.argv.slice(2);
var noteAt = rest.indexOf("--note");
var note = noteAt >= 0 ? rest[noteAt + 1] : void 0;
var paths = noteAt >= 0 ? [...rest.slice(0, noteAt), ...rest.slice(noteAt + 2)] : rest;
switch (action) {
  case "scan":
    console.log(renderScan(scan(cwd)));
    break;
  case "store":
  case "bin":
    console.log(renderMoves(move(cwd, paths, action, { any: true, note })));
    break;
  case "restore":
    console.log(renderMoves(restore(cwd, paths)));
    break;
  case "empty": {
    const { files, bytes } = emptyBin(cwd);
    console.log(`bin emptied: ${files} file(s), ${(bytes / 1024).toFixed(1)} KB deleted. The walk-in is untouched.`);
    break;
  }
  default:
    console.error("usage: porter scan | bin <path>\u2026 | store --note <text> <path>\u2026 | restore <path>\u2026 | empty");
    process.exit(1);
}
