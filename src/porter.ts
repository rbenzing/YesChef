// CLI for /yeschef:porter — the user's own hands on the porter. Unlike the MCP
// tool the porter subagent uses, it may move any untracked file the user names,
// and it is the only way to empty the bin.
import { scan, renderScan, move, restore, emptyBin, renderMoves } from "./lib/porter.js";

const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const [action, ...rest] = process.argv.slice(2);
const noteAt = rest.indexOf("--note");
const note = noteAt >= 0 ? rest[noteAt + 1] : undefined;
const paths = noteAt >= 0 ? [...rest.slice(0, noteAt), ...rest.slice(noteAt + 2)] : rest;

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
    console.error("usage: porter scan | bin <path>… | store --note <text> <path>… | restore <path>… | empty");
    process.exit(1);
}
