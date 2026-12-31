<p align="center">
  <img alt="GitGuardex logo" src="./logo.png" width="180">
</p>

# GitGuardex

**Run Codex, Claude and humans in parallel on one repo without overwriting each other's work.**
One task → one worktree → one reviewed PR.

[![npm](https://img.shields.io/npm/v/gitguardex)](https://www.npmjs.com/package/gitguardex)
[![CI](https://github.com/opencue/gitguardex/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/opencue/gitguardex/actions/workflows/ci.yml)
[License](./LICENSE)

## Install

Needs Node.js 18+, Git and a logged-in GitHub CLI (`gh auth login`). Linux/macOS; WSL on Windows.

```sh
npm install -g gitguardex
cd your-repo && gx setup
```

`gx setup` adds the hooks and agent rules (`AGENTS.md` / `CLAUDE.md`). Coming from
`@imdeadpool/guardex`? Uninstall that first.

## Use it

**With agents:** just give Codex or Claude Code a task. Each one opens its own worktree,
claims its files, and ships a PR. None of them touches `main`.

**By hand:**

```sh
gx branch start "Add checkout validation" "me"   # branch + worktree; cd into the printed path
gx locks claim --branch "$(git branch --show-current)" src/checkout.ts   # claim the files you will edit
gx ship                                          # commit, PR, green checks, merge, clean up
```

`gx ship` merges only after green checks, in one pass.

![Simulated GitGuardex PR: claim files in a worktree, open the PR, fix a blocking review finding, and squash-merge after checks pass.](./docs/images/pr-workflow.svg)

## Memory-aware agents

Several agents building at once can run a machine out of RAM. With GitGuardex they run
builds and tests through one shared queue (`gx run-heavy`). When RAM is short, an agent:

- waits its turn, and keeps its place when it runs the same command again
- does not force the build or stop someone else's job
- does other useful work meanwhile, such as reviewing the code
- reports a check that never ran as **not run**, never as passed

![Simulated terminal: the queue needs 5.5 GiB more RAM, so the agent keeps its place, reviews the code and fixes a bug, then builds once RAM is free.](./docs/images/memory-aware-agent.svg)

The queue needs Linux. `gx queue` shows what each job waits for. To queue the builds Claude Code
starts by itself, run `gx mem-doctor --install-hooks` from a gitguardex checkout.
[How the queue and the memory guard work](./docs/shared-workstation.md)

## Commands you'll use

| Command | What it does |
| --- | --- |
| `gx status` | Who owns which lane and file |
| `gx overlap [word...]` | Open branches that change the same files as yours, or that are about those words |
| `gx land` | Checks and an independent review at the same time, then a PR and the merge of exactly that commit; branches with migrations take turns. With `git config guardex.landStatus <name>`, or a repository in `gx merge-guard`, the result goes on GitHub as a commit status; a status that another gate gives is only read. `--draft` opens a draft PR and does the rest in the background |
| `gx batch` | One check for several ready pull requests (label `gx-ready`), then they merge one after another with a green `gx/gate` status; a red one is found and left out, and nobody is blamed for a red base. `guardex.landFocus` checks run first. The checks run in a fresh worktree and install their own dependencies |
| `gx ready` | A local page of the open pull requests: only the ones with a green status on the newest commit have a merge button |
| `gx merge-guard install` | In the repositories you add, `gh` refuses a merge without a green `gx/gate` status on exactly that commit. `gx land` and `gx batch` write the status, or a script of the repository; without one of them every merge is refused. With a `--gate` of your own only that gate gives it |
| `gx pr-review --pr 123 --post` | AI review of a PR (Codex, falls back to Claude) |
| `gx cleanup --dry-run` | Preview cleanup candidates. A real `gx cleanup` can also delete eligible merged local **and remote** branches (`--keep-remote` keeps remote ones) |
| `gx run-heavy -- <cmd>` | Queue builds/tests so the machine doesn't run out of RAM |
| `gx queue` | See which heavy jobs run or wait, and what each one waits for |
| `gx usage` | Local agent token usage (via [ccusage](https://github.com/ccusage/ccusage)) |
| `gx doctor` | Check the repo setup |

`gx --help` lists everything.

## Code-assist review

```sh
gx branch finish --via-pr --wait-for-merge --cleanup --gate-review   # green CI, then merge
gx pr-review --pr 123 --post                                         # optional AI review
```

Finishing is one pass: push, PR, green checks, merge. No AI review runs in it, and review threads
GitGuardex left open earlier are closed; threads people started still count.
[Preflight setup](./docs/preflight.md) · [Impact Assist](./docs/impact-assist.md)

![A GitGuardex review showing severity, file locations, and findings](https://raw.githubusercontent.com/recodeee/gitguardex/main/docs/images/code-assist-review-gate.png)

[Example PR](https://github.com/projects-kssk/Wireless_KFB_Project/pull/165) · [Full-size screenshot](https://raw.githubusercontent.com/recodeee/gitguardex/main/docs/images/code-assist-review-gate.png)

---

<details>
<summary>Why: the problem and what GitGuardex does</summary>

## The problem

![Parallel agents colliding in the same files](https://raw.githubusercontent.com/recodeee/gitguardex/main/docs/images/problem-agent-collision.svg)

### What GitGuardex can do

<p align="center">
  <img alt="GitGuardex capability map: isolated lanes, evidence-driven shipping, and safe cleanup" src="https://raw.githubusercontent.com/opencue/gitguardex/main/docs/images/capabilities-dark.svg" width="900">
</p>

</details>

<details>
<summary>Agent skills and maintainer releases</summary>

```sh
gx install-agent-skills --dry-run  # preview the files to be written
gx install-agent-skills
gx release  # create/update the current GitHub release from README notes
```

`gx install-agent-skills` adds `$gitguardex` (Codex) and `/gitguardex` (Claude Code).
`gx release` is the maintainer path for package releases. It reads `README.md`, finds the last published GitHub release, and writes one grouped GitHub release body.

</details>

## More

[Shared workstation / memory guard](./docs/shared-workstation.md) · [Agent cockpit](./docs/agents-cockpit.md) ·
[Worktree storage](./docs/worktree-storage.md) · [OpenViking context](./docs/openviking.md) ·
[OpenSpec](./docs/openspec-getting-started.md) · [Cue profiles](https://github.com/opencue/cuecards/blob/main/docs/gitguardex-workflows.md) ·
[Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [Issues](https://github.com/opencue/gitguardex/issues)

GitGuardex is independent and is not affiliated with OpenAI or Anthropic.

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
