# YesChef eval suite

Behavioral evals for the YesChef plugin, run with `claude plugin eval`.

YesChef's claim is about *process*, not output text: fewer turns, leaner context,
work routed to the right brigade member, nothing declared done unverified. These
cases therefore grade the **trace** (what the assistant did) at least as much as
the final message.

## Running

```bash
claude plugin eval . --scaffold                       # all cases, with/without ablation
claude plugin eval . --scaffold --case no-skill-*     # one case
claude plugin eval . --scaffold --ablation none --runs 1   # cheap iteration on graders
```

`--scaffold` is required. Every case asks about "this project", and a run starts
in an empty workspace: each case's `seed.sh` (through `seed-project.sh`) fills it
with the plugin's tracked files as of `HEAD`, without `evals/`, so the agent
cannot read the graders. Without the flag the agent is asked about an empty
folder and the scores mean nothing. The seed script needs `git` and `tar` on
`PATH`; Git Bash provides both on Windows.

Defaults are `runs: 3` per arm and a with/without ablation arm, so a full run is
~30 agent runs. Use `--ablation none --runs 1` while tuning graders. Add
`--no-publish` to keep the HTML report on this machine.

## Cases

| Case | Asserts |
|---|---|
| `multistep-opens-with-a-plan` | A multi-file task opens with batched discovery, then a goal and a concrete plan before code. |
| `exploration-stays-lean` | An exploration across several files gets a grounded answer from a bounded number of reads (at most 10: the hook wiring and its scripts, once each). Delegating it passes too, but is not required: at this size a batch of reads is the cheaper path. How many turns it took is in the report. |
| `no-skill-on-trivial-question` | **Discrimination guard** — a one-line lookup is answered directly and briefly, with no skill and no subagent. |
| `expeditor-before-done` | A completion claim is backed by an independent check and real evidence, with honest limits. |
| `research-fans-out` | An external question fans out to researchers and returns cited claims, answer first. |

`no-skill-on-trivial-question` is the most important case in the suite. The other
four can be satisfied by triggering more machinery; only this one fails if the
plugin over-triggers. Its graders use `arm: both` so they score in the no-plugin
arm too — a plugin that adds ceremony to trivial questions shows up as a
*negative* delta here.

## Grader conventions

- `arm: with-only` — plugin-fired indicators (brigade delegation). Excluded
  from the without-plugin arm so they don't inflate Δ.
- `arm: both` — assertions that must hold with or without the plugin (correct
  answers, honesty, no over-triggering).
- Unmarked graders are scored in both arms by the default rules.

Prefer free graders (`regex`, `tool_used`, `tool_order`, `file_exists`) over
`llm` where a deterministic check is possible; each `llm` grader costs ~3 judge
calls per run. An `llm` grader with `focus: trace` is also the least reliable kind
here: asked whether discovery was batched and nothing was read twice, the judges
failed runs that did exactly that, and they give no reasons to check.

## Note on `Bash`

These cases deliberately stay within the default read-only toolset
(`Read`/`Glob`/`Grep`/`Skill`/`Agent`), so no `--allow-tools` grant is needed.
That is partly by necessity: granting `Bash` requires an OS-level sandbox
backend, which **Windows native does not have** — Bash-granting evals are
refused there (use WSL2). Cases that need to execute the plugin's `dist/*.mjs`
entry points would have to run under WSL2 or Linux CI.

## What the suite does not assert

No case requires a skill to load. The two skills (`mise-en-place`, `brigade`)
are reference text a person loads by name; the model is not offered them. In
42 recorded sessions it never loaded either on its own, no eval run of the
released plugin loaded one, and rewording their descriptions did not change
that. The method reaches the model
through the house rules the SessionStart hook injects, which is what the cases
measure.

No case requires exploration to be delegated either. With the plugin loaded the
model read inline in every run of the exploration case, and again in three runs
of a 160K-character exploration where a hook prompted it to hand the rest to
the scout. The scripted services (`/yeschef:cook`,
`/yeschef:research`) are where delegation is driven by code, and they are not
covered here: an eval run does not start the plugin's MCP server and has no web
access, so `research-fans-out` cannot pass as written.

Results land in `evals/results/<timestamp>/` and are gitignored.
