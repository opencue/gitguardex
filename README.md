<p align="center">
  <img alt="GitGuardex logo" src="./logo.png" width="180">
</p>

# GitGuardex

**Run Codex, Claude, and humans in parallel on one repo without overwriting each other's work.** Claim files before editing in isolated worktrees, then see what was checked before merging. One task → one worktree → one PR.

[![npm](https://img.shields.io/npm/v/gitguardex)](https://www.npmjs.com/package/gitguardex)
[![CI](https://github.com/opencue/gitguardex/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/opencue/gitguardex/actions/workflows/ci.yml)
[License](./LICENSE)

[Install](#install) · [Use it](#use-it) · [AI code review](#code-assist-review-gate) · [Impact Assist](#impact-assist) · [How it compares](#how-it-compares)

## Install

You need Node.js 18+, Git, and the GitHub CLI logged in (`gh auth login`). Linux and macOS work; on Windows, use WSL.

```sh
npm install -g gitguardex
cd your-repo && gx setup
```

Already using the scoped package? Run `npm uninstall -g @imdeadpool/guardex`
before installing `gitguardex` to avoid a conflict with the existing `gx` command.

`gx setup` runs once per repo. It adds the hooks and the agent rules (`AGENTS.md` / `CLAUDE.md`) that Codex and Claude Code follow.

For the CLI overview, run `gx --help`. For the options for a specific workflow,
run `gx branch start --help` or `gx ship --help`.

## Use it

**With Codex or Claude Code:** give the agent a task as usual. The rules from `gx setup` tell it to open its own worktree, claim the files it edits, and ship a PR when it is done. Start as many agents as you like. Each one works in its own lane, and none of them edits `main` directly.

**By hand:** it takes two commands.

```sh
gx branch start "Add checkout validation" "me"   # new branch + worktree; cd into the printed path
gx ship                                          # commit, open the PR, AI review, merge, clean up
```

Between the two, edit and test as usual. `gx ship` merges only after a clean review and passing checks, and it never overrides GitHub branch protection. The review uses your Codex or Claude Code CLI; without one, run `gx ship --no-gate-review`.

Want to see it first? Run `node examples/agent-collision-demo.js` from a checkout. Two simulated agents share a temporary repo, and GitGuardex stops the second one before it overwrites the first one's file.

![Simulated GitGuardex PR: claim files in a worktree, open the PR, fix a blocking review finding, and squash-merge after checks pass.](./docs/images/pr-workflow.svg)

## Protect a shared Linux workstation

Run foreground builds, tests, typechecks, and dev servers with `gx run-heavy -- <command>`.
The shared queue keeps RAM in reserve; `gx mem-doctor` shows admission and scope status.
Where available, a systemd user scope limits the whole job tree, not just the parent
Node heap: up to 4 GiB `MemoryHigh`, 6 GiB `MemoryMax`, and 1 GiB swap per job.
Set `GUARDEX_HEAVY_MEMORY_MAX_BYTES` and `GUARDEX_HEAVY_SWAP_MAX_BYTES` for jobs
that need different caps, for example
`GUARDEX_HEAVY_MEMORY_MAX_BYTES=8589934592 gx run-heavy -- pnpm build`.
Use a positive RAM cap and a nonnegative swap cap, both in bytes.
Set `NODE_OPTIONS=--max-old-space-size=<MiB>` if a Node process also needs a larger heap.

On a shared workstation, set `GUARDEX_HEAVY_MAX_JOBS=2` and
`GUARDEX_HEAVY_REQUIRE_SCOPE=1` in the environment used to launch GitGuardex.
Strict mode refuses to launch if it cannot establish a hard-limited scope
(for example, in a sandbox without access to the systemd user manager).
In optional mode, GitGuardex retries rejected hard limits with `MemoryHigh` alone
and can run through the queue without a scope if setup still fails.

The queue admits one job per 4 CPU cores (and per 8 GiB RAM), and each scope
gets an equal share of the CPU (`CPUQuota`), because test runners such as
`node --test`, Jest, and Vitest start a worker per core. Override the share with
`GUARDEX_HEAVY_CPU_PERCENT` (100 = one core).

For local Codex and Claude Code, run `gx mem-doctor --install-hooks` from a
gitguardex checkout. It registers a shell `PreToolUse` hook in `~/.claude`,
`~/.codex`, `$CLAUDE_CONFIG_DIR`, and every cue profile runtime. In Claude Code
the hook (`skill_guard.py --heavy-only --rewrite`) rewrites a direct build or
test into `gx run-heavy -- bash -c '<command>'`. In Codex, supported direct
foreground calls are prefixed with `gx run-heavy --` without changing the
working directory. Background calls keep their existing handling; unsupported
foreground calls still require explicit queueing. The hook does not rewrite
when local Codex execution rules forbid or require approval for the original
command, or when it cannot check those rules. Re-run
it after a profile is added. It is not a general shell parser or a security
boundary. Existing jobs are not retroactively contained.

Hooks only queue the commands they see. As a host-level backstop, run
`gx mem-doctor --install-guard` once: it installs the `gx-build-memory-guard`
systemd user timer, which checks RAM every 5 seconds. Near the reserve it stops
the largest `gx run-heavy` scope. Below 3.5 GiB free RAM
(`GX_GUARD_CRITICAL_MIB`), or under sustained memory stalls, it stops one
process tree per tick that runs outside the queue: builds and tests first, then
headless Codex (`codex exec`), then interactive Codex; Codex servers such as
`codex app-server` are never selected. It never selects agent CLIs such as
Claude Code, the desktop, shells, or databases. Shells a job started itself
(`sh -c` from npm scripts or make) are part of its tree and stop with it. Each stop raises a desktop
notification (`notify-send`), and a warning appears below 5 GiB
(`GX_GUARD_NOTIFY_MIB`). A single build, test or Codex process larger than a quarter of RAM
(`GX_GUARD_RUNAWAY_MIB`) that grew by 200 MiB or more since the last tick is
stopped once free RAM is below the reserve. The guard only signals your own
processes, skips jobs queued by `gx run-heavy` in that stage, never signals
protected processes (agent CLIs, desktop, browsers, editors, databases, Codex
servers) inside a stopped tree, and checks each process's start time
before escalating to SIGKILL. On hosts under 32 GiB the default thresholds shrink with RAM.
Under pressure the guard logs the three largest processes by name and script
only, never their arguments. Stops and snapshots go to the journal and to
`~/.local/state/gitguardex/memory-guard.log` (`GX_GUARD_LOG`; rotated at 5 MiB).
`gx mem-doctor` reports whether the timer is active and prints the latest entries.

## Code-assist review gate

For AI code review, install and authenticate the Codex or Claude Code CLI.

```sh
gx pr-review --pr 123 --post
```

Review an existing PR using your local Codex CLI. GitGuardex falls back to Claude Code if Codex cannot launch; pin either with `--provider` (or `--review-provider` when finishing). The review posts severity, file and line, and the reason a finding matters. **Posting a review does not merge the PR.**

With `--gate-review`, high and critical findings block the finish. Add `--gate-autofix` to attempt fixes and review the new head before merging. A green CI run is not a substitute for a clean review, or vice versa.

**How to improve this PR** lists required changes. Gated finish passes them to autofix and requires a fresh review to verify each on the updated diff. Impact estimates and **High-impact opportunities** remain advisory.

Set `GUARDEX_REVIEW_BUG_HUNTER=1` to add one read-only BugHunter pass to the
PR review or finish review gate. It uses the same Codex or Claude provider and
reads only the PR diff. With `--gate-review`, every BugHunter finding blocks
the merge, including low and medium findings. An incomplete pass also blocks.
With `--gate-autofix`, GitGuardex includes those findings in the repair round
and reviews the new commit before merging.

```sh
gx branch finish --via-pr --wait-for-merge --cleanup --gate-review --gate-autofix
```

If a diff exceeds the review size limit, split the PR to continue. A standalone review may report partial findings, but cannot pass the gate. See [preflight setup](./docs/preflight.md) for local checks.

### Real GitHub review

![A GitGuardex review showing severity, file locations, and findings](https://raw.githubusercontent.com/recodeee/gitguardex/main/docs/images/code-assist-review-gate.png)

[Open the example PR](https://github.com/projects-kssk/Wireless_KFB_Project/pull/165) · [Full-size screenshot](https://raw.githubusercontent.com/recodeee/gitguardex/main/docs/images/code-assist-review-gate.png)

### BugHunter demo

BugHunter flags behavioral bugs, such as a second click queuing the same board twice. In this example, both findings must be fixed before the gated finish can merge.

[![BugHunter demo: the merge is blocked by two findings, one medium and one low. The first finding shows its evidence and location.](./docs/images/bughunter-review-demo.svg)](./docs/images/bughunter-review-demo.svg)

---

## Impact Assist

**Code review asks what could break. Impact Assist asks what the repository gains or gives up by merging.** The review renders this as a **PR impact** section: benefits, trade-offs, links to supporting diff lines, and suggested next steps when available.

The neutral baseline is **50**. The score is an estimate based on the diff, not a test result or a merge verdict. If the diff is incomplete or the estimate has no valid supporting evidence, the section reports it as unavailable.

### Impact Assist demo

One change, two reviews:

- **First review · 55/100:** Waiting boards keep their place (**+10**), but a refused re-CHECK dismisses the active board’s warning (**−5**). Keep the warning visible until the operator dismisses it.
- **Follow-up review · 60/100:** In the updated diff, a refused re-CHECK leaves the warning visible. The **−5** no longer applies.

**Not yet verified:** recovery after a restart. First try: restart with two queued boards and check that both jobs resume exactly once, with no data loss.

[![Illustrative follow-up: the chart shows 60/100; the missing warning is addressed in the diff and restart recovery is not verified.](./docs/images/pr-impact-advisory-demo.png)](./docs/images/pr-impact-advisory-demo.png)

[See Impact Assist on a real GitGuardex PR](https://github.com/opencue/gitguardex/pull/907#pullrequestreview-6073301390).

## How it compares

| If you use… | It handles… | What GitGuardex adds |
| --- | --- | --- |
| Plain `git worktree` | Separate checkouts | Task identity, shared file claims, and cleanup that preserves work it cannot safely remove |
| A standalone AI reviewer | Findings on a diff | Optional blocking review and autofix tied to the PR finish, plus a separate impact estimate |
| GitHub Actions and branch protection | Required checks and merge rules | Local preflight, worktree ownership, and a single workflow from task start to cleanup |

GitGuardex works with Git, GitHub, and your existing agent CLI. It does not replace them.

<details>
<summary>See the problem and capability diagrams</summary>

## The problem

![Parallel agents colliding in the same files](https://raw.githubusercontent.com/recodeee/gitguardex/main/docs/images/problem-agent-collision.svg)

### What GitGuardex can do

<p align="center">
  <img alt="GitGuardex capability map: isolated lanes, evidence-driven shipping, and safe cleanup" src="https://raw.githubusercontent.com/opencue/gitguardex/main/docs/images/capabilities-dark.svg" width="900">
</p>

</details>

## More workflows

- **See what other agents own:** `gx status`, `gx context path/to/file`, or the [agent cockpit](./docs/agents-cockpit.md).
- **Inspect local agent usage:** `gx usage` reads local logs through [ccusage](https://github.com/ccusage/ccusage); it does not install the backend.
- **Preview cleanup and storage:** `gx cleanup --dry-run` and the [worktree storage guide](./docs/worktree-storage.md).
- **Clean leftover worktrees on the whole machine:** `gx cleanup --discover` lists, for every repo with linked worktrees under `$HOME` (or each `--root`), which merged, idle lanes it would remove; add `--apply` to remove them. Dirty, active and open-PR worktrees stay, and no remote branch is deleted.
- **Do it automatically:** `gx cleanup --install-timer` installs a systemd user timer that runs `gx cleanup --discover --apply` every hour (limit it with `--root <dir>`); `gx cleanup --uninstall-timer` removes it. Logs: `journalctl --user -u gx-worktree-cleanup`.
- **Configure verification:** [local preflight](./docs/preflight.md), [OpenSpec (opt-in)](./docs/openspec-getting-started.md), or `gx --help`.
- **Advanced worktrees:** [provisioning, navigation, and lifecycle hooks](https://github.com/opencue/gitguardex/blob/f748d7e02c853b29826bb1e1005127468de407e8/README.md#worktree-provisioning) and [VS Code setup](https://github.com/opencue/gitguardex/blob/f748d7e02c853b29826bb1e1005127468de407e8/README.md#see-every-lane-in-vs-code).
- **Launch with a Cue profile:** [preview, start, and resume GitGuardex tasks](https://github.com/opencue/cuecards/blob/main/docs/gitguardex-workflows.md).

<details>
<summary>Agent skills and maintainer releases</summary>

```sh
gx install-agent-skills --dry-run  # preview the files to be written
gx install-agent-skills
gx release  # create/update the current GitHub release from README notes
```

`gx setup` configures the current repository. Run `gx install-agent-skills`
separately to install the bundled skills for Codex and Claude Code in your home directory.
Then use `$gitguardex` in Codex or `/gitguardex` in Claude Code for help with
the current repo's worktree and PR workflow. Existing custom skill files are
preserved unless you pass `--force`.

`gx release` is the maintainer path for package releases. It reads `README.md`, finds the last published GitHub release, and writes one grouped GitHub release body.

</details>

## Repository layout

| Path | What lives there |
| --- | --- |
| [`package/gitguardex/`](./package/gitguardex/) | Published CLI: entry points, implementation, skills, and setup templates. |
| [`package/frontend/`](./package/frontend/) | GitGuardex website, with its own dependencies and deployment. |
| [`test/`](./test/) | Unit, integration, and end-to-end tests for the CLI. |
| [`scripts/`](./scripts/) and [`.github/`](./.github/) | Repository maintenance, CI, and release automation. |
| [`docs/`](./docs/), [`examples/`](./examples/), and [`openspec/`](./openspec/) | Guides, runnable examples, and design specifications. |

[Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [Issues](https://github.com/opencue/gitguardex/issues) · [Third-party notices](./THIRD-PARTY-NOTICES.md)

GitGuardex is independent and is not affiliated with OpenAI or Anthropic.

## OpenViking lane context

GitGuardex can look up relevant context when starting a lane and save a Markdown
summary when finishing one. Set up the endpoint and credentials in your local
Git config or environment. Local Git config is shared by all linked worktrees.
Replace the example account, resource root, and key file path with your own.

```bash
git config --local guardex.openviking.url http://127.0.0.1:1933
git config --local guardex.openviking.account example-dev
git config --local guardex.openviking.user agent
git config --local guardex.openviking.root viking://resources/example-dev
git config --local guardex.openviking.keyFile '~/.config/example-project/openviking.env'
git config --local guardex.openviking.keyVar OV_ROOT_API_KEY
```

`GUARDEX_OPENVIKING_URL`, `GUARDEX_OPENVIKING_ACCOUNT`, `GUARDEX_OPENVIKING_USER`,
`GUARDEX_OPENVIKING_ROOT`, `GUARDEX_OPENVIKING_KEY_FILE`, and
`GUARDEX_OPENVIKING_KEY_VAR` override the corresponding fields. Set
`OPENVIKING_API_KEY` to override the dotenv key file. Relative key paths resolve
from the main worktree. Keep the key file private and outside version control.
The integration requires a configured URL and key. Remote endpoints require HTTPS.

Authentication follows the server's mode. In OpenViking's default `api_key` mode,
leave `account` and `user` unset and use a tenant (user) key: only the bearer key is
sent. In `trusted` mode (a private gateway such as the example above), set both
`account` and `user`; they are sent as `X-OpenViking-Account` / `X-OpenViking-User`.
Setting only one of the two is rejected. To use an `api_key` endpoint without
editing the shared local config, set `GUARDEX_OPENVIKING_AUTH_MODE=api_key`
(or `guardex.openviking.authMode api_key`); the identity pair is then dropped.

`gx branch start` and `gx agents start` show up to five results from the configured
root. Finishes write to `<root>/lanes/<host>/<owner>/<repo>/<branch-slug>.md`
using the origin remote. Without a network origin, the path is
`<root>/lanes/local/<repo>-<8-hex-hash>/<branch-slug>.md`, with the hash derived
from the absolute common Git directory. A slash in the branch name becomes
`_2f_`, keeping the summary in one file.
`gx branch finish --no-context`, `gx finish --no-context`, and
`gx ship --no-context` skip the write. OpenViking errors produce a warning and
preserve the lane command's result. `gx doctor` reports the local configuration state.

## Release notes

<details>
<summary><strong>v8.x</strong></summary>

### v8.4.0
- Added authenticated agent messaging that delivers live when safe and queues
  durably when Nodeterm or tmux delivery is unavailable.
- Added worktree-shared CLI and MCP inbox operations for reading and
  acknowledging queued agent messages.
- Improved stale Codex worktree recovery and VS Code visibility for managed
  worktrees.

### v8.3.0
- Added adaptive direct-main agent work and branch-targeted `gx sync`.
- Made worktree cleanup safer by preserving active or locked lanes while pruning
  only eligible merged or opted-in clean lanes.
- Persisted and validated explicit finish bases, recognized SHA-256 null object
  IDs, and prevented stale VS Code worktree providers.

### v8.2.0
- Reduced agent preflight and finish token overhead.
- Preserved dirty worktrees during stale-worktree cleanup and exposed
  command-specific cleanup help.
- Added the owning tmux pane and worktree to file-lock conflict output.

### v8.1.1
- Prevented `gx doctor` from pruning dirty detached or managed worktrees during
  stale-worktree repair.

### v8.1.0
- Added shared Git lock state so independent clones coordinate file ownership.
- Aligned npm repository metadata with `opencue/gitguardex` for trusted OIDC
  publishing.

### v8.0.0
- Added `gx branch finish --fast` for small tasks that should use the PR +
  squash-merge path without repeating local preflight or opt-in AI review.
- Removed the legacy `cr.yml` AI-review workflow; repository policy and explicit
  GitGuardex review gates now control merge readiness.

</details>

<details>
<summary><strong>v7.x</strong></summary>

### v7.1.1
- Bumped `@imdeadpool/guardex` from `7.1.0` to `7.1.1` so the current
  `main` payload can publish under a fresh npm version after `7.1.0` reached
  the registry.
- Direct maintainer `npm publish` now checks npm during `prepublishOnly` and
  bumps package release metadata to the next unpublished patch version when the
  committed version is already published. GitHub Actions release publishes keep
  the committed metadata so packed and signed assets stay aligned.

</details>

## Star History

<a href="https://www.star-history.com/?repos=opencue%2Fgitguardex&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=opencue/gitguardex&amp;type=Date&amp;theme=dark">
    <img alt="GitHub Star History for opencue/gitguardex" src="https://api.star-history.com/svg?repos=opencue/gitguardex&amp;type=Date">
  </picture>
</a>
