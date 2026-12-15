# 👨‍🍳 YesChef

<div align="center">

[![Build](https://img.shields.io/github/actions/workflow/status/rbenzing/YesChef/release.yml?style=for-the-badge)](https://github.com/rbenzing/YesChef/actions/workflows/release.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg?style=for-the-badge)](https://www.apache.org/licenses/LICENSE-2.0)
[![Platform](https://img.shields.io/badge/platform-Claude%20Code-lightgrey?style=for-the-badge)](https://claude.ai)
[![Release](https://img.shields.io/github/v/release/rbenzing/YesChef?style=for-the-badge)](https://github.com/rbenzing/YesChef/releases/latest)
[![Node](https://img.shields.io/badge/node-%3E=%2018-green?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/russellbenzing)

**A kitchen-brigade AI harness for Claude Code — token thrift, clean context, autonomous service.**

YesChef ports the methodology of [BouzéCode](https://simon-free.github.io/bouzecode/) — a standalone harness whose author reports ~10x fewer top-tier-model tokens on an informal 5-task trial — into a Claude Code plugin: disciplined hooks, a bundled MCP server for token-cheap tools, a subagent brigade for context isolation, and scripted workflows for orchestration. **YesChef's own reduction is not yet measured** — BouzéCode owns its whole agent loop, and a plugin cannot rewrite message history or force tool calls, so expect a smaller multiple. See [DESIGN.md](DESIGN.md) for the methodology mapping, structural gaps, and tracked unknowns.

[Features](#-features) • [Install](#-install) • [What's in the kitchen](#whats-in-the-kitchen) • [Configuration](#configuration) • [Development](#development) • [License](#license)

</div>

---

## Why

Agentic context grows quadratically: every turn resends the whole history, so a single 5,000-token dump costs you 5,000 tokens × every remaining turn. YesChef attacks all four levers at once:

1. **Fewer turns** — batch discipline, folder indexing, one-call batch discovery
2. **Less context** — results compacted *before* they land; bulk work isolated in subagents
3. **Less output** — act once you know enough; compact digests from every subagent
4. **No wasted motion** — loop detection, duplicate-read blocking, paralysis abort, don't-stop-early guard

---

## ✨ Features

- Token-thrift MCP tools and pre-indexed folder digests
- Subagent brigade for isolated bulk work (scout, line-cook, expeditor, researcher), plus a sous-chef that studies how the brigade behaved and tunes it, and a porter that clears up what agents leave behind
- Hook points: session-start, user-prompt, pre-tool, post-tool, stop, compact, subagent, session-end
- Loop guard, duplicate-read guard, stop guard, and configurable enforcement dials
- Workflows: scripted Discover→Plan→Cook→Verify and Research→Cross-check→Synthesize
- Compacting and batching to keep main context small and useful

---

## 📦 Install

**From the Claude Code plugin marketplace:**

```
/plugin marketplace add rbenzing/YesChef
/plugin install yeschef@yeschef
```

**From a private Git URL:**

```
/plugin marketplace add https://github.com/rbenzing/YesChef
/plugin install yeschef@yeschef
```

**Local development (no install):**

```
claude --plugin-dir /path/to/yeschef
```

Requires Claude Code ≥ 2.1 and Node ≥ 18. No install step — all hook/MCP bundles are pre-built and dependency-free.

Optional statusline (context %, cost, tokens trimmed, waste blocked): add to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"<path-to-installed-plugin>/dist/statusline.mjs\""
  }
}
```

---

## What's in the kitchen

| Layer | Pieces | What it does |
|---|---|---|
| **Hooks** | session-start, user-prompt, pre-tool, post-tool, stop, compact, subagent, session-end | Seed house rules; short reminder; loop guard; duplicate-read blocking |
| **MCP tools** | `folder_desc`, `batch_digest`, `notes`, `run_tests`, `trace`, `porter` | Pre-indexed repo tree in a few hundred tokens; many glob/grep/read ops in ONE call; shared mise-en-place scratchpad; compacted test runs; a per-agent behavior digest of a session; finding, keeping or binning the files agents left in the project (it moves, never deletes) |
| **Brigade** (subagents) | `scout` (haiku, read-only), `line-cook`, `expeditor`, `researcher`, `sous-chef`, `porter` (haiku, no shell) | Bulk exploration/implementation/verification/research in isolated contexts — results compacted before returning. `sous-chef` reviews how the brigade behaved, from transcripts and telemetry, and proposes fixes. `porter` clears the scratch scripts, logs and stray notes agents created: worth keeping goes to `.yeschef/walk-in/` with an index, waste to `.yeschef/bin/`, durable findings into the notes |
| **Workflows** | `full-service.js`, `research-service.js` | Scripted Discover→Plan→Cook→Verify and Angles→Sweep→Cross-check→Synthesize; intermediate results live in script variables |
| **Skills** | `mise-en-place`, `brigade` | The methodology and delegation playbook |
| **Commands** | `/yeschef:prep`, `/yeschef:cook`, `/yeschef:research`, `/yeschef:iterate`, `/yeschef:report`, `/yeschef:eighty-six`, `/yeschef:porter` | Prep the kitchen · full coding service · cited research service · iterations · reporting · abort · clean up after agents (`restore <path>` puts a file back; only `empty` deletes) |

---

## Three service modes

- **Coding** — `/yeschef:cook <task>`: scout digests, tickets planned with disjoint file sets, line-cooks implement in parallel, expeditor gates the result.
- **Research** — `/yeschef:research <question>`: 2–4 angles fan out to researchers; non-solid claims are adversarially cross-checked; you get one cited report.
- **Iterations** — `/yeschef:iterate`: works the notes plan checklist item by item, each verified before check-off, bounded by loop/paralysis/budget guards.

---

## Configuration

`.yeschef.json` in your project (or `~/.claude/yeschef/config.json`), merged over defaults. Every guard has a dial: `"off" | "warn" | "block"`.

```json
{
  "enforcement": { "loopGuard": "block", "duplicateReadGuard": "warn", "stopGuard": "block" },
  "truncation": { "maxLines": 200, "maxChars": 8000, "headLines": 80, "tailLines": 10 },
  "paralysis": { "progresslessToolCalls": 36 },
  "budget": { "usd": 5.00, "warnAt": 0.75, "wrapUpAt": 0.9 },
  "reminder": { "enabled": true },
  "telemetry": { "enabled": true },
  "pricing": { "models": { "opus-5-5": [4, 20] } }
}
```

`pricing` overrides are merged key by key over the built-in table (`[input, output]` $/MTok, matched as a substring of the model id, longest key first). The defaults, including per-model cache-read rates and the long-prompt and fast-mode rate cards, live in `DEFAULTS.pricing` in [src/lib/core.ts](src/lib/core.ts); only list the models you need to change.

Session state and telemetry live under `~/.claude/yeschef/` — nothing is written into your repos. `/yeschef:report` aggregates the log; figures are estimates, not billing data.

---

## Development

```
npm ci
npm run verify   # type-check + build dist/ + run tests (incl. hook smoke tests)
```

`dist/` is committed on purpose: marketplace installs are git clones with no
install step. Rebuild and commit `dist/` with any `src/` change — CI fails if the
committed bundles are stale. Test locally with `claude --plugin-dir .` from a
scratch project, and validate the manifests with `claude plugin validate . --strict`.

### Releasing

Marketplace entries here use `"source": "./"`, which Claude Code resolves to the
**default branch** — installs are git clones, not release downloads. Two
consequences:

- **Bumping `version` in `.claude-plugin/plugin.json` is what ships an update.**
  Users only receive changes when that field changes, so a fix merged to `main`
  without a version bump stays invisible to anyone who already installed.
- **Tags and GitHub Releases are changelog/audit only.** The release ZIP is a
  convenience artifact for manual installs; no installer fetches it.

To cut a release:

1. `npm version <version> --no-git-tag-version` (updates `package.json` and
   `package-lock.json`), then set the same `version` in
   `.claude-plugin/plugin.json` (CI enforces that all three match).
2. `npm run verify` and commit, including any rebuilt `dist/`.
3. Tag and push: `git tag v<version> && git push origin main --tags`.

The tag must equal `v<plugin.json version>` or the release job fails.

---

## Honesty notes

- Token/cost numbers are **estimates** (transcript usage + a rough price table).
- A plugin cannot rewrite message history, control prompt-cache block order, or force tool calls — see [DESIGN.md §3-4](DESIGN.md) for the full gap list and tracked unknowns.
- Subagents and workflows trade *total* tokens for *clean main context*; YesChef squeezes their cost back down with cheap-model routing, pre-indexing, and digest contracts — but a workflow run is still a fan-out. Scale it to the task.

---

## License

YesChef is licensed under the [Apache-2.0](LICENSE) license.

---

## 👤 About the Author

Built by **Russell Benzing**. Methodology credit: [BouzéCode](https://github.com/Simon-Free/bouzecode).

---

## 🆘 Support

- **Issues**: https://github.com/rbenzing/YesChef/issues
- **Releases**: https://github.com/rbenzing/YesChef/releases

If YesChef is useful to you, you can support the work:

<div align="center">

[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/russellbenzing)

</div>
