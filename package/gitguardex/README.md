# GitGuardex

GitGuardex coordinates isolated agent worktrees, file ownership, verification
and PR-only merges.

```sh
npm i -g gitguardex
gx --help
```

Upgrading from the old scoped package? Run `npm uninstall -g @imdeadpool/guardex`
first, so the two `gx` commands do not conflict.

Run `gx install-agent-skills` once to install the bundled GitGuardex skill
globally for Codex and Claude Code.

See the [project README](https://github.com/opencue/gitguardex#readme) for setup
and workflows, and the [repository](https://github.com/opencue/gitguardex)
for source and contributing information.

## PR impact and risk

`gx pr-review` asks the selected review model for the magnitude of each benefit
or risk, with a reason and a changed-diff line. The strongest supported
benefit and risk set independent 1–100 scores, for example **Impact: 63/100 ·
Risk: 21/100**. A benefit cannot lower a risk score. The risk score describes
severity if it happens; the row reports the estimated likelihood separately.
Missing evidence is **not established**, not zero or a default 50. These
estimates are advisory, not measurements or merge verdicts.

Use the repository's posting review gate or `gx pr-review --post` to make
the scores visible in GitHub. When both scores are supported and the PR is
current and writable, its title gets an `[I63 R21]`-style prefix.

## Git awareness

With `gx claude install` or `gx codex install`, an agent knows its checkout
without asking. A session starts with the branch, its base, unpushed and
uncommitted work, the pull request and its checks. Afterwards it hears only what
changed without it: your commits and edits between two turns, a failed check, a
review, a conflict, a merge, or a base that changed the same files.

```sh
gx pr subscribe    # Claude Code: wake the idle session when its PR needs it
gx pr unsubscribe
gx context         # the same facts as JSON, under "git"
```

GitHub is asked in the background with `gh`, and nothing is fetched. Set
`GUARDEX_GIT_AWARENESS=local` in the environment or the repo's `.env` to stay
offline, or `0` to turn it off.

## Agent handoffs

Install with `gx codex install` (accept the hook in `/hooks`) or
`gx claude install`. On `SessionEnd`, not at turn end, clean local claims owned
by that session become reclaimable. Guardex rechecks source worktrees during
acquisition but cannot serialize external edits. Dirty files, directories
(including submodules), pending handoffs, shared Git locks, and ambiguous owners
stay locked. Use normal lock maintenance if the close hook never runs.

- Request a contested file with `gx locks handoff-request -- <path>`. The owner
  sees it in `gx agents inbox`, or can run `gx locks handoffs --mine` without a
  registered agent session. The request stays visible across session restarts
  while the original lock is current.
- From the owner worktree, `gx locks handoff-ack <id>` marks the request as seen.
  Only `gx locks handoff-approve <id>` can transfer the lock. These commands
  are for local worktrees, not shared Git locks.
- Send a merge-ready signal with
  `gx agents send --session <id> --pr 123 --merge-ready --message "Verified locally; please check the gates"`.
  It is a sender's advisory for the observed head of an open, non-draft PR,
  not a passing review or a merge command.

## Upstream projects

These GitHub star badges update automatically. The coordination references
inspire GitGuardex's native implementation; they are not required dependencies.

| Project | GitHub stars | What GitGuardex uses |
| --- | --- | --- |
| [Coordinaut](https://github.com/LevDomasnih/coordinaut) | [![Coordinaut stars](https://img.shields.io/github/stars/LevDomasnih/coordinaut?style=flat)](https://github.com/LevDomasnih/coordinaut/stargazers) | Inspiration: show pending file handoffs in the owner's inbox. |
| [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) | [![MCP Agent Mail stars](https://img.shields.io/github/stars/Dicklesworthstone/mcp_agent_mail_rust?style=flat)](https://github.com/Dicklesworthstone/mcp_agent_mail_rust/stargazers) | Inspiration: acknowledge receipt separately from transferring ownership. |
| [Gas Town](https://github.com/gastownhall/gastown) | [![Gas Town stars](https://img.shields.io/github/stars/gastownhall/gastown?style=flat)](https://github.com/gastownhall/gastown/stargazers) | Inspiration: a typed merge-ready signal, without importing its merge queue. |
| [BugHunter](https://github.com/codexstar69/bug-hunter) | [![BugHunter stars](https://img.shields.io/github/stars/codexstar69/bug-hunter?style=flat)](https://github.com/codexstar69/bug-hunter/stargazers) | Adapted approach for an optional, diff-only bug pass whose findings block gated merges. |
| [Worktrunk](https://github.com/max-sixty/worktrunk) | [![Worktrunk stars](https://img.shields.io/github/stars/max-sixty/worktrunk?style=flat)](https://github.com/max-sixty/worktrunk/stargazers) | Adapted worktree navigation, lifecycle hooks, and ignored-file selection. |
| [abide](https://github.com/coldteadotai/abide) | [![abide stars](https://img.shields.io/github/stars/coldteadotai/abide?style=flat)](https://github.com/coldteadotai/abide/stargazers) | Optional integration: checks changes against repository instructions. |
| [ccusage](https://github.com/ccusage/ccusage) | [![ccusage stars](https://img.shields.io/github/stars/ccusage/ccusage?style=flat)](https://github.com/ccusage/ccusage/stargazers) | Optional backend for reading local usage logs via `gx usage`. |

## Release notes

See the [GitHub releases](https://github.com/opencue/gitguardex/releases).
