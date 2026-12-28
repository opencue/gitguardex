---
name: gitguardex
description: "Use for GitGuardex branch/worktree safety, agent coordination, file ownership, gated PR finishing, and publishing PR impact and risk to GitHub."
---

Use when a GitGuardex-managed repository needs safe edits or multi-agent coordination.

## Quick start

1. Run `gx status` first. Use `gx setup` only if the repo isn't set up; use
   `gx doctor` if status reports drift, then verify with `gx status --strict`.
2. Follow the repo's worktree policy below. For an isolated lane, run
   `gx branch start "<task>" "<agent>" --base "<base>" --no-transfer`,
   enter the printed worktree, and run
   `gx locks claim --branch "<agent-branch>" <file...>` before editing.
3. Run focused checks, then use the repo's gated finish workflow. Use
   `gx branch start --help` or `gx ship --help` to see the available options.

Before starting a feature, run `gx overlap <word...>`: it lists open branches of other
sessions about it. Plain `gx overlap` lists the ones that change the same files as yours;
`gx run-heavy` prints that by itself. Read a listed branch before you go on.

`gx land --title "<title>" --body-file <file>` lands a finished, committed branch in a clone that has
`guardex.landCheck` set (`gx land --dry-run` shows it): checks and review on the same commit, then the
pull request and the merge. Exit 3: merge the base and fix the conflict yourself; 96: no result, run it again.
With `--draft` nobody waits: it opens a draft pull request and returns at once, the rest goes on in the
background, and only a green branch is merged. Leave that worktree as it is and start the next task in
another one. What stops it is a comment on the pull request: fix the branch, run `gx land --draft` again.

On Linux, use `gx run-heavy -- <command> [args...]` for foreground builds,
typechecks and full test suites. Codex and Claude share the same local RAM-based
queue; `gx queue` shows what each job waits for. Leave lightweight reads
and edits unwrapped. Exit 75 with `Heavy job not started before timeout` means
it never ran: run the same command again and it keeps its place. For any other exit 75,
do not retry blindly: it is the command's own failure, or the memory scope is missing
(`gx mem-doctor`). When gx prints `SKIP ALLOWED` (10 minutes of waiting
in total), you may continue without that check. Report it as not run, never as
passed, and never skip it before a release or deploy.

## Choose the lane before editing

Worktree policy is strict `always` unless the repo opts into `adaptive` with
`GUARDEX_WORKTREE_MODE=adaptive` in `.env` or
`git config --local multiagent.worktreeMode adaptive`.

1. Run `gx status`. In adaptive mode, also inspect `list_agents` (or
   `gx mcp list-agents --no-prs`), the current dirty paths, and `who_owns` for
   every intended file.
2. Stay on the current checkout only for bounded, single-agent work with no
   competing writer, claimed target, or dirty-path overlap.
3. Pivot to a new isolated lane when the task is substantial/long-lived,
   another writer is active in the repo, a target is owned or dirty elsewhere,
   or the scope expands. Use
   `gx branch start --new --no-transfer "<bounded task>" "<agent>"`.
4. Re-run the radar before expanding scope. Never overwrite another lane's
   changes. If direct work already has edits when a pivot becomes necessary,
   transfer only those known edits deliberately; do not absorb unrelated files.

Direct adaptive work supports file edits, `git add`/ordinary commit/push, and
bounded test/lint/build commands. Custom executors, scripts, or history rewrites
pivot to an isolated lane. Isolated work uses claims and the gated
`gx branch finish` flow below.

## Keep the default workflow lean

- Default to direct T1 work in code and tests. Do not create OpenSpec artifacts from task wording alone.
- OpenSpec is explicit opt-in: use `--tier T2` for a change workspace or `--tier T3` for change plus plan only when the user requests OpenSpec or the caller explicitly selects T2/T3.
- Treat the commit, targeted test output, and compact final handoff as the routine task record.

## Agent and subagent collaboration

Before parallel work, inspect the field with the MCP `list_agents` tool or the CLI fallback:

```sh
gx mcp list-agents --no-prs
```

For every file a parallel writer may touch, check ownership, create an isolated lane, then claim it:

```sh
gx mcp who-owns path/to/file.ts
gx branch start --new --no-transfer "<bounded task>" "<agent>"
gx locks claim --branch "<agent-branch>" path/to/file.ts
```

- **One owner per file.** Split writer subagents by non-overlapping files or modules. Read-only scouts may share a surface; writers may not.
- Give each subagent one bounded objective and a verification command. Do not ask one subagent to explore, redesign, implement, and review the same slice.
- Re-check `list_agents` before expanding scope. If another lane owns or is already editing a file, coordinate a handoff or choose a different slice.
- Return a compact handoff: conclusion, `file:line`, changed files, verification result, and blocker or next action. Do not relay full logs.
- Finish each writing lane through its own PR once. Never run duplicate finish commands for the same branch.

## Optional cross-machine Git lock and radar state

Local worktree locks remain the default. When agents on multiple machines use the same writable Git remote, opt into shared state per repository:

```sh
gx locks shared-enable --remote origin
gx locks shared-status
```

After enablement, ordinary `claim`, `allow-delete`, `validate`, `release`, and `status` commands also use atomic remote refs under `refs/gitguardex/locks/*`. `gx mcp list-agents` combines local worktrees with remote `agent/*` branches and shared lock owners; `gx mcp who-owns` resolves the same shared owner data.

- Shared mode is explicit and fail-closed: if the remote is unreachable, rejects custom refs, or returns invalid metadata, do not keep a local-only claim or approve a commit.
- The remote must allow authenticated custom-ref creation, compare-and-swap updates, and deletion. GitGuardex stores validated JSON metadata in commits; it never executes remote metadata, and publishes only a hashed machine identifier.
- Push the agent branch when full remote-lane visibility matters. A lock still makes an unpushed branch visible as a lock-owning remote lane.
- Release locks before disabling shared state or abandoning a lane. Cross-machine locks are not automatically reaped because one host cannot safely prove that another host's process is dead.
- `gx locks shared-disable` stops shared reads and writes for this repository; it does not delete remote refs owned by any machine.

## Publish PR impact and risk to GitHub

When delivering a GitHub PR, publish the scores as part of the authorized
delivery workflow. Prefer the repository's required review gate if it
already posts the review. Otherwise, if publishing is authorized, use the
repository's designated reviewer:

```sh
gx pr-review --pr <number> --provider <repository-reviewer> --post --artifact <local-path>
```

The artifact alone is local-only. Keep standalone reviews local with
`--no-post` unless the user or the repository workflow authorizes publishing.
Never bypass a required gate or publish a private review.

When both evidence-backed scores are available, GitGuardex updates the open
PR title with `[I<number> R<number>]` (impact and risk, each out of 100), so
they are visible in GitHub's PR list. Scores are advisory, not approval.
With `gh pr view <number> --json title,headRefOid,reviews`, confirm this run
successfully posted the designated GitGuardex review on the current head and
that the title prefix matches that review's scores. An existing prefix or
unrelated review does not prove success. Re-review a stale head.
Report verified scores next to the PR link, or say why they are unavailable.
Do not invent scores or add a score prefix manually.

## Finish checklist in Codex

Before starting a long `gx finish`, `gx ship`, or `gx branch finish`, show this compact Markdown checklist in commentary and update it from the CLI's `[gx:finish]` transition lines:

- [ ] Prepare branch
- [ ] Local preflight
- [ ] Push and open PR
- [ ] AI review
- [ ] Review autofix
- [ ] CI checks
- [ ] Merge
- [ ] Cleanup

Render each state-change update as a compact card, not as a raw log dump:

### 🚀 GX Finish · `3/8`
`agent/...` → `main` · 🔄 **AI review** · `00:44`

- ✅ Prepare branch
- ✅ Local preflight
- ✅ Push and open PR · `#123`
- 🔄 AI review
- ⬜ Review autofix
- ⬜ CI checks
- ⬜ Merge
- ⬜ Cleanup

Start the command with a short initial yield, then poll the background process every 15-30 seconds. Between polls, post an updated checklist when the active stage changes; during a quiet long stage, name the active stage and elapsed time at most every 30 seconds. Never leave the user with only Codex's generic **Working** or **Waiting for background terminal** label. Do not launch a duplicate finish while the first process is still alive, and do not mark a checkbox complete until a matching `✓` line or equivalent terminal evidence arrives.

Treat `🏁 Cleanup` as finished-but-best-effort, not as unconditional success: surface any cleanup warnings beside it instead of converting it to `✅`.

Structured phase events are persisted privately under `.omx/state/finish-runs/*.jsonl` (`0700` directory, `0600` files). Prefer that JSONL stream over parsing narrative logs when exact state is needed; the visual output prints the active event-file path.

For agent transcripts, opt into `gx branch finish --agent-quiet` (or `gx finish --agent-quiet`)
alongside the same required finish flags and gates. It prints one run ID/event-file pointer,
retains warnings and blockers, and ends with a bounded summary; it does not skip verification.
Read only new observations with `gx finish events --run <run-id> --wait-ms 30000`, then
pass the returned `--cursor <cursor>` on the next read. Use the same repository target as
the finish invocation. Let this bounded CLI wait do the polling instead of repeatedly
asking the model to reread the whole log. Events are observations, never merge authority.

Opt-in bounded observations (defaults remain unchanged):
- MCP `my_context`: pass `max_bytes` to bound UTF-8 JSON tool text. Ownership,
  conflicts and safety fields are mandatory; `budget-too-small` requires a larger
  budget or smaller file batch. Check `complete`/`omitted`; fetch full peers only
  when needed. This budgets bytes, not model tokens.
- `gx watch --pr-cache-ms 5000` shares PR probes with a short in-process TTL keyed
  by repository, remote, branch and HEAD. Observation age is shown; dirty state
  stays fresh. The cache is never used by merge gates.
- `gx finish events --run <id> --view state`: merge `stages` patches by stage,
  retain every `alerts` record, and resume with the opaque cursor. Paginated
  snapshots are incomplete until `snapshotComplete: true`. Raw view remains the
  default; reset explicitly on invalid/replaced/truncated cursors.
- `gx agents set-status --activity working --dedupe-surface`: skip identical
  successful pane-label writes, but still renew session activity on every call.
  Changed targets and failed writes retry. This never infers agent completion.

For setup guidance, use `gx prompt --list-parts` then `gx prompt --part <name>` for the
needed slice; use `--exec --part <name>` only for command-capable slices. Do not repeatedly
load the full setup prompt or remove the mandatory safety contract to save tokens.

When inspecting or verifying, prefer `rtk` compact wrappers if available (`rtk git status`, `rtk grep`, `rtk test <cmd>`, and noisy gx reads like `rtk gx status` / `rtk gx doctor`). Do not wrap commands whose stdout is parsed by scripts (`--json`, `--porcelain`, exact stdout contracts) or shell-ready output (`gx prompt --exec`).

To shrink gx's own large narrative output (e.g. `gx prompt`, `gx prompt --snippet`) before it lands in your context, set `GUARDEX_COMPRESS_CMD="<stdin->stdout filter>"`; gx routes that output through the filter (terse/non-TTY mode, fail-open, JSON skipped). Unset = byte-for-byte unchanged. Confirm it is wired with `gx status` or `gx doctor` — both print a `Token compression` line and flag a configured-but-missing binary (doctor's warning is advisory and never changes its safe/unsafe exit code).
