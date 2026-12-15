---
description: Clear the pass — keep what agents left that is worth keeping, bin the rest, lose nothing
argument-hint: "[path… | restore <path>… | empty]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dist/porter.mjs" *), mcp__plugin_yeschef_yeschef__porter
---

The user wants the kitchen porter. Arguments: **$ARGUMENTS**

Pick the one case that matches the arguments:

- **`empty`**: run `node "${CLAUDE_PLUGIN_ROOT}/dist/porter.mjs" empty` and relay
  its line. This deletes what the bin holds; the user asked for it by typing it.
- **`restore <path>…`**: call `mcp__plugin_yeschef_yeschef__porter` with action
  "restore" and those paths. Relay what moved and what was refused.
- **Paths, with no keyword**: the user is naming files to clear, including ones
  no agent is on record as creating. For each, read the first 60 lines and decide
  whether it is worth keeping. Then run
  `node "${CLAUDE_PLUGIN_ROOT}/dist/porter.mjs" bin <path>…` for waste and
  `node "${CLAUDE_PLUGIN_ROOT}/dist/porter.mjs" store --note "<what it is and how to use it>" <path>…`
  for what is worth keeping. Files git tracks are refused: say so, do not work
  around it.
- **No arguments**: send the `porter` subagent with the ticket "Clear the pass."
  and relay its report. For the files under `ASK:`, ask the user which to bin,
  store or leave; move none of them before they answer.

Finish with one line: what was stored, what was binned, and that
`/yeschef:porter restore <path>` puts any of it back.
