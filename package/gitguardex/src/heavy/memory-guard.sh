#!/usr/bin/env bash
# Host memory guard, installed by `gx mem-doctor --install-guard` and run every
# 5 seconds by a systemd user timer. Under low RAM it stops ONE job per tick:
#   1. the largest GitGuardex heavy scope (gx run-heavy) near its reserve;
#   2. otherwise, below GX_GUARD_CRITICAL_MIB, the largest build/test process
#      tree started outside the queue, then headless Codex, then interactive
#      Codex. Desktop, agent CLIs (claude), shells, databases are never chosen.
# It also raises a desktop alarm, so the user sees why work stopped.
set -euo pipefail
umask 077 # the log and state files name processes; keep them private

meminfo="${GX_GUARD_MEMINFO:-/proc/meminfo}"
total_mib="$(awk '/^MemTotal:/ && $2 ~ /^[0-9]+$/ {print int($2/1024); exit}' "$meminfo" 2>/dev/null || true)"
total_mib="${total_mib:-0}"
# Defaults fit 32 GiB and shrink with RAM, so a small host is not "low" at idle:
# reserve 7 GiB/22%, notify 5 GiB/16%, critical 3.5 GiB/11% (above earlyoom's 10%).
scaled() { local cap="$1" percent="$2" share; share=$(( total_mib * percent / 100 )); (( total_mib == 0 || share > cap )) && echo "$cap" || echo "$share"; }
threshold="${GX_BUILD_GUARD_AVAILABLE_MIB:-$(scaled 7168 22)}"
critical="${GX_GUARD_CRITICAL_MIB:-$(scaled 3584 11)}"
notify_below="${GX_GUARD_NOTIFY_MIB:-$(scaled 5120 16)}"
runaway_mib="${GX_GUARD_RUNAWAY_MIB:-$(( total_mib / 4 ))}"
growth_mib="${GX_GUARD_RUNAWAY_GROWTH_MIB:-200}" # per tick, to count as growing
psi="${GX_GUARD_PRESSURE:-/proc/pressure/memory}"
proc="${GX_GUARD_PROC:-/proc}"
uid="$(id -u)"
manager="${GX_GUARD_CGROUP_MANAGER:-/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service}"
state_dir="${XDG_RUNTIME_DIR:-/tmp}/gx-memory-guard-$uid"
dry_run=0
[[ "${1:-}" != --dry-run ]] || dry_run=1

# Never stopped, and never signalled as part of another job's tree.
protected='^(claude|gnome-.*|gdm.*|Xwayland|Xorg|systemd.*|\(sd-pam\)|dbus.*|pipewire.*|wireplumber|plasmashell|kwin.*|postgres|mysqld|redis-server|containerd.*|dockerd|docker-proxy|tmux.*|screen|bash|sh|dash|fish|zsh|sudo|ps|awk|sleep|earlyoom|kitty|ghostty|alacritty|wezterm.*|chrome|chromium|firefox.*|code|nvim|vim|emacs)$'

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

host_available_mib() { # fails on a missing or malformed reading: no reading, no action
  awk '/^MemAvailable:/ && $2 ~ /^[0-9]+$/ {print int($2/1024); found=1; exit} END {exit !found}' "$meminfo" 2>/dev/null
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
stalled() { # true only for a well-formed "full" row over the limits
  [[ -r "$psi" ]] &&
    awk '/^full / && $2 ~ /^avg10=[0-9.]+$/ && $3 ~ /^avg60=[0-9.]+$/ {
      split($2,a,"="); split($3,b,"="); hit=(a[2]>=35 && b[2]>=20); exit
    } END {exit !hit}' "$psi" 2>/dev/null
}
short_of_ram() { # short_of_ram <limit-MiB>: fresh reading below the limit, or stalled
  local now
  now="$(host_available_mib)" || return 1
  (( now < $1 )) || stalled
}

alarm() { # alarm <urgency> <min-interval-s> <title> <body>
  (( ! dry_run )) || return 0
  local now last=0
  mkdir -p "$state_dir" 2>/dev/null || return 0
  now="$(date +%s)"
  [[ -r "$state_dir/notify-$1" ]] && read -r last < "$state_dir/notify-$1" || true
  [[ "$last" =~ ^[0-9]+$ ]] || last=0
  (( now - last >= $2 )) || return 0
  printf '%s\n' "$now" > "$state_dir/notify-$1"
  command -v notify-send >/dev/null &&
    notify-send -u "$1" -a 'GitGuardex memory guard' -i dialog-warning "$3" "$4" 2>/dev/null || true
  if [[ "$1" == critical ]] && command -v canberra-gtk-play >/dev/null; then
    canberra-gtk-play -i dialog-warning >/dev/null 2>&1 &
  fi
}

# One snapshot of this user's processes: "pid ppid rss-KiB cgroup comm args".
snapshot="$(ps -u "$uid" -o pid=,ppid=,rss=,cgroup:400=,comm=,args= 2>/dev/null || true)"

# Classify every process (tier 1 build/test, 2 headless Codex, 3 interactive
# Codex, 0 other, -1 protected) and print "<pid> <ppid> <rss> <tier> <queued> <comm> <args>".
classified() {
  awk -v self="$$" -v protected="$protected" '
  function tier(c, a,   b) {
    if (c ~ protected && !(c ~ /^chrom/ && a ~ /--user-data-dir=\/tmp\/playwright/)) return -1
    b = a; sub(/ .*/, "", b); sub(/.*\//, "", b)
    # Codex first: servers and other subcommands are never jobs, whatever their arguments say.
    if (a ~ /(^|[ \/])codex( [^ ]+)* (app-server|mcp-server|mcp|login|logout|proto|completion|sandbox)( |$)/) return -1
    if (a ~ /(^|[ \/])codex( [^ ]+)* (exec|e)( |$)|codex-companion/) return 2
    # Dev servers and watchers are long-lived helpers, not finite builds or tests.
    if (a ~ /(^|[ \/])(esbuild|webpack|tsc|vite|vitest|jest|next|astro|nuxt)( [^ ]+)* (--service|--serve|--watch|-w|serve|dev|preview)( |=|$)/) return 0
    if (b ~ /^(cargo|rustc|cc1|cc1plus|ld|ld\.lld|mold|tsc|vitest|jest|mocha|pytest|webpack|esbuild|rollup|ninja|make|gradle)$/) return 1
    if (a ~ /(^|[ \/])(vitest|jest|mocha|playwright|tsc|turbo|nx)( |$)/) return 1
    if (a ~ /--test( |$)|\.(test|spec)\.[cm]?[jt]sx?( |$)|build-site|scripts\/build|(next|vite|astro|nuxt|svelte-kit) build|go (build|test)|docker build/) return 1
    if (a ~ /(^|\/)(npm|pnpm|yarn|bun|npx)( [^ ]+)* (test|build|typecheck|run (test|build|typecheck|e2e)[^ ]*)( |$)/) return 1
    if (a ~ /--user-data-dir=\/tmp\/playwright/) return 1
    if (a ~ /(^|\/)codex( |$)|launch codex/) return 3
    return 0
  }
  NF >= 5 && $1 != self {
    a=$0; sub(/^ *[0-9]+ +[0-9]+ +[0-9]+ +[^ ]+ +[^ ]+ */, "", a)
    queued=($4 ~ /-gxheavy\.slice\/run-[^\/]+\.scope/) # stage 1 owns queued jobs
    printf "%s %s %s %d %d %s %s\n", $1, $2, $3, tier($5, a), queued, $5, a
  }' <<< "$snapshot"
}

# Print "<root-pid> <tier> <tree-MiB> <args>" for the unqueued job tree to stop:
# lowest tier first (build/test, then headless Codex, then interactive Codex), then largest.
pick_job() {
  classified | awk '
  { pid=$1; pp[pid]=$2; rss[pid]=$3; t[pid]=$4; q[pid]=$5; kids[$2]=kids[$2] " " pid
    a=$0; for (i=1;i<=6;i++) sub(/^ *[^ ]+ +/, "", a); args[pid]=a }
  function treerss(p,   n, i, s, k) { s=(t[p] < 0 ? 0 : rss[p]); n=split(kids[p], k, " "); for (i=1;i<=n;i++) s+=treerss(k[i]); return s }
  END {
    for (p in t) {
      if (t[p] < 1 || q[p]) continue
      r=p; while ((pp[r] in t) && t[pp[r]]==t[p] && !q[pp[r]]) r=pp[r]  # job root: climb within one tier
      if (r in seen) continue; seen[r]=1
      s=treerss(r); score=t[p]*1e12 - s
      if (best=="" || score<bestscore) { best=r; bestscore=score; bt=t[p]; bs=s }
    }
    if (best!="") printf "%s %d %d %s\n", best, bt, bs/1024, substr(args[best],1,160)
  }'
}

start_time() { awk '{sub(/.*\) /, ""); print $20}' "$proc/$1/stat" 2>/dev/null || true; }

# Print "<pid> <start-time>" for a tree, skipping protected descendants (a shell
# or agent CLI beneath a job is not signalled; its own children still are).
tree_members() {
  local pid
  while read -r pid; do printf '%s %s\n' "$pid" "$(start_time "$pid")"; done < <(
    classified | awk -v root="$1" '
      { k[$2]=k[$2] " " $1; t[$1]=$4 }
      END { q[1]=root; n=1; i=1
        while (i<=n) { p=q[i++]; if (p==root || t[p] >= 0) print p; m=split(k[p], c, " "); for (j=1;j<=m;j++) q[++n]=c[j] } }')
}

# signal_members <signal> <members>: only processes whose start time still
# matches, so a PID reused during the grace period is never hit.
signal_members() {
  local sig="$1" pid start
  while read -r pid start; do
    [[ -n "$pid" && -n "$start" && "$(start_time "$pid")" == "$start" ]] || continue
    kill "-$sig" "$pid" 2>/dev/null || true
  done <<< "$2"
}

if ! host="$(host_available_mib)"; then
  echo 'Memory guard: no valid MemAvailable reading; no action this tick.'
  exit 0
fi
pressure=0
stalled && pressure=1

# Stage 0: one runaway process (default: a quarter of RAM) that grew by at least
# GX_GUARD_RUNAWAY_GROWTH_MIB since the last tick is stopped once RAM falls below
# the reserve, before it drains RAM and earlyoom picks a browser tab.
if (( runaway_mib > 0 )); then
  read -r big_pid big_kib big_tier big_comm big_args < <(
    classified | awk '$4 >= 0 && !$5' | sort -k3,3nr | awk '{a=$0; for (i=1;i<=6;i++) sub(/^ *[^ ]+ +/, "", a); print $1, $3, $4, $6, a; exit}') || true
  if [[ -n "${big_pid:-}" ]]; then
    big_mib=$(( big_kib / 1024 ))
    big_start="$(start_time "$big_pid")"
    last_pid='' last_start='' last_mib=0
    mkdir -p "$state_dir" 2>/dev/null &&
      { read -r last_pid last_start last_mib < "$state_dir/runaway-sample" || true; } 2>/dev/null
    printf '%s %s %s\n' "$big_pid" "${big_start:-0}" "$big_mib" > "$state_dir/runaway-sample" 2>/dev/null || true
    if [[ "$last_pid" == "$big_pid" && "$last_start" == "${big_start:-0}" ]] &&
      (( big_mib >= runaway_mib && big_mib - ${last_mib:-0} >= growth_mib && host < threshold )); then
      say 'RUNAWAY: pid %s %s uses %s MiB (+%s MiB in one tick; limit %s MiB, %s MiB free): %s' \
        "$big_pid" "$big_comm" "$big_mib" "$(( big_mib - last_mib ))" "$runaway_mib" "$host" "$big_args"
      (( ! dry_run )) || exit 0
      members="$(tree_members "$big_pid")"
      signal_members TERM "$members"
      alarm critical 0 "Runaway process stopped: ${big_mib} MiB" "${big_comm} pid ${big_pid} grew past ${runaway_mib} MiB."
      sleep 3
      if short_of_ram "$threshold"; then signal_members KILL "$members"; fi
      exit 0
    fi
  fi
fi

# Leave evidence: under pressure, name the largest processes in the journal.
if (( host < notify_below || pressure )); then
  while IFS= read -r line; do say 'Top RAM: pid %s' "$line"; done < <(
    sort -k3,3nr <<< "$snapshot" | awk 'NF >= 5 {a=$0; for (i=1;i<=5;i++) sub(/^ *[^ ]+ +/, "", a); printf "%s %d %s %s\n", $1, $3/1024, $5, substr(a,1,160); if (++k >= 3) exit}')
fi

# Stage 1: transient, memory-limited GitGuardex workers only. Try eligible
# scopes from the largest down; the first that accepts SIGTERM ends the tick.
shopt -s nullglob
candidates=''
for cgroup in "$manager"/{app,session}.slice/{app,session}-gxheavy.slice/run-*.scope; do
  IFS= read -r bytes < "$cgroup/memory.current" || continue
  IFS= read -r limit < "$cgroup/memory.max" || continue
  [[ "$bytes" =~ ^[0-9]+$ && "$limit" =~ ^[0-9]+$ ]] || continue
  available="$(available_mib "$host" "$cgroup")"
  (( available < threshold || (pressure && bytes >= 512*1024*1024) )) || continue
  unit="${cgroup##*/}"
  description="$(systemctl --user show --property=Description --value "$unit" 2>/dev/null)" || continue
  [[ "$description" == 'GitGuardex heavy job' ]] || continue
  candidates+="$bytes $available $cgroup"$'\n'
done

while read -r bytes target_available target_cgroup; do
  [[ -n "${target_cgroup:-}" ]] || continue
  target="${target_cgroup##*/}"
  reason="below ${threshold} MiB RAM reserve"
  if (( target_available >= threshold )); then
    reason='sustained memory stalls (PSI full avg10 ≥35%, avg60 ≥20%)'
  fi
  say 'Memory warning: %s MiB effective headroom (%s); %s uses %s MiB.' "$target_available" "$reason" "$target" "$((bytes/1024/1024))"
  (( ! dry_run )) || exit 0
  if ! systemctl --user kill --kill-whom=all --signal=SIGTERM "$target" 2>/dev/null; then
    say 'Memory guard: SIGTERM failed for %s; trying the next scope.' "$target"
    continue
  fi
  alarm critical 30 "Low RAM: ${target_available} MiB free" "Stopping GitGuardex heavy job ${target} ($((bytes/1024/1024)) MiB)."
  sleep 2
  # Escalate only the scope that accepted SIGTERM, and only while RAM is still short.
  if systemctl --user is-active --quiet "$target" && now="$(host_available_mib)" &&
    { (( $(available_mib "$now" "$target_cgroup") < threshold )) || stalled; }; then
    systemctl --user kill --kill-whom=all --signal=SIGKILL "$target" || true
  fi
  exit 0
done < <(sort -k1,1nr <<< "$candidates")

# Stage 2: heavy work started outside the queue (agent shells, tmux, Codex).
if (( host < critical || pressure )); then
  read -r rpid rtier rmib rargs < <(pick_job) || true
  if [[ -n "${rpid:-}" ]]; then
    label=('' 'build/test' 'Codex worker' 'interactive Codex')
    say 'CRITICAL: %s MiB host headroom; stopping %s tree pid %s (%s MiB): %s' "$host" "${label[$rtier]}" "$rpid" "$rmib" "$rargs"
    (( ! dry_run )) || exit 0
    members="$(tree_members "$rpid")"
    signal_members TERM "$members"
    alarm critical 0 "Low RAM: ${host} MiB free" "Stopped ${label[$rtier]} pid ${rpid} (${rmib} MiB)."
    sleep 3
    # Escalate only while RAM is still short; a job that exits on SIGTERM frees it.
    if short_of_ram "$critical"; then signal_members KILL "$members"; fi
    exit 0
  fi
  say 'CRITICAL: %s MiB host headroom; no build/test/Codex tree to stop.' "$host"
  alarm critical 30 "Low RAM: ${host} MiB free" 'No build, test or Codex job to stop. Close something now.'
elif (( host < threshold )); then
  printf 'Memory warning: %s MiB host headroom; no eligible GitGuardex build/test to stop.\n' "$host"
  (( host >= notify_below )) ||
    alarm normal 120 "RAM running low: ${host} MiB free" "Below ${critical} MiB, builds, tests and Codex jobs are stopped automatically."
fi
