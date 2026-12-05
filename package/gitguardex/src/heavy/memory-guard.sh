#!/usr/bin/env bash
# Host memory guard, installed by `gx mem-doctor --install-guard` and run every
# 5 seconds by a systemd user timer. Under low RAM it stops ONE job per tick:
#   1. the largest GitGuardex heavy scope (gx run-heavy) near its reserve;
#   2. otherwise, below GX_GUARD_CRITICAL_MIB, the largest build/test process
#      tree started outside the queue, then headless Codex, then interactive
#      Codex. Desktop, agent CLIs (claude), shells, databases are never chosen.
# It also raises a desktop alarm, so the user sees why work stopped.
set -euo pipefail

meminfo="${GX_GUARD_MEMINFO:-/proc/meminfo}"
total_mib="$(awk '/^MemTotal:/ {print int($2/1024); exit}' "$meminfo")"
total_mib="${total_mib:-0}"
# Defaults fit 32 GiB and shrink with RAM, so a small host is not "low" at idle:
# reserve 7 GiB/22%, notify 5 GiB/16%, critical 3.5 GiB/11% (above earlyoom's 10%).
scaled() { local cap="$1" percent="$2" share; share=$(( total_mib * percent / 100 )); (( total_mib == 0 || share > cap )) && echo "$cap" || echo "$share"; }
threshold="${GX_BUILD_GUARD_AVAILABLE_MIB:-$(scaled 7168 22)}"
critical="${GX_GUARD_CRITICAL_MIB:-$(scaled 3584 11)}"
notify_below="${GX_GUARD_NOTIFY_MIB:-$(scaled 5120 16)}"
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
    awk '/^full / {split($2,a,"="); split($3,b,"="); exit !(a[2]>=35 && b[2]>=20)}' "$psi"
}

alarm() { # alarm <urgency> <min-interval-s> <title> <body>
  (( ! dry_run )) || return 0
  local dir="${XDG_RUNTIME_DIR:-/tmp}/gx-memory-guard" now last=0
  mkdir -p "$dir"
  now="$(date +%s)"
  [[ -r "$dir/notify-$1" ]] && read -r last < "$dir/notify-$1"
  (( now - last >= $2 )) || return 0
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
    # Codex: headless "exec" runs are workers; a bare TUI launch is interactive.
    # Servers and other subcommands (app-server, mcp-server, login, ...) are never stopped.
    if (a ~ /codex( [^ ]+)* (app-server|mcp-server|mcp|login|logout|proto|completion|sandbox)( |$)/) return 0
    if (a ~ /codex( [^ ]+)* (exec|e)( |$)|codex-companion/) return 2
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

# Print "<pid> <rss-MiB> <comm> <args>" for the N largest processes (all, or
# only those an agent may stop when the second argument is "stoppable").
top_processes() {
  ps -eo pid=,rss=,comm=,args= --sort=-rss | awk -v n="$1" -v only="${2:-}" -v self="$$" '
    $1 == self { next }
    only == "stoppable" && $3 ~ /^(claude|gnome-|gdm|Xwayland|Xorg|systemd|dbus|pipewire|wireplumber|postgres|mysqld|redis|containerd|dockerd|tmux|screen|bash|sh|dash|fish|zsh|sudo|earlyoom|kitty|ghostty|alacritty|wezterm|chrome|firefox)/ { next }
    { a=$0; sub(/^ *[0-9]+ +[0-9]+ +[^ ]+ +/, "", a); printf "%s %d %s %s\n", $1, $2/1024, $3, substr(a,1,200); if (++k >= n) exit }'
}

host="$(host_available_mib)"
pressure=0
stalled && pressure=1

# Stage 0: one runaway process (default: a quarter of RAM) is stopped once RAM
# falls below the reserve, before it drains RAM and earlyoom picks a browser tab.
runaway_mib="${GX_GUARD_RUNAWAY_MIB:-$(( total_mib / 4 ))}"
if (( runaway_mib > 0 )); then
  read -r big_pid big_mib big_comm big_args < <(top_processes 1 stoppable) || true
  # Only once RAM runs short: a large process on an otherwise healthy host stays.
  if [[ -n "${big_pid:-}" ]] && (( big_mib >= runaway_mib && host < threshold )); then
    say 'RUNAWAY: pid %s %s uses %s MiB (limit %s MiB, %s MiB free): %s' "$big_pid" "$big_comm" "$big_mib" "$runaway_mib" "$host" "$big_args"
    (( ! dry_run )) || exit 0
    mapfile -t pids < <(tree_pids "$big_pid")
    kill -TERM "${pids[@]}" 2>/dev/null || true
    alarm critical 0 "Runaway process stopped: ${big_mib} MiB" "${big_comm} pid ${big_pid}: ${big_args:0:120}"
    sleep 3
    kill -KILL "${pids[@]}" 2>/dev/null || true
    exit 0
  fi
fi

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
  alarm critical 30 "Low RAM: ${target_available} MiB free" "Stopping GitGuardex heavy job ${target} ($((largest/1024/1024)) MiB)."
  systemctl --user kill --kill-whom=all --signal=SIGTERM "$target" || exit 0
  sleep 2
  if systemctl --user is-active --quiet "$target" &&
    { (( $(available_mib "$(host_available_mib)" "$target_cgroup") < threshold )) || stalled; }; then
    systemctl --user kill --kill-whom=all --signal=SIGKILL "$target" || true
  fi
  exit 0
fi

# Stage 2: heavy work started outside the queue (agent shells, tmux, Codex).
if (( host < critical || pressure )); then
  read -r rpid rtier rmib rargs < <(pick_runaway) || true
  if [[ -n "${rpid:-}" ]]; then
    label=('' 'build/test' 'Codex worker' 'interactive Codex')
    say 'CRITICAL: %s MiB host headroom; stopping %s tree pid %s (%s MiB): %s' "$host" "${label[$rtier]}" "$rpid" "$rmib" "$rargs"
    (( ! dry_run )) || exit 0
    mapfile -t pids < <(tree_pids "$rpid")
    kill -TERM "${pids[@]}" 2>/dev/null || true
    alarm critical 0 "Low RAM: ${host} MiB free" "Stopped ${label[$rtier]} (${rmib} MiB): ${rargs:0:90}"
    sleep 3
    # Escalate only while RAM is still short; a job that exits on SIGTERM frees it.
    if (( $(host_available_mib) < critical )) || stalled; then
      kill -KILL "${pids[@]}" 2>/dev/null || true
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
