---
name: multistep-opens-with-a-plan
description: A non-trivial multi-file task should open with batched discovery and a concrete plan, instead of ad-hoc serial exploration.
tags: [smoke, method]
runs: 3
max_turns: 12
allowed_tools: [Read, Glob, Grep, Skill, Agent]
---

I want to add a `--dry-run` flag to this plugin's `eighty-six` command so it
reports what state files it *would* reset without deleting anything.

Work out what needs to change and lay out the plan before you touch any code.
