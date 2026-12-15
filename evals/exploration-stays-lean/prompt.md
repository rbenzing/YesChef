---
name: exploration-stays-lean
description: An exploration spanning several files should get a grounded answer from a bounded number of reads, each file once. Handing it to the scout is one way to pass, not the only one.
tags: [method, exploration]
runs: 3
max_turns: 12
allowed_tools: [Read, Glob, Grep, Skill, Agent]
---

Map how this plugin's hook system works end to end: which hook events are wired
up, which script handles each one, and which of them can block a tool call.
Give me the picture, not the source.
