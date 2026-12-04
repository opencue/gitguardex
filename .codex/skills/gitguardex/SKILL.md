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

## Finish checklist in Codex

Before `gx finish`, `gx ship`, or `gx branch finish`, show a compact `### 🚀 GX Finish · N/8` card with branch → base, active stage, elapsed time, and an emoji checklist for Prepare, Preflight, PR, AI review, Autofix, CI, Merge, and Cleanup. Start with a short initial yield and poll every 15-30 seconds. Update from `[gx:finish]` transitions or the private `.omx/state/finish-runs/*.jsonl` stream; during a quiet stage, refresh its name and elapsed time at most every 30 seconds. Never leave only **Working** or **Waiting for background terminal**, never start a duplicate finish, and only check off stages backed by terminal evidence. Keep `🏁 Cleanup` neutral because cleanup is best-effort; surface warnings instead of showing `✅` unconditionally.
