# GitGuardex

GitGuardex coordinates isolated agent worktrees, file ownership, verification
and PR-only merges.

```sh
npm install -g @imdeadpool/guardex
gx --help
```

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

## Agent handoffs

Run `gx codex install` or `gx claude install` to wire session-close cleanup.
In Codex, accept the new hook in `/hooks`. A supported client’s `SessionEnd`
event makes clean local claims made under that client’s session ID available
for another explicit claim, not on every completed turn. Guardex checks all
source worktrees before and after one acquisition point. Changes that
invalidate a check keep the original claim. Guardex serializes ownership
operations, not direct filesystem edits or Git commands outside Guardex.
Dirty files, directory claims (including checked-out submodules), pending
handoffs, shared Git locks, and claims without an
unambiguous owner session stay locked. If the client cannot deliver the close
hook (for example after a forced kill), the normal lock maintenance commands
still apply.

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
