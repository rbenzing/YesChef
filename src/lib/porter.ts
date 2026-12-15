// The kitchen porter: what agents leave behind in the project, and where it goes.
//
// A ledger records each file an agent creates through the Write tool. The porter
// may move only those, and only while git does not track them: into the walk-in
// (kept, indexed) or the bin (waste). Nothing here deletes except emptyBin, which
// only the user's command reaches, so every move can be put back.
import { execFileSync } from "node:child_process";
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cooksRunning, ensureDir, stateDir } from "./core.js";

export const WALK_IN = ".yeschef/walk-in";
export const BIN = ".yeschef/bin";
const INDEX = `${WALK_IN}/INDEX.md`;
/** Never recorded, listed or moved: git's own data, Claude Code's settings, the porter's storage. */
const PROTECTED = new Set([".git", ".claude", ".yeschef"]);
const PORTER_TYPE = /(^|:)porter$/;
const LEDGER_COMPACT_BYTES = 512 * 1024;
const INDEX_HEAD = "# Walk-in\n\nFiles agents left behind that are worth keeping. Each sits under this folder at the path it had in the project.\n\n";

export interface Claim { path: string; by: string; ts: string }
export interface Leftover extends Claim { bytes: number }
export interface Scan {
  git: boolean;
  left: Leftover[];                              // created by an agent, not tracked: the porter may move these
  unclaimed: Array<{ path: string; bytes: number }>;   // untracked, origin unknown: the user's call
  stored: number;
  bin: { batches: number; files: number; bytes: number };
  busy: number;
}
export interface MoveResult {
  moved: Array<{ from: string; to: string }>;
  refused: Array<{ path: string; why: string }>;
}

// Windows hands hooks 8.3 short names (RUSSEL~1) and any drive-letter case; the
// real path is the one form both sides of a comparison can agree on.
// A path that is gone (a file already moved, a folder the move emptied) has no
// real path of its own, so resolve the deepest ancestor that exists and add the rest.
function real(p: string): string {
  const tail: string[] = [];
  for (let cur = resolve(p); ; ) {
    try { return join(realpathSync.native(cur), ...tail); } catch { /* not there: try its parent */ }
    const parent = dirname(cur);
    if (parent === cur) return resolve(p);
    tail.unshift(basename(cur));
    cur = parent;
  }
}
const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
const isProtected = (rel: string): boolean => PROTECTED.has(rel.split("/")[0]!);
const under = (path: string, dir: string): boolean => fold(path) === fold(dir) || fold(path).startsWith(fold(dir) + "/");
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
const sizeOf = (p: string): number => { try { return statSync(p).size; } catch { return 0; } };

/** Project-relative path with forward slashes, or null when `file` is not inside the project. */
export function relInProject(cwd: string, file: string): string | null {
  const abs = resolve(cwd, file);
  // The file may be gone or not written yet; its directory is what can be resolved.
  const rel = relative(real(cwd), join(real(dirname(abs)), basename(abs)));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

function filesUnder(dir: string, prefix = ""): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap((name) => {
    const p = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    try { return statSync(p).isDirectory() ? filesUnder(p, rel) : [rel]; } catch { return []; }
  });
}

// ---------- the ledger ----------

const ledgerPath = (cwd: string): string => join(stateDir(cwd), "porter-ledger.jsonl");

/** Called by the PostToolUse hook when a Write call created a file. Appending needs no lock. */
export function recordCreated(cwd: string, file: string, by: string): void {
  try {
    const rel = relInProject(cwd, file);
    if (!rel || isProtected(rel)) return;
    ensureDir(stateDir(cwd));
    appendFileSync(ledgerPath(cwd), JSON.stringify({ ts: new Date().toISOString(), path: rel, by }) + "\n");
  } catch { /* a lost claim leaves the file to the user, which is the safe side */ }
}

function readLedger(cwd: string): Map<string, Claim> {
  const claims = new Map<string, Claim>();
  let raw = "";
  try { raw = readFileSync(ledgerPath(cwd), "utf8"); } catch { return claims; }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line) as Claim;
      if (typeof c.path === "string") claims.set(fold(c.path), c);   // the latest claim on a path wins
    } catch { /* a torn line */ }
  }
  return claims;
}

// ---------- what git knows ----------

function git(cwd: string, args: string[]): string[] | null {
  try {
    const out = execFileSync("git", ["-c", "core.quotepath=off", ...args, "-z"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000, maxBuffer: 128 * 1024 * 1024,
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;   // not a repository, or no git: the ledger alone decides
  }
}

// ---------- scan ----------

export function walkInEntries(cwd: string): string[] {
  try {
    return readFileSync(join(cwd, INDEX), "utf8").split("\n").filter((l) => l.startsWith("- `"));
  } catch {
    return [];
  }
}

export function scan(cwd: string): Scan {
  const ledger = readLedger(cwd);
  const live = [...ledger.values()].filter((c) => !isProtected(c.path) && isFile(join(cwd, c.path)));
  const trackedList = git(cwd, ["ls-files"]);
  const tracked = new Set((trackedList ?? []).map(fold));
  const left = live
    .filter((c) => !tracked.has(fold(c.path)))
    .map((c) => ({ ...c, bytes: sizeOf(join(cwd, c.path)) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const claimed = new Set(left.map((c) => fold(c.path)));
  const unclaimed = (trackedList ? git(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? [] : [])
    .filter((p) => !isProtected(p) && !claimed.has(fold(p)))
    .map((p) => ({ path: p, bytes: sizeOf(join(cwd, p)) }));

  // Claims on files that were since committed or removed are dead weight: drop them once the ledger is large.
  try {
    if (statSync(ledgerPath(cwd)).size > LEDGER_COMPACT_BYTES) {
      writeFileSync(ledgerPath(cwd), left.map(({ path, by, ts }) => JSON.stringify({ ts, path, by }) + "\n").join(""));
    }
  } catch { /* no ledger yet */ }

  const binRoot = join(cwd, BIN);
  let batches = 0, files = 0, bytes = 0;
  for (const batch of batchesOf(cwd)) {
    batches++;
    for (const f of filesUnder(join(binRoot, batch))) { files++; bytes += sizeOf(join(binRoot, batch, f)); }
  }
  return {
    git: trackedList !== null, left, unclaimed, stored: walkInEntries(cwd).length,
    bin: { batches, files, bytes }, busy: cooksRunning(cwd, PORTER_TYPE),
  };
}

/** Bin batches, oldest first (their names are timestamps). */
function batchesOf(cwd: string): string[] {
  try {
    return readdirSync(join(cwd, BIN)).filter((n) => { try { return statSync(join(cwd, BIN, n)).isDirectory(); } catch { return false; } }).sort();
  } catch {
    return [];
  }
}

const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

export function renderScan(s: Scan, listMax = 60): string {
  const out: string[] = [];
  out.push(`LEFT BY AGENTS (${s.left.length}) - created by an agent, not tracked by git; store, bin or leave each:`);
  for (const l of s.left.slice(0, listMax)) out.push(`  ${l.path} · ${kb(l.bytes)} · ${l.by} · ${l.ts.slice(0, 10)}`);
  if (s.left.length > listMax) out.push(`  … ${s.left.length - listMax} more`);
  if (!s.git) {
    out.push("UNCLAIMED: not a git project, so files of unknown origin cannot be told from the user's own; none are listed.");
  } else {
    out.push(`UNCLAIMED (${s.unclaimed.length}) - untracked, origin unknown (a shell command, a script, or the user); only the user can send these: /yeschef:porter <path>`);
    for (const u of s.unclaimed.slice(0, listMax)) out.push(`  ${u.path} · ${kb(u.bytes)}`);
    if (s.unclaimed.length > listMax) out.push(`  … ${s.unclaimed.length - listMax} more`);
  }
  out.push(`WALK-IN: ${s.stored} file(s) kept${s.stored ? `, indexed in ${INDEX}` : ""}`);
  out.push(`BIN: ${s.bin.files} file(s), ${kb(s.bin.bytes)} in ${s.bin.batches} batch(es)${s.bin.files ? " - the user empties it with /yeschef:porter empty" : ""}`);
  if (s.busy) out.push(`BUSY: ${s.busy} other subagent(s) still running - store and bin are refused until they finish`);
  return out.join("\n");
}

// ---------- moving ----------

function storage(cwd: string, dir: string): void {
  const abs = join(cwd, dir);
  mkdirSync(abs, { recursive: true });
  // Kept and binned files must not turn into new untracked clutter, or get committed by `git add -A`.
  if (!existsSync(join(abs, ".gitignore"))) writeFileSync(join(abs, ".gitignore"), "*\n");
}

function moveFile(cwd: string, from: string, to: string): void {
  const src = join(cwd, from), dst = join(cwd, to);
  mkdirSync(dirname(dst), { recursive: true });
  try {
    renameSync(src, dst);
  } catch (e: any) {
    if (e?.code !== "EXDEV") throw e;
    copyFileSync(src, dst);
    unlinkSync(src);
  }
  // Directories the move emptied go too (rmdir refuses a directory that still holds something).
  const root = resolve(cwd);
  for (let d = dirname(src); d.startsWith(root + sep); d = dirname(d)) {
    try { rmdirSync(d); } catch { break; }
  }
}

function setIndexLine(cwd: string, rel: string, line: string | null): void {
  const lines = walkInEntries(cwd).filter((l) => !l.startsWith(`- \`${rel}\` `));
  if (line) lines.push(line);
  if (lines.length) writeFileSync(join(cwd, INDEX), INDEX_HEAD + lines.join("\n") + "\n");
  else try { unlinkSync(join(cwd, INDEX)); } catch { /* never written */ }
}

const batchId = (): string => new Date().toISOString().replace(/[:.]/g, "-");

/**
 * Move leftovers into the walk-in ("store") or the bin. A directory path takes
 * every eligible file beneath it. `any` widens what is eligible from the ledger
 * to all untracked files: it is set only by the CLI the user's command runs.
 */
export function move(cwd: string, paths: string[], dest: "store" | "bin", opts: { any?: boolean; note?: string } = {}): MoveResult {
  const result: MoveResult = { moved: [], refused: [] };
  const refuseAll = (why: string): MoveResult => ({ moved: [], refused: paths.map((path) => ({ path, why })) });
  const note = (opts.note ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (dest === "store" && !note) return refuseAll("store needs a note: one line saying what the file is and how to use it");
  const s = scan(cwd);
  if (s.busy) return refuseAll(`${s.busy} other subagent(s) still running: wait for them, or clear stale markers with /yeschef:eighty-six`);

  const origin = new Map<string, string>(s.left.map((l) => [l.path, l.by]));
  if (opts.any) for (const u of s.unclaimed) origin.set(u.path, "unknown");
  const batch = batchId();
  const date = new Date().toISOString().slice(0, 10);

  for (const path of paths) {
    const rel = relInProject(cwd, path);
    if (!rel) { result.refused.push({ path, why: "outside the project" }); continue; }

    if (under(rel, WALK_IN) && rel !== WALK_IN) {
      // A kept file that has gone stale: out of the walk-in, into the bin.
      if (dest !== "bin") { result.refused.push({ path, why: "already in the walk-in" }); continue; }
      const kept = filesUnder(join(cwd, WALK_IN)).filter((f) => f !== ".gitignore" && f !== "INDEX.md" && under(`${WALK_IN}/${f}`, rel));
      if (!kept.length) { result.refused.push({ path, why: "no such file in the walk-in" }); continue; }
      storage(cwd, BIN);
      for (const f of kept) {
        try {
          moveFile(cwd, `${WALK_IN}/${f}`, `${BIN}/${batch}/${f}`);
          setIndexLine(cwd, f, null);
          result.moved.push({ from: `${WALK_IN}/${f}`, to: `${BIN}/${batch}/${f}` });
        } catch (e: any) { result.refused.push({ path: `${WALK_IN}/${f}`, why: String(e?.code ?? e?.message ?? e) }); }
      }
      continue;
    }

    if (isProtected(rel)) { result.refused.push({ path, why: "protected (.git, .claude and .yeschef are never moved)" }); continue; }
    const matches = [...origin.keys()].filter((p) => under(p, rel));
    if (!matches.length) {
      const why = !existsSync(join(cwd, rel)) ? "no such file"
        : s.unclaimed.some((u) => under(u.path, rel)) ? "origin unknown: only the user can send it, with /yeschef:porter <path>"
          : "not a leftover: tracked by git, ignored, or not created by an agent";
      result.refused.push({ path, why });
      continue;
    }
    storage(cwd, dest === "store" ? WALK_IN : BIN);
    for (const p of matches) {
      const to = dest === "store" ? `${WALK_IN}/${p}` : `${BIN}/${batch}/${p}`;
      try {
        if (dest === "store" && existsSync(join(cwd, to))) {
          // An older copy is already kept under this path: it is replaced, not destroyed.
          storage(cwd, BIN);
          moveFile(cwd, to, `${BIN}/${batch}/${p}`);
        }
        moveFile(cwd, p, to);
        if (dest === "store") setIndexLine(cwd, p, `- \`${p}\` - ${note} (left by ${origin.get(p)}, ${date})`);
        result.moved.push({ from: p, to });
      } catch (e: any) {
        result.refused.push({ path: p, why: String(e?.code ?? e?.message ?? e) });   // EBUSY/EPERM: open in another program
      }
    }
  }
  return result;
}

/** Put a stored or binned file back at the path it came from. Takes either that path or the storage path. */
export function restore(cwd: string, paths: string[]): MoveResult {
  const result: MoveResult = { moved: [], refused: [] };
  // Everything the porter holds: the walk-in first, then the bin from the newest batch back.
  const held: Array<{ at: string; orig: string; kept: boolean }> = [
    ...filesUnder(join(cwd, WALK_IN)).filter((f) => f !== ".gitignore" && f !== "INDEX.md").map((f) => ({ at: `${WALK_IN}/${f}`, orig: f, kept: true })),
    ...batchesOf(cwd).reverse().flatMap((b) => filesUnder(join(cwd, BIN, b)).map((f) => ({ at: `${BIN}/${b}/${f}`, orig: f, kept: false }))),
  ];
  for (const path of paths) {
    const rel = relInProject(cwd, path);
    if (!rel) { result.refused.push({ path, why: "outside the project" }); continue; }
    let matches = isProtected(rel) ? held.filter((h) => under(h.at, rel)) : held.filter((h) => under(h.orig, rel));
    // The same path may sit in several places: take it from one, the walk-in before the newest batch.
    if (matches.length) {
      const first = matches[0]!;
      const source = first.kept ? WALK_IN : first.at.split("/").slice(0, 3).join("/");
      matches = matches.filter((h) => under(h.at, source));
    }
    if (!matches.length) { result.refused.push({ path, why: "not in the walk-in or the bin" }); continue; }
    for (const h of matches) {
      if (existsSync(join(cwd, h.orig))) { result.refused.push({ path: h.at, why: `something is at ${h.orig} now` }); continue; }
      try {
        moveFile(cwd, h.at, h.orig);
        if (h.kept) setIndexLine(cwd, h.orig, null);
        result.moved.push({ from: h.at, to: h.orig });
      } catch (e: any) { result.refused.push({ path: h.at, why: String(e?.code ?? e?.message ?? e) }); }
    }
  }
  return result;
}

/** Delete what the bin holds. The only deletion the porter has, and only the user's command reaches it. */
export function emptyBin(cwd: string): { files: number; bytes: number } {
  let files = 0, bytes = 0;
  for (const batch of batchesOf(cwd)) {
    const dir = join(cwd, BIN, batch);
    for (const f of filesUnder(dir)) { files++; bytes += sizeOf(join(dir, f)); }
    rmSync(dir, { recursive: true, force: true });
  }
  return { files, bytes };
}

export function renderMoves(r: MoveResult): string {
  const out = [`moved ${r.moved.length}, refused ${r.refused.length}`];
  for (const m of r.moved) out.push(`  ${m.from} -> ${m.to}`);
  for (const x of r.refused) out.push(`  REFUSED ${x.path}: ${x.why}`);
  return out.join("\n");
}
