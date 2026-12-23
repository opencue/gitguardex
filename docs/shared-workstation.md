# Protect a shared Linux workstation

Run foreground builds, tests, typechecks, and dev servers with `gx run-heavy -- <command>`.
The shared queue keeps RAM in reserve; `gx mem-doctor` shows admission and scope status.
Where available, a systemd user scope limits the whole job tree, not just the parent
Node heap: up to 4 GiB `MemoryHigh`, 6 GiB `MemoryMax`, and 1 GiB swap per job (4 GiB
while at least 8 GiB of swap is free).
Set `GUARDEX_HEAVY_MEMORY_MAX_BYTES` and `GUARDEX_HEAVY_SWAP_MAX_BYTES` for jobs
that need different caps, for example
`GUARDEX_HEAVY_MEMORY_MAX_BYTES=8589934592 gx run-heavy -- pnpm build`.
Use a positive RAM cap and a nonnegative swap cap, both in bytes.
Set `NODE_OPTIONS=--max-old-space-size=<MiB>` if a Node process also needs a larger heap.

On a shared workstation, set `GUARDEX_HEAVY_MAX_JOBS=2` and
`GUARDEX_HEAVY_REQUIRE_SCOPE=1` in the environment used to launch GitGuardex.
Better, put them in `~/.config/gitguardex/heavy.env` (one `NAME=value` per line, only
`GUARDEX_HEAVY_*` and `GX_BUILD_GUARD_*`). Then they count for every gx on the machine, also one
that an editor or agent starts with another `PATH`. All jobs in the line need the same rules:
one that keeps more RAM free than the others cannot start and holds them back. A variable in
the environment goes before the file. The installed memory guard keeps its own settings.
Strict mode refuses to launch if it cannot establish a hard-limited scope
(for example, in a sandbox without access to the systemd user manager).
In optional mode, GitGuardex retries rejected hard limits with `MemoryHigh` alone
and can run through the queue without a scope if setup still fails.

Waiting is fair: for the first 60 seconds any job that fits may start, after that
older jobs go first. A first-in-line job that still cannot start after 10 minutes
stops holding the others back. A job gives up after `GUARDEX_HEAVY_WAIT_SECONDS`
(default 120), prints `Heavy job not started before timeout` and exits with 75. Run the
same command again in the same directory within 10 minutes and it keeps its place. Any
other 75 is the command's own exit status, or a missing memory scope in strict mode,
where retrying does not help (`gx mem-doctor`). For running jobs
the queue reserves only the memory they have not taken yet.

The line keeps moving when the desktop uses most of the RAM. In strict mode, when nothing
runs, a job that has waited 60 seconds starts with only 1 GiB free above the reserve.
While a job runs, its `MemoryHigh` follows the free RAM every 2 seconds (between 1 and
4 GiB): it slows down when other programs need memory and speeds up again later, instead
of being frozen or stopped. Both need at least 8 GiB of free swap. `GUARDEX_HEAVY_ADAPTIVE=0` turns both off.

The queue also looks at the processor. While programs had to wait for a processor more than
40% of the last minute (`some avg60` in `/proc/pressure/cpu`), no second job starts next to a
running one, and with nothing running the first job waits up to 60 seconds. Work outside the
queue counts too, but gx does not slow it down or stop it. Set another percentage with
`GUARDEX_HEAVY_CPU_PRESSURE`; 0 turns this off.

To see the line, run `gx queue` (or `gx queue --watch`). It lists the running jobs, and
for every waiting one its command, its directory and what it waits for: an older job's turn,
a free slot, more free RAM, a less busy processor, or a priority task of its project. Each
job reports this itself, by the settings it was started with. It changes nothing.

An agent does not have to wait forever. When an attempt gives up and the job has
waited 10 minutes in total (`GUARDEX_HEAVY_SKIP_AFTER_SECONDS`, 0 = never), gx
prints `SKIP ALLOWED` and the agent may continue without that build or test. It must
report the check as not run, never as passed, and must not skip it before a release
or deploy. A check that ran and failed is not a skipped check.

If a project has its own lock for priority work, tell the queue about it. Otherwise
a job gets a slot and then idles inside it. The setting belongs to one repository
and covers all its linked worktrees:

```bash
git config --add guardex.heavyHold '/tmp/my-lock/release 20'
git config --add guardex.heavyHold '/tmp/my-lock/browser-* 10'
```

Each value is an absolute path or glob and the number of minutes a mark stays
valid. A mark contains `<pid>:<start in epoch ms>` and counts while that process
lives. New jobs of that repository wait, for 20 minutes in total at most, retries
included; running jobs, other repositories and work started by the marked process
are not affected.

A mark that ends in `:shared` (`<pid>:<start in epoch ms>:shared`) lets small jobs
run beside the task: jobs whose measured peak is at most 1.5 GiB, while 1 GiB stays
available on top of the reserve. Leave `:shared` out for a performance measurement,
where nothing else should start.

If the project can run checks on another machine, such as a home server, name the launcher:

```bash
git config guardex.heavyRemote 'scripts/remote-check.sh --db'
```

A job that would have to wait here then goes to that server when it is free. It must be a plain
check (`test`, `lint`, `typecheck`, `tsc --noEmit`, `vitest run`, `node --test`, optionally after
`cd <folder> &&`) with no uncommitted or untracked files, because the server gets the committed head.
Builds, redirections, variables and paths outside the repository stay on this machine. To send
only the check and keep the log here, put the prefix on that step:
`gx run-heavy -- pnpm test > test.log 2>&1`. Such a check is also started once more when it is
stopped from outside, for example by the memory guard. `GUARDEX_HEAVY_REMOTE=0` turns this off.

gx calls `<launcher> [args] '<shell command>'` in the repository's top directory. The launcher
returns the command's exit status, or 96 when there is no result. gx sets
`GUARDEX_HEAVY_REMOTE_NOWAIT=1`: the launcher must then return 75 at once when the server is busy.
gx asks again after 15 seconds, and after 5 minutes when there was no result. On SIGTERM the
launcher must stop the check on the server as well.

### No builds or tests on this machine

`GUARDEX_HEAVY_LOCAL=0` in `~/.config/gitguardex/heavy.env` keeps every `gx run-heavy` job off the machine, for all
agents and repositories at once: the heavy-command hook sends their builds and tests through `gx run-heavy`. Dev servers
(`pnpm dev`, `vite`) still start here. Plain checks, and here also `build` scripts, go to the check server above; the
files a build makes stay there. gx sets `GUARDEX_HEAVY_REMOTE_NOWAIT=0`, so the launcher may wait in the server's own
line, and the server decides by its free memory how many run at once.

A job that cannot go there is not run: exit 78 when a retry changes nothing (no `guardex.heavyRemote`, not a plain
check, uncommitted files), 75 when the server is taken or gives no result. gx says which, and that the job must be
reported as not run. `gx branch finish --via-pr` then goes on without its preflight, and the
pull request's CI decides; a finish that would push straight to the base branch is refused.
For one job the owner wants here: `GUARDEX_HEAVY_LOCAL=1 gx run-heavy -- <command>`.

Before a queued job, `gx run-heavy` names other open branches that change the same files (`gx overlap`), once per
commit in half an hour, on stderr. It takes a few seconds, at most 20, and never changes the job's result;
`GUARDEX_OVERLAP_HINT=0` turns it off. It sees commits, not edits that are not committed yet.

To have `gx queue` show that server too, name a status script, separate from the launcher:

```bash
git config guardex.heavyRemoteStatus 'scripts/gx-remote-status.sh'
```

gx runs it from the repository's top directory, without a shell, only from the local git config and
only for a path inside the repository. It prints one line of JSON and exits 0:

```json
{"name":"homeserver","places":2,"running":[{"command":"pnpm test","head":"abc1234","seconds":123}],"waiting":[]}
```

`gx queue` then adds the server's running checks and how many wait there (`checkServer` in
`--json`), and says when it has a free place while jobs wait here. A failing script, no answer within
8 seconds, more than 64 KiB or other output shows `Check server: no answer`; the local list is not
affected. On a branch without the script nothing is shown. `gx queue --watch` asks at most every 10 seconds. `GUARDEX_HEAVY_REMOTE=0` in
the environment turns this off as well.

The queue admits one job per 4 CPU cores (and per 8 GiB RAM), and each scope
gets an equal share of the CPU (`CPUQuota`), because test runners such as
`node --test`, Jest, and Vitest start a worker per core. Override the share with
`GUARDEX_HEAVY_CPU_PERCENT` (100 = one core).

For local Codex and Claude Code, run `gx mem-doctor --install-hooks` from a
gitguardex checkout. It registers a shell `PreToolUse` hook in `~/.claude`,
`~/.codex`, `$CLAUDE_CONFIG_DIR`, and every cue profile runtime. In Claude Code
the hook (`skill_guard.py --heavy-only --rewrite`) rewrites a direct build or
test into `gx run-heavy -- bash -c '<command>'`. In Codex, use
`gx run-heavy -- <command>` explicitly for foreground work. The hook cannot
verify the running session's policy for the original command from rules on disk.
Background calls keep their existing handling. Re-run the installer after
adding a profile. The hook is not a general shell parser or a security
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
To exempt a small job that must finish, run it in a systemd unit with its own memory limit
and name that unit in the guard's environment, as a regex for the whole name without the suffix:
`systemd-run --user --scope --unit=my-job -p MemoryMax=1G …` and `GX_GUARD_SPARE_UNITS=my-job`.
Under pressure the guard logs the three largest processes by name and script
only, never their arguments. Stops and snapshots go to the journal and to
`~/.local/state/gitguardex/memory-guard.log` (`GX_GUARD_LOG`; rotated at 5 MiB).
`gx mem-doctor` reports whether the timer is active and prints the latest entries.

### More room with compressed swap

Idle agents, their MCP servers and browser tabs hold gigabytes that nobody reads. Compressed swap (zram) keeps
such pages in RAM at a fraction of their size (about a quarter on a workstation full of agents) instead of
writing them to disk. `gx mem-doctor` shows how full it is, and prints the setup command when a Linux host has
none, or when it is full and compresses well:

```bash
bash zram-setup.sh --print      # the systemd unit it would install; changes nothing
sudo bash zram-setup.sh         # adds half of the RAM's size, now and at every boot
sudo bash zram-setup.sh --remove
```

Existing swap stays as it is, and all zram together never gets larger than the RAM. The script needs no
gitguardex install, so it can be copied to a check server. It makes room for idle programs only: when the work
that runs at the same time needs more than the RAM, only fewer jobs or more memory modules help.
