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
say() { # say <printf-format> [args...]: journal line + timestamped log file entry
  local line
  # shellcheck disable=SC2059
  line="$(printf "$@")"
  printf '%s\n' "$line"
  (( ! dry_run )) || return 0
  mkdir -p "${log_file%/*}" 2>/dev/null || return 0
  if [[ -f "$log_file" ]] && (( $(stat -c %s "$log_file" 2>/dev/null || echo 0) > 5242880 )); then
    mv -f "$log_file" "$log_file.1" 2>/dev/null || true
  fi
  printf '%s %s\n' "$(date '+%F %T')" "$line" >> "$log_file" 2>/dev/null || true
}

host_available_mib() {
  awk '/^MemAvailable:/ {print int($2/1024); exit}' "$meminfo"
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

alarm() { # alarm <urgency> <min-interval-s> <title> <body>
  (( ! dry_run )) || return 0
  local dir="${XDG_RUNTIME_DIR:-/tmp}/gx-memory-guard" now last=0
  mkdir -p "$dir"
  now="$(date +%s)"
  [[ -r "$dir/notify-$1" ]] && read -r last < "$dir/notify-$1"
  (( $2 == 0 || now - last >= $2 )) || return 0
  printf '%s\n' "$now" > "$dir/notify-$1"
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
  python3 - "$dry_run" <<'PY'
import os
import re
import signal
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
tools = set("cargo rustc cc1 cc1plus ld ld.lld mold tsc vitest jest mocha pytest "
            "playwright webpack esbuild rollup ninja make gradle turbo nx build-site".split())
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

    if command in tools:
        return 1
    if command in managers:
        args = position(args, {"--filter": True, "-C": True, "--dir": True,
                               "--prefix": True, "-w": True, "--workspace": True,
                               "-r": False, "--recursive": False})
        if args and (args[0] in {"test", "build", "typecheck"} or
                     (args[0] in {"run", "run-script"} and len(args) > 1 and job_task.match(args[1])) or
                     (command == "npx" and args[0] in tools)):
            return 1
    if command in {"next", "vite", "astro", "nuxt", "svelte-kit", "go", "docker"}:
        if args[:1] == ["build"] or (command == "go" and args[:1] == ["test"]):
            return 1
    if command == "codex-companion":
        return 2
    if codex.fullmatch(command):
        args = position(args, {"-c": True, "--config": True, "-p": True, "--profile": True,
                               "-C": True, "--cd": True, "--yolo": False,
                               "--full-auto": False, "--oss": False})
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
        if tier is not None:
            return Process(pid, int(fields[1]), int(fields[19]), int(fields[21]) * page_kib, tier)
    except (OSError, ValueError, IndexError):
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


def tree(root, children):
    members = [root]
    for parent in members:
        members.extend(child for child in children[parent.pid] if child.start >= parent.start)
    return members


def send(process, fd, sig):
    current = read_process(process.pid)
    if current is None or current.start != process.start:
        return False
    try:
        signal.pidfd_send_signal(fd, sig)
        return True
    except OSError:
        return False


def stop(root, members):
    handles = {}

    def terminate(process):
        key = (process.pid, process.start)
        if key in handles:
            return True
        try:
            # Keep the kernel identity across the grace period, even if the PID is reused.
            fd = os.pidfd_open(process.pid)
        except OSError:
            return False
        if not send(process, fd, signal.SIGTERM):
            os.close(fd)
            return False
        handles[key] = (process, fd)
        return True

    try:
        if not terminate(root):
            return False
        for member in members[1:]:
            terminate(member)
        deadline = time.monotonic() + 3
        while True:
            time.sleep(max(0, min(0.25, deadline - time.monotonic())))
            processes, children = snapshot()
            # Keep tracking observed children when their original parent exits.
            for process, fd in list(handles.values()):
                if send(process, fd, 0):
                    for member in tree(process, children)[1:]:
                        terminate(member)
            if time.monotonic() >= deadline:
                break
        for process, fd in handles.values():
            send(process, fd, signal.SIGKILL)
        return True
    finally:
        for _, fd in handles.values():
            os.close(fd)


def main():
    if not dry_run and not (hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")):
        return
    processes, children = snapshot()
    candidates = []
    for process in processes.values():
        parent = processes.get(process.parent)
        if not process.tier or (parent and parent.tier == process.tier):
            continue
        members = tree(process, children)
        rss = sum(member.rss for member in members)
        candidates.append((process, rss, members))
    for process, rss, members in sorted(candidates, key=lambda job: (job[0].tier, -job[1], job[0].pid)):
        if dry_run or stop(process, members):
            print(process.pid, rss // 1024, labels[process.tier])
            return


if __name__ == "__main__":
    main()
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

host="$(host_available_mib)"
pressure=0
stalled && pressure=1

# Leave evidence: under pressure, name the largest processes in the journal.
if (( host < notify_below || pressure )); then
  while IFS= read -r line; do say 'Top RAM: pid %s' "$line"; done < <(top_processes 3)
fi

# Stage 1: transient, memory-limited GitGuardex workers only.
shopt -s nullglob
target='' target_cgroup='' largest=0 target_available=0
for cgroup in "$manager"/{app,session}.slice/{app,session}-gxheavy.slice/run-*.scope; do
  IFS= read -r bytes < "$cgroup/memory.current" || continue
  IFS= read -r limit < "$cgroup/memory.max" || continue
  [[ "$bytes" =~ ^[0-9]+$ && "$limit" =~ ^[0-9]+$ ]] || continue
  (( bytes > largest )) || continue
  available="$(available_mib "$host" "$cgroup")"
  (( available < threshold || (pressure && bytes >= 512*1024*1024) )) || continue
  unit="${cgroup##*/}"
  description="$(systemctl --user show --property=Description --value "$unit")" || continue
  [[ "$description" == 'GitGuardex heavy job' ]] || continue
  largest="$bytes"
  target="$unit"
  target_cgroup="$cgroup"
  target_available="$available"
done

if [[ -n "$target" ]]; then
  reason="below ${threshold} MiB RAM reserve"
  if (( target_available >= threshold )); then
    reason='sustained memory stalls (PSI full avg10 ≥35%, avg60 ≥20%)'
  fi
  say 'Memory warning: %s MiB effective headroom (%s); %s uses %s MiB.' "$target_available" "$reason" "$target" "$((largest/1024/1024))"
  (( ! dry_run )) || exit 0
  systemctl --user kill --kill-whom=all --signal=SIGTERM "$target" || exit 0
  alarm critical 0 "Low RAM: ${target_available} MiB free" "Stopping GitGuardex heavy job ${target} ($((largest/1024/1024)) MiB)."
  sleep 2
  if systemctl --user is-active --quiet "$target" &&
    { (( $(available_mib "$(host_available_mib)" "$target_cgroup") < threshold )) || stalled; }; then
    systemctl --user kill --kill-whom=all --signal=SIGKILL "$target" || true
  fi
  exit 0
fi

# Stage 2: heavy work started outside the queue (agent shells, tmux, Codex).
if (( host < critical || pressure )); then
  read -r rpid rmib label < <(pick_build) || true
  if [[ -n "${rpid:-}" ]]; then
    say 'CRITICAL: %s MiB host headroom; stopping %s tree pid %s (%s MiB).' "$host" "$label" "$rpid" "$rmib"
    alarm critical 0 "Low RAM: ${host} MiB free" "Stopped ${label} tree pid ${rpid} (${rmib} MiB)."
    exit 0
  fi
  say 'CRITICAL: %s MiB host headroom; no build/test/Codex tree to stop.' "$host"
  alarm critical 30 "Low RAM: ${host} MiB free" 'No build, test or Codex job to stop. Close something now.'
elif (( host < threshold )); then
  printf 'Memory warning: %s MiB host headroom; no eligible GitGuardex build/test to stop.\n' "$host"
  (( host >= notify_below )) ||
    alarm normal 120 "RAM running low: ${host} MiB free" "Below ${critical} MiB, builds, tests and Codex jobs are stopped automatically."
fi
