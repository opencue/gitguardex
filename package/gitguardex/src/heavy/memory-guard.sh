#!/usr/bin/env bash
# Host memory guard, installed by `gx mem-doctor --install-guard` and run every
# 5 seconds by a systemd user timer. Under low RAM it stops ONE job per tick:
#   1. the largest GitGuardex heavy scope (gx run-heavy) near its reserve;
#   2. otherwise, below GX_GUARD_CRITICAL_MIB, the largest build/test process
#      tree started outside the queue, then headless Codex, then interactive
#      Codex. Desktop, agent CLIs (claude), shells, databases are never chosen.
# It also raises a desktop alarm, so the user sees why work stopped.
set -euo pipefail

threshold="${GX_BUILD_GUARD_AVAILABLE_MIB:-7168}"
critical="${GX_GUARD_CRITICAL_MIB:-3584}" # above earlyoom's default 10% on 32 GiB
notify_below="${GX_GUARD_NOTIFY_MIB:-5120}"
meminfo="${GX_GUARD_MEMINFO:-/proc/meminfo}"
psi="${GX_GUARD_PRESSURE:-/proc/pressure/memory}"
manager="${GX_GUARD_CGROUP_MANAGER:-/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service}"
dry_run=0
[[ "${1:-}" != --dry-run ]] || dry_run=1

log_file="${GX_GUARD_LOG:-${XDG_STATE_HOME:-$HOME/.local/state}/gitguardex/memory-guard.log}"
[[ "$log_file" = /* ]] || log_file="$PWD/$log_file"
# mem-doctor needs the service's resolved path, including any unit override.
log_path_file="$HOME/.local/state/gitguardex/memory-guard.log-path"
say() { # say <printf-format> [args...]: journal line + timestamped log file entry
  local line recorded_path temporary
  # shellcheck disable=SC2059
  line="$(printf "$@")"
  printf '%s\n' "$line"
  (( ! dry_run )) || return 0
  mkdir -p -- "$(dirname -- "$log_file")" 2>/dev/null || return 0
  if [[ -f "$log_file" ]] && (( $(stat -c %s "$log_file" 2>/dev/null || echo 0) > 5242880 )); then
    mv -f "$log_file" "$log_file.1" 2>/dev/null || true
  fi
  printf '%s %s\n' "$(date '+%F %T')" "$line" >> "$log_file" 2>/dev/null || return 0
  IFS= read -r recorded_path 2>/dev/null < "$log_path_file" || recorded_path=
  if [[ "$recorded_path" != "$log_file" ]]; then
    mkdir -p -- "${log_path_file%/*}" 2>/dev/null || return 0
    temporary="$(mktemp -- "${log_path_file}.XXXXXX" 2>/dev/null)" || return 0
    if ! { printf '%s\n' "$log_file" > "$temporary" && mv -f -- "$temporary" "$log_path_file"; } 2>/dev/null; then
      rm -f -- "$temporary" 2>/dev/null || true
    fi
  fi
}

host_available_mib() {
  awk '$1 == "MemAvailable:" {
    if (NF == 3 && $2 ~ /^[0-9]+$/ && length($2) <= 18 && $3 == "kB") {
      printf "%.0f\n", int($2/1024)
      valid=1
    }
    exit
  } END { exit !valid }' "$meminfo"
}
available_mib() {
  # A separate app.slice limit can get much closer to OOM than MemAvailable
  # suggests. Start at the worker's shared app/session slice, not its own cap.
  local host="$1" parent="${2%/*}" limit bytes headroom
  parent="${parent%/*}"
  while [[ "$parent" == /sys/fs/cgroup/* ]]; do
    if [[ -r "$parent/memory.max" && -r "$parent/memory.current" ]] &&
      IFS= read -r limit < "$parent/memory.max" && IFS= read -r bytes < "$parent/memory.current" &&
      [[ "$limit" =~ ^[0-9]+$ && "$bytes" =~ ^[0-9]+$ ]]; then
      headroom=$(( (limit - bytes) / 1024 / 1024 ))
      (( headroom >= host )) || host="$headroom"
    fi
    parent="${parent%/*}"
  done
  printf '%d\n' "$((host > 0 ? host : 0))"
}
stalled() {
  [[ -r "$psi" ]] &&
    awk '/^full / && $2 ~ /^avg10=[0-9]+(\.[0-9]+)?$/ && $3 ~ /^avg60=[0-9]+(\.[0-9]+)?$/ {
      split($2,a,"="); split($3,b,"="); stalled=(a[2]>=35 && b[2]>=20); exit
    } END { exit !stalled }' "$psi"
}

unqueued_pressure() {
  local host
  host="$(host_available_mib)" || return 1
  (( host < critical )) || stalled
}

alarm() { # alarm <urgency> <min-interval-s> <title> <body>
  (( ! dry_run )) || return 0
  local dir="${XDG_RUNTIME_DIR:-/tmp}/gx-memory-guard" now last=0
  mkdir -p "$dir" 2>/dev/null || return 0
  now="$(date +%s)" || return 0
  if [[ -r "$dir/notify-$1" ]]; then
    read -r last < "$dir/notify-$1" || last=0
    [[ "$last" =~ ^[0-9]{1,12}$ ]] || last=0
    last=$((10#$last))
  fi
  (( $2 == 0 || now - last >= $2 )) || return 0
  { printf '%s\n' "$now" > "$dir/notify-$1"; } 2>/dev/null || return 0
  command -v notify-send >/dev/null &&
    notify-send -u "$1" -a 'GitGuardex memory guard' -i dialog-warning "$3" "$4" 2>/dev/null || true
  if [[ "$1" == critical ]] && command -v canberra-gtk-play >/dev/null; then
    canberra-gtk-play -i dialog-warning >/dev/null 2>&1 &
  fi
}

# Print "<root-pid> <tier> <tree-MiB> <args>" for the process tree to stop.
pick_runaway() {
  ps -eo pid=,ppid=,rss=,comm=,args= | awk -v self="$$" '
  function tier(c, a,   b) {
    if (c ~ /^(claude|gnome-|gdm|Xwayland|Xorg|systemd|dbus|pipewire|wireplumber|postgres|mysqld|redis|containerd|dockerd|docker-proxy|tmux|screen|bash|sh|dash|fish|zsh|sudo|ps|awk|sleep|earlyoom|kitty|ghostty|alacritty|wezterm)/) return 0
    b = a; sub(/ .*/, "", b); sub(/.*\//, "", b)
    if (b ~ /^(cargo|rustc|cc1|cc1plus|ld|ld\.lld|mold|tsc|vitest|jest|mocha|pytest|webpack|esbuild|rollup|ninja|make|gradle)$/) return 1
    if (a ~ /(^|[ \/])(vitest|jest|mocha|playwright|tsc|turbo|nx)( |$)/) return 1
    if (a ~ /--test( |$)|\.(test|spec)\.[cm]?[jt]sx?( |$)|build-site|scripts\/build|(next|vite|astro|nuxt|svelte-kit) build|go (build|test)|docker build/) return 1
    if (a ~ /(^|\/)(npm|pnpm|yarn|bun|npx)( [^ ]+)* (test|build|typecheck|run (test|build|typecheck|e2e)[^ ]*)( |$)/) return 1
    if (a ~ /--user-data-dir=\/tmp\/playwright/) return 1
    if (a ~ /codex( [^ ]+)* exec( |$)|codex-companion/) return 2
    if (a ~ /(^|\/)codex( |$)|launch codex/) return 3
    return 0
  }
  {
    pid=$1; pp[pid]=$2; rss[pid]=$3
    a=$0; sub(/^ *[0-9]+ +[0-9]+ +[0-9]+ +[^ ]+ +/, "", a); args[pid]=a
    t[pid]=(pid==self ? 0 : tier($4, a)); kids[$2]=kids[$2] " " pid
  }
  function treerss(p,   n, i, s, k) { s=rss[p]; n=split(kids[p], k, " "); for (i=1;i<=n;i++) s+=treerss(k[i]); return s }
  END {
    for (p in t) {
      if (!t[p]) continue
      r=p; while ((pp[r] in t) && t[pp[r]]==t[p]) r=pp[r]  # job root: climb within one tier
      if (r in seen) continue; seen[r]=1
      s=treerss(r)
      # Trees of 256 MiB+ first, then by tier (build/test < codex worker < codex), then size.
      score=(s>=262144 ? t[p] : t[p]+3)*1e9 - s
      if (best=="" || score<bestscore) { best=r; bestscore=score; bt=t[p]; bs=s }
    }
    if (best!="") printf "%s %d %d %s\n", best, bt, bs/1024, substr(args[best],1,160)
  }'
}

tree_pids() {
  ps -eo pid=,ppid= | awk -v root="$1" '{k[$2]=k[$2]" "$1} END{q[1]=root;n=1;i=1;while(i<=n){p=q[i++];print p;m=split(k[p],c," ");for(j=1;j<=m;j++)q[++n]=c[j]}}'
}

pick_build() {
  python3 - "${1:-$dry_run}" "$(declare -f host_available_mib stalled unqueued_pressure)
meminfo=\$1 psi=\$2 critical=\$3
unqueued_pressure" "$meminfo" "$psi" "$critical" <<'PY'
import os
import re
import signal
import subprocess
import sys
import time
from collections import defaultdict, namedtuple
from pathlib import Path

dry_run = sys.argv[1] == "1"
proc = Path(os.environ.get("GX_GUARD_PROC", "/proc") if dry_run else "/proc")
uid = os.geteuid()
page_kib = os.sysconf("SC_PAGE_SIZE") // 1024
Process = namedtuple("Process", "pid parent start rss tier")
protected = re.compile(
    r"^(claude|gnome-|gdm|Xwayland|Xorg|systemd|dbus|pipewire|wireplumber|"
    r"postgres|mysqld|redis|containerd|dockerd|docker-proxy|tmux|screen|"
    r"bash|sh$|dash|fish|zsh|sudo|ps$|awk|sleep|earlyoom|"
    r"kitty|ghostty|alacritty|wezterm|firefox|code$|code-insiders|nvim|vim|emacs)"
)
queued = re.compile(
    rf"^0::/user\.slice/user-{uid}\.slice/user@{uid}\.service/"
    r"(app|session)\.slice/\1-gxheavy\.slice/run-[^/]+\.scope(?:/|$)", re.M
)
tools = set("rustc cc1 cc1plus ld ld.lld mold pytest "
            "ninja make gradle build-site".split())
managers = {"npm", "npm-cli", "pnpm", "yarn", "bun", "npx"}
job_script = re.compile(r"(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|/)scripts/build\.[cm]?[jt]s$)")
job_task = re.compile(r"^(?:test|build|typecheck|e2e)(?:$|[:_-])")
codex = re.compile(r"^codex(?:-(?:x86_64|aarch64)-[^/]+)?$")
labels = ("", "build/test", "Codex worker", "interactive Codex")


def position(args, options):
    """Skip recognized options before a command or script operand."""
    i = 0
    while i < len(args) and args[i].startswith("-"):
        key, equals, _ = args[i].partition("=")
        if key not in options:
            break
        i += 1 + (options[key] and not equals)
    return args[i:]


def build_tool(command, args):
    if command == "cargo":
        args = position(args, {"--locked": False, "--offline": False, "--frozen": False})
        if args and args[0].startswith("+"):
            args = args[1:]
        return 1 if args and args[0] in {"build", "b", "check", "c", "test", "t", "bench", "rustc", "clippy"} else None
    if command == "playwright":
        return 1 if args[:1] == ["test"] else None
    if command in {"turbo", "nx"}:
        tasks = args[1:] if args[:1] in (["run"], ["run-many"]) else args
        if tasks[:1] in (["-t"], ["--target"], ["--targets"]):
            tasks = tasks[1:]
        task = tasks[0].split(":") if tasks else []
        return 1 if any(job_task.match(part) for part in task[:2]) else None
    if command in {"esbuild", "rollup", "webpack", "vitest", "tsc", "jest", "mocha"}:
        if any(arg != "--watch=false" and
               arg.split("=", 1)[0] in {"--service", "--serve", "--watch", "--watchAll", "-w", "--ui"} or
               arg.startswith("--serve-") for arg in args):
            return None
        if command == "vitest":
            return 1 if args[:1] == ["run"] or "--run" in args or "--watch=false" in args else None
        if command == "webpack" and args[:1] in (["serve"], ["server"], ["watch"], ["s"]):
            return None
        return 1
    return 1 if command in tools else 0


def classify(name, argv):
    if not argv:
        return None
    command = os.path.basename(argv[0])
    args = argv[1:]
    if protected.match(name) or protected.match(command):
        return None
    if name.startswith(("chrome", "chromium")):
        return 1 if any(arg.startswith("--user-data-dir=/tmp/playwright") for arg in args) else None

    if name == "node":
        args = position(args, {"-r": True, "--require": True, "--import": True,
                               "--loader": True, "--enable-source-maps": False,
                               "--max-old-space-size": True, "--max_old_space_size": True})
        if not args:
            return 0
        if args[0] == "--test":
            return 1
        if args[0].startswith("-"):
            return 0
        entry, *args = args
        command = re.sub(r"\.[cm]?[jt]s$", "", os.path.basename(entry))
        if protected.match(command) or "/@anthropic-ai/claude-code/" in entry:
            return None
        if job_script.search(entry):
            return 1
    elif name.startswith("npm ") and command.startswith("npm ") and not args:
        # npm replaces its process title with a single "npm run <task>" argument.
        command, *args = command.split()
    elif name != command[:15]:
        return 0

    tier = build_tool(command, args)
    if tier != 0:
        return tier
    if command in managers:
        args = position(args, {"--filter": True, "-C": True, "--dir": True,
                               "--prefix": True, "-w": True, "--workspace": True,
                               "-r": False, "--recursive": False})
        if args and (args[0] in {"test", "build", "typecheck"} or
                     (args[0] in {"run", "run-script"} and len(args) > 1 and job_task.match(args[1]))):
            return 1
        if command in {"npx", "bun", "pnpm", "yarn"} and args:
            if args[0] in {"exec", "dlx", "x"}:
                args = args[1:]
            if args:
                return build_tool(args[0], args[1:])
    if command in {"next", "vite", "astro", "nuxt", "svelte-kit", "go", "docker"}:
        if args[:1] == ["build"] or (command == "go" and args[:1] == ["test"]):
            return 1
    if command == "codex-companion":
        return 2
    if codex.fullmatch(command):
        args = position(args, {"-c": True, "--config": True, "-p": True, "--profile": True,
                               "-C": True, "--cd": True, "--yolo": False,
                               "--full-auto": False, "--oss": False, "--strict-config": False,
                               "--enable": True, "--disable": True})
        if args[:1] == ["mcp-server"]:
            return None
        return 2 if args[:1] in (["exec"], ["e"]) else 3
    return 0


def read_process(pid):
    directory = proc / str(pid)
    try:
        # stat wraps comm in parentheses, and comm itself can contain a ')'.
        header, fields = (directory / "stat").read_text(errors="replace").rsplit(")", 1)
        fields = fields.split()
        name = header.split("(", 1)[1]
        status = (directory / "status").read_text(errors="replace")
        owner = re.search(r"^Uid:\s+(\d+)\s+(\d+)", status, re.M)
        if fields[0] in {"Z", "X"} or not owner or owner.groups() != (str(uid), str(uid)):
            return None
        if queued.search((directory / "cgroup").read_text(errors="replace")):
            return None
        argv = os.fsdecode((directory / "cmdline").read_bytes()).rstrip("\0").split("\0")
        tier = classify(name, argv)
        return Process(pid, int(fields[1]), int(fields[19]), int(fields[21]) * page_kib, tier)
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        pass
    return None


def snapshot():
    processes = {}
    children = defaultdict(list)
    for entry in proc.iterdir():
        if entry.name.isdecimal() and (item := read_process(int(entry.name))):
            processes[item.pid] = item
            children[item.parent].append(item)
    return processes, children


def tree(roots, children, tier):
    seen = {root.pid: root for root in roots}
    members = list(seen.values())
    for parent in members:
        for child in children[parent.pid]:
            if (child.pid not in seen and child.start >= parent.start
                    and child.tier in (None, 0, tier)):
                seen[child.pid] = child
                members.append(child)
    return members


def live(process):
    current = read_process(process.pid)
    return current is not None and current.start == process.start and current.tier == process.tier


def send(process, fd, sig):
    if not live(process):
        return None
    try:
        signal.pidfd_send_signal(fd, sig)
        return True
    except ProcessLookupError:
        return None
    except OSError:
        return False


def under_pressure():
    command, *args = sys.argv[2:]
    return subprocess.run(["bash", "-c", command, "gx-memory-guard", *args],
                          stderr=subprocess.DEVNULL).returncode == 0


def stop(root, members):
    handles = {}
    unopened = {}
    tracked = {}

    def terminate(process):
        key = (process.pid, process.start)
        tracked[key] = process
        if process.tier != root.tier:
            return True
        if key in handles:
            return True
        if not live(process):
            unopened.pop(key, None)
            return False
        try:
            # Keep the kernel identity across the grace period, even if the PID is reused.
            fd = os.pidfd_open(process.pid)
        except OSError:
            unopened[key] = process
            return False
        unopened.pop(key, None)
        handles[key] = (process, fd)
        return send(process, fd, signal.SIGTERM)

    try:
        if not terminate(root):
            return False
        for member in members[1:]:
            terminate(member)
        deadline = time.monotonic() + 3
        while True:
            time.sleep(max(0, min(0.25, deadline - time.monotonic())))
            if not under_pressure():
                return True
            processes, children = snapshot()
            # Keep tracking observed children when their original parent exits.
            anchors = []
            for process in tracked.values():
                current = processes.get(process.pid)
                if (current is not None and current.start == process.start
                        and current.tier in (None, 0, root.tier)):
                    anchors.append(current)
            # Group membership cannot distinguish an orphan from a pipeline sibling.
            for member in tree(anchors, children, root.tier):
                terminate(member)
            if time.monotonic() >= deadline:
                break
        if not under_pressure():
            return True
        failed = [process.pid for process in unopened.values() if live(process)]
        for process, fd in handles.values():
            if send(process, fd, signal.SIGKILL) is False and live(process):
                failed.append(process.pid)
        if failed:
            print(f"incomplete stop for tree pid {root.pid}; signals failed for pid(s) {', '.join(map(str, failed))}")
            return None
        return True
    finally:
        for _, fd in handles.values():
            os.close(fd)


def probe_signaling():
    if not (hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")):
        print("Python lacks pidfd_open or pidfd_send_signal")
        return False
    try:
        fd = os.pidfd_open(os.getpid())
        try:
            signal.pidfd_send_signal(fd, 0)
        finally:
            os.close(fd)
    except OSError as error:
        print(f"pidfd probe failed: {error}")
        return False
    return True


def main():
    if not dry_run and not probe_signaling():
        return 2
    if sys.argv[1] == "--check-signaling":
        return 0
    try:
        return select_and_stop()
    except (OSError, ValueError, IndexError) as error:
        print(f"process scan failed: {error}")
        return 3


def candidates_for(processes, children, failed):
    candidates = []
    for process in processes.values():
        if not process.tier or (process.pid, process.start) in failed:
            continue
        parent = processes.get(process.parent)
        while parent and not parent.tier and parent.start <= process.start:
            parent = processes.get(parent.parent)
        if (parent and parent.tier == process.tier and parent.start <= process.start
                and (parent.pid, parent.start) not in failed):
            continue
        members = tree([process], children, process.tier)
        rss = sum(member.rss for member in members if member.tier == process.tier)
        candidates.append((process, rss, members))
    return candidates


def select_and_stop():
    failed = set()
    while True:
        processes, children = snapshot()
        candidates = candidates_for(processes, children, failed)
        if not candidates:
            break
        process, rss, members = min(candidates, key=lambda job: (job[0].tier, -job[1], job[0].pid))
        stopped = True if dry_run else stop(process, members)
        if stopped:
            print(process.pid, rss // 1024, labels[process.tier])
            return 0
        if stopped is None:
            return 4
        failed.add((process.pid, process.start))
    if failed:
        print("SIGTERM failed or the job exited for every eligible root")
        return 4
    return 0


if __name__ == "__main__":
    sys.exit(main())
PY
}

top_processes() {
  ps -eo pid=,rss=,comm= --sort=-rss | awk -v n="$1" -v self="$$" '
    $1 != self {
      pid=$1; rss=$2
      sub(/^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+/, "")
      printf "%s %d %s\n", pid, rss/1024, $0
      if (++k >= n) exit
    }'
}

if [[ "${1:-}" == --check-signaling ]]; then
  pick_build --check-signaling
  exit
fi

if ! host="$(host_available_mib)"; then
  say 'Memory guard skipped: no valid MemAvailable reading.'
  exit 0
fi
pressure=0
stalled && pressure=1

# Leave evidence: under pressure, name the largest processes in the journal.
if (( host < notify_below || pressure )); then
  while IFS= read -r line; do say 'Top RAM: pid %s' "$line"; done < <(top_processes 3)
fi

# Stage 1: transient, memory-limited GitGuardex workers only.
shopt -s nullglob
scopes=() sizes=() headrooms=()
for cgroup in "$manager"/{app,session}.slice/{app,session}-gxheavy.slice/run-*.scope; do
  IFS= read -r bytes < "$cgroup/memory.current" || continue
  IFS= read -r limit < "$cgroup/memory.max" || continue
  [[ "$bytes" =~ ^[0-9]+$ && "$limit" =~ ^[0-9]+$ ]] || continue
  (( bytes > 0 )) || continue
  available="$(available_mib "$host" "$cgroup")"
  (( available < threshold || (pressure && bytes >= 512*1024*1024) )) || continue
  unit="${cgroup##*/}"
  description="$(systemctl --user show --property=Description --value "$unit")" || continue
  [[ "$description" == 'GitGuardex heavy job' ]] || continue
  scopes+=("$cgroup")
  sizes+=("$bytes")
  headrooms+=("$available")
done

while read -r largest index; do
  [[ -n "$index" ]] || continue
  target_cgroup="${scopes[index]}"
  target="${target_cgroup##*/}"
  target_available="${headrooms[index]}"
  reason="below ${threshold} MiB RAM reserve"
  if (( target_available >= threshold )); then
    reason='sustained memory stalls (PSI full avg10 ≥35%, avg60 ≥20%)'
  fi
  say 'Memory warning: %s MiB effective headroom (%s); %s uses %s MiB.' "$target_available" "$reason" "$target" "$((largest/1024/1024))"
  (( ! dry_run )) || exit 0
  if ! systemctl --user kill --kill-whom=all --signal=SIGTERM "$target"; then
    say 'Memory guard: SIGTERM failed for %s.' "$target"
    continue
  fi
  say 'Memory guard: sent SIGTERM to queued scope %s.' "$target"
  alarm critical 0 "Low RAM: ${target_available} MiB free" "Stopping GitGuardex heavy job ${target} ($((largest/1024/1024)) MiB)."
  sleep 2
  if systemctl --user is-active --quiet "$target"; then
    if ! host="$(host_available_mib)"; then
      say 'Memory guard skipped SIGKILL for %s: no valid MemAvailable reading.' "$target"
    elif (( $(available_mib "$host" "$target_cgroup") < threshold )) || stalled; then
      systemctl --user kill --kill-whom=all --signal=SIGKILL "$target" ||
        say 'Memory guard: SIGKILL failed for %s.' "$target"
    fi
  fi
  exit 0
done < <(for index in "${!scopes[@]}"; do printf '%s %s\n' "${sizes[index]}" "$index"; done | sort -k1,1nr -k2,2n)

# Stage 2: heavy work started outside the queue (agent shells, tmux, Codex).
if (( host < critical || pressure )); then
  result=0
  selection="$(pick_build 2>&1)" || result=$?
  case "$result" in
    0) ;;
    2|126|127) say 'Memory guard: unqueued signaling unavailable: %s' "$selection"; exit 1 ;;
    4) say 'Memory guard: %s' "$selection"; exit 1 ;;
    *) say 'Memory guard: unqueued scan failed: %s' "$selection"; exit 1 ;;
  esac
  read -r rpid rmib label <<< "$selection" || true
  if [[ -n "${rpid:-}" ]]; then
    if (( dry_run )); then
      say 'CRITICAL: %s MiB host headroom; stopping %s tree pid %s (%s MiB).' "$host" "$label" "$rpid" "$rmib"
    else
      say 'CRITICAL: %s MiB host headroom; sent SIGTERM to %s tree pid %s (%s MiB).' "$host" "$label" "$rpid" "$rmib"
      alarm critical 0 "Low RAM: ${host} MiB free" "Sent SIGTERM to ${label} tree pid ${rpid} (${rmib} MiB)."
    fi
    exit 0
  fi
  say 'CRITICAL: %s MiB host headroom; no build/test/Codex tree to stop.' "$host"
  alarm critical 30 "Low RAM: ${host} MiB free" 'No build, test or Codex job to stop. Close something now.'
elif (( host < threshold )); then
  printf 'Memory warning: %s MiB host headroom; no eligible GitGuardex build/test to stop.\n' "$host"
  (( host >= notify_below )) ||
    alarm normal 120 "RAM running low: ${host} MiB free" "Below ${critical} MiB, builds, tests and Codex jobs are stopped automatically."
fi
