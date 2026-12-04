# /gx-status

Show the GitGuardex status of the current repo: branch, enforcement toggle,
worktree count, agent-branch list, pending findings, and protected-base
health.

```
gx status                # human-readable
gx status --json         # machine-readable
gx status --strict       # treat warnings as failures (exit 1 on any)
```

When status reports findings, run `/gx-doctor` to repair.
