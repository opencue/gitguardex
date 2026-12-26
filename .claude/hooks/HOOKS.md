# Hooks (Claude + Codex)

`.claude/hooks/` is the canonical source for the hook scripts:

- `post_edit_tracker.py`
- `skill_activation.py`
- `skill_guard.py`
- `skill_tracker.py`
- `abide_hook.js` — portable launcher for [abide](https://github.com/coldteadotai/abide)'s
  rule hooks; finds the `@coldtea/abide` package at run time so the committed
  settings entry carries no machine path (`--resolve` prints what it found).
- `git_awareness.cjs` — tells the agent what changed in its checkout and on
  GitHub. A link to `package/gitguardex/src/git/awareness.js`, so the CLI, the
  MCP server and the hook share one implementation; target repos get a copy.

`.codex/hooks/` contains relative symlinks back to the canonical files so
both harnesses execute the same code. Edit only the files under
`.claude/hooks/`; never edit through the `.codex/hooks/` path.

If a future repo target (e.g. Windows) cannot follow symlinks, replace the
symlinks with real copies and add a CI step that asserts their SHA1 matches
the canonical files.

## Git awareness

What the agent hears, and when:

| Event | Text |
| --- | --- |
| `SessionStart` | The whole picture: branch and base, commits not in the base, not pushed, behind; uncommitted files; pull request, checks, reviews; last commits. Again after a compaction. |
| `UserPromptSubmit` | Only what changed since the agent's last turn ended: commits, files or a branch switch by someone else, and news from GitHub. Nothing changed: no text. |
| `PostToolUse` (Bash) | Only news from GitHub that matter in the middle of a turn: checks failed or passed, a review, a comment, a conflict, a merge, someone else's push, a base that changed the same files. |
| `Stop` | Nothing. It remembers the checkout, so that the next prompt can tell the agent's own work from someone else's. |
| `Stop`, in the background | Claude Code only, after `gx pr subscribe`: wakes the session that subscribed on such news, for up to 4 hours after each turn, also when it stands in another checkout than the branch. Another session of the branch takes over an hour after that one is gone. |

- GitHub is asked with `gh api` in a detached process, at most every 2 minutes
  while checks run and every 5 otherwise. Only the first question of a session
  waits for the answer (3 seconds at most). It never fetches: no ref moves
  behind the agent's back. The pull request is looked up in the repository of
  `origin`, so one opened from a fork is not found.
- What GitHub said more than 10 minutes ago is told with its age. "All checks
  passed" is said only when none is red, running or unpaid and none was added
  since the last look.
- Comments are counted, never quoted: anyone can write them.
- Subagents get nothing; the news belongs to their parent.
- A subscribed branch keeps `claude -p` open for up to 30 seconds after its answer.
- State is in `<git common dir>/gitguardex-awareness/` and may be deleted.
- `gx context` and the MCP tool `my_context` return the same facts as `git`.

## Configuration

`skill_guard.py` enforces the multi-agent contract on PreToolUse events.

### Env vars

| Var | Purpose |
| --- | --- |
| `ALLOW_BASH_ON_NON_AGENT_BRANCH=1` | Bypass the shell-command guard. |
| `ALLOW_CODE_EDIT_ON_PROTECTED_BRANCH=1` | Bypass the protected-branch edit guard. |
| `ALLOW_CODE_EDIT_ON_PRIMARY_WORKTREE=1` | Allow agent edits in the primary worktree. |
| `GUARDEX_AGENT_BRANCH_PREFIXES` | Extra branch prefixes (comma- or space-separated) that count as agent-managed. `agent/` is always recognized. Example: `GUARDEX_AGENT_BRANCH_PREFIXES="claude/,codex/"`. |
| `GUARDEX_GIT_AWARENESS` | `0` turns git awareness off, `local` keeps it from asking GitHub. Also read from the `.env` of the worktree or of the main checkout. |
| `GUARDEX_ON` | Repo toggle. Falsy values disable every guard and git awareness. |
| `GUARDEX_PROTECTED_BRANCHES` | Additional protected branch names (comma- or space-separated). |

### Read-only allowlist

Even on non-agent / protected branches, `skill_guard.py` lets through
read-only shell commands so simple inspection (`git status`, `ls`, `cat`,
`gh pr view`, etc.) does not require setting an override. The full pattern
list lives in `SHELL_ALLOWED_SEGMENTS` inside `skill_guard.py`.

Mutating commands (`rm`, `git checkout main`, `git reset --hard`,
`git push origin main`, redirections that overwrite files, etc.) remain
blocked. To loosen the deny-list, change `skill_guard.py` directly and add
a regression test under `test/skill-guard-hook.test.js`.
