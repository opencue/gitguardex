---
name: gitguardex
description: "Repo guardrail check and repair."
---

Use when working in a GitGuardex-managed repository or checking its guardrails.

1. Run `gx status` first. Use `gx setup` only if the repo isn't set up; use
   `gx doctor` if status reports drift, then verify with `gx status --strict`.
2. Before editing, follow the repo's worktree policy. To isolate changes, run
   `gx branch start "<task>" "<agent>" --base "<base>" --no-transfer`, then
   enter the printed worktree and claim the paths with `gx locks claim`.
3. Use `gx branch start --help` for worktree options and `gx ship --help`
   for gated delivery options.
