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

host="$(host_available_mib)"
pressure=0
stalled && pressure=1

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
  printf 'Memory warning: %s MiB effective headroom (%s); %s uses %s MiB.\n' "$target_available" "$reason" "$target" "$((largest/1024/1024))"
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
    printf 'CRITICAL: %s MiB host headroom; stopping %s tree pid %s (%s MiB): %s\n' "$host" "${label[$rtier]}" "$rpid" "$rmib" "$rargs"
    (( ! dry_run )) || exit 0
    mapfile -t pids < <(tree_pids "$rpid")
    kill -TERM "${pids[@]}" 2>/dev/null || true
    alarm critical 0 "Low RAM: ${host} MiB free" "Stopped ${label[$rtier]} (${rmib} MiB): ${rargs:0:90}"
    sleep 3
    kill -KILL "${pids[@]}" 2>/dev/null || true
    exit 0
  fi
  printf 'CRITICAL: %s MiB host headroom; no build/test/Codex tree to stop.\n' "$host"
  alarm critical 30 "Low RAM: ${host} MiB free" 'No build, test or Codex job to stop. Close something now.'
elif (( host < threshold )); then
  printf 'Memory warning: %s MiB host headroom; no eligible GitGuardex build/test to stop.\n' "$host"
  (( host >= notify_below )) ||
    alarm normal 120 "RAM running low: ${host} MiB free" "Below ${critical} MiB, builds, tests and Codex jobs are stopped automatically."
fi
