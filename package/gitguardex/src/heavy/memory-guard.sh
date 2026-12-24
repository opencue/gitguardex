#!/usr/bin/env bash
# Host memory guard, installed by `gx mem-doctor --install-guard` and run every
# 5 seconds by a systemd user timer. Under low RAM it stops ONE job per tick:
#   1. the largest GitGuardex heavy scope (gx run-heavy) near its reserve;
#   2. otherwise, below GX_GUARD_CRITICAL_MIB, the largest build/test process
#      tree started outside the queue, then headless Codex, then interactive
#      Codex. Desktop, agent CLIs (claude), shells, databases are never chosen.
# Before killing, it PAUSES: between GX_GUARD_FREEZE_MIB and the critical level
# it freezes the largest build/test job (systemctl freeze for queued scopes,
# SIGSTOP for an unqueued tree) so the work survives; it thaws one job per tick
# once RAM is back above the notify level (GX_GUARD_THAW_MIB), and stops a job
# frozen longer than GX_GUARD_FREEZE_MAX_S (an unqueued tree only below the critical
# level; above it the tree is resumed and exempted from further freezing). Never
# worse than before freezing existed. GX_GUARD_FREEZE=0 restores kill-only;
# `memory-guard.sh --thaw` thaws everything it froze.
# It also raises a desktop alarm, so the user sees why work stopped.
set -euo pipefail
umask 077 # the log and state files name processes; keep them private

meminfo="${GX_GUARD_MEMINFO:-/proc/meminfo}"
total_mib="$(awk '/^MemTotal:/ && $2 ~ /^[0-9]+$/ {print int($2/1024); exit}' "$meminfo" 2>/dev/null || true)"
total_mib="${total_mib:-0}"
# Defaults fit 32 GiB and shrink with RAM, so a small host is not "low" at idle:
# reserve 7 GiB/22%, notify 5 GiB/16%, critical 3.5 GiB/11% (above earlyoom's 10%).
scaled() { local cap="$1" percent="$2" share; share=$(( total_mib * percent / 100 )); (( total_mib == 0 || share > cap )) && echo "$cap" || echo "$share"; }
mib() { # mib <override> <default>: a whole-MiB override, else the default
  if [[ "$1" =~ ^[0-9]+$ ]]; then echo "$(( 10#$1 ))"; else # base 10: "08" is 8, not octal
    [[ -z "$1" ]] || echo "Memory guard: ignoring non-numeric MiB value '$1'." >&2
    echo "$2"; fi
}
threshold="$(mib "${GX_BUILD_GUARD_AVAILABLE_MIB:-}" "$(scaled 7168 22)")"
critical="$(mib "${GX_GUARD_CRITICAL_MIB:-}" "$(scaled 3584 11)")"
notify_below="$(mib "${GX_GUARD_NOTIFY_MIB:-}" "$(scaled 5120 16)")"
freeze_on=1; [[ "${GX_GUARD_FREEZE:-1}" != 0 ]] || freeze_on=0
freeze_below="$(mib "${GX_GUARD_FREEZE_MIB:-}" "$(( (critical + notify_below) / 2 ))")" # freeze between this and critical
thaw_above="$(mib "${GX_GUARD_THAW_MIB:-}" "$notify_below")"
freeze_max="$(mib "${GX_GUARD_FREEZE_MAX_S:-}" 600)" # a job frozen longer than this is stopped
runaway_mib="$(mib "${GX_GUARD_RUNAWAY_MIB:-}" "$(( total_mib / 4 ))")"
growth_mib="$(mib "${GX_GUARD_RUNAWAY_GROWTH_MIB:-}" 200)" # per tick, to count as growing
psi="${GX_GUARD_PRESSURE:-/proc/pressure/memory}"
uid="$(id -u)"
manager="${GX_GUARD_CGROUP_MANAGER:-/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service}"
state_dir="${XDG_RUNTIME_DIR:-$HOME/.local/state/gitguardex}/gx-memory-guard"
# Samples and notification stamps steer decisions: only trust a private directory.
mkdir -p "$state_dir" 2>/dev/null || true
if [[ -L "$state_dir" || ! -d "$state_dir" || ! -O "$state_dir" ]]; then state_dir=''; fi
dry_run=0
[[ "${1:-}" != --dry-run ]] || dry_run=1
frozen_file=''; exempt_file=''
[[ -z "$state_dir" ]] || frozen_file="$state_dir/frozen" # "kind target start frozen-at-epoch"
[[ -z "$state_dir" ]] || exempt_file="$state_dir/exempt" # "kind target start": timed out in the freeze band, never frozen again
# Freezing needs critical < freeze level <= thaw level, or a frozen job could be stopped yet never resumed.
levels_ok=1; (( critical < freeze_below && freeze_below <= thaw_above )) || levels_ok=0
shopt -s nullglob

# Never stopped, and never signalled as part of another job's tree.
protected='^(claude|gnome-.*|gdm.*|Xwayland|Xorg|systemd.*|\(sd-pam\)|dbus.*|pipewire.*|wireplumber|plasmashell|kwin.*|postgres|mysqld|redis-server|containerd.*|dockerd|docker-proxy|tmux.*|screen|bash|sh|dash|fish|zsh|sudo|ps|awk|sleep|earlyoom|kitty|ghostty|alacritty|wezterm.*|chrome|chromium|firefox.*|code|nvim|vim|emacs)$'

log_file="${GX_GUARD_LOG:-${XDG_STATE_HOME:-$HOME/.local/state}/gitguardex/memory-guard.log}"
top='' # "Top RAM" lines of this tick, written with the next line that is (see report_idle)
flush_top() {
  local line lines="$top"
  [[ -n "$lines" ]] || return 0
  top='' # before say, which calls back here
  (( dry_run )) || [[ -z "$state_dir" ]] || { date +%s > "$state_dir/last-snapshot"; } 2>/dev/null || true
  while IFS= read -r line; do say 'Top RAM: pid %s' "$line"; done <<< "$lines"
}
say() { # say <printf-format> [args...]: journal line + timestamped log file entry
  local line
  flush_top
  # shellcheck disable=SC2059
  line="$(printf "$@")"
  printf '%s\n' "$line"
  (( ! dry_run )) || return 0
  mkdir -p "$(dirname -- "$log_file")" 2>/dev/null || return 0
  if [[ -f "$log_file" ]] && (( $(stat -c %s "$log_file" 2>/dev/null || echo 0) > 5242880 )); then
    mv -f "$log_file" "$log_file.1" 2>/dev/null || true
  fi
  printf '%s %s\n' "$(date '+%F %T')" "$line" >> "$log_file" 2>/dev/null || true
}

host_available_mib() { # fails on a missing or malformed reading: no reading, no action
  awk '/^MemAvailable:/ && $2 ~ /^[0-9]+$/ {print int($2/1024); found=1; exit} END {exit !found}' "$meminfo" 2>/dev/null
}
reclaimable_bytes() { # like MemAvailable: cold cache in full, hot cache and reclaimable slab half
  local out=''
  # No readable memory.stat: nothing counts as reclaimable (the old, conservative headroom).
  # Dirty and writeback pages must be written first: not reclaimable now. %.0f, not %d: mawk caps %d at 2 GiB.
  [[ -r "$1/memory.stat" ]] && out="$(awk '$1 == "inactive_file" {i = $2} $1 == "active_file" {a = $2}
    $1 == "slab_reclaimable" {s = $2} $1 == "file_dirty" {d = $2} $1 == "file_writeback" {w = $2}
    END {f = i - d - w; if (f < 0) f = 0; printf "%.0f\n", f + int(a / 2) + int(s / 2)}' "$1/memory.stat" 2>/dev/null)"
  if [[ "$out" =~ ^[0-9]+$ ]]; then echo "$out"; else echo 0; fi
}
available_mib() {
  # A separate app.slice limit can get much closer to OOM than MemAvailable
  # suggests. Start at the worker's shared app/session slice, not its own cap.
  local host="$1" parent="${2%/*}" limit bytes headroom reclaim
  parent="${parent%/*}"
  while [[ "$parent" == "${GX_GUARD_CGROUP_ROOT:-/sys/fs/cgroup}"/* ]]; do
    if [[ -r "$parent/memory.max" && -r "$parent/memory.current" ]] &&
      IFS= read -r limit < "$parent/memory.max" && IFS= read -r bytes < "$parent/memory.current" &&
      [[ "$limit" =~ ^[0-9]+$ && "$bytes" =~ ^[0-9]+$ ]]; then
      # memory.current counts page cache and reclaimable slab as used, while MemAvailable
      # counts them as free: without this a desktop slice full of cache looks out of RAM
      # and queued jobs are stopped with gigabytes available (same rule as run.py).
      reclaim="$(reclaimable_bytes "$parent")"
      if (( bytes > reclaim )); then bytes=$(( bytes - reclaim )); else bytes=0; fi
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
mark_stop() { # remember a stop: PSI averages lag it by up to a minute
  [[ -z "$state_dir" ]] || { date +%s > "$state_dir/last-stop"; } 2>/dev/null || true
}

short_of_ram() { # short_of_ram <limit-MiB>: a fresh MemAvailable reading below the limit
  # PSI averages (10-60 s windows) still show the stall a SIGTERM already ended,
  # so escalation to SIGKILL looks at memory alone.
  local now
  now="$(host_available_mib)" || return 1
  (( now < $1 ))
}

alarm() { # alarm <urgency> <min-interval-s> <title> <body>
  (( ! dry_run )) || return 0
  local now last=0
  now="$(date +%s)"
  if [[ -n "$state_dir" ]]; then
    # One stamp per kind of alarm (urgency and interval), so a stall notice never mutes a RAM warning.
    [[ -r "$state_dir/notify-$1-$2" ]] && read -r last < "$state_dir/notify-$1-$2" || true
    [[ "$last" =~ ^[0-9]+$ ]] || last=0
    (( now - last >= $2 )) || return 0
    { printf '%s\n' "$now" > "$state_dir/notify-$1-$2"; } 2>/dev/null || true # best effort
  fi
  command -v notify-send >/dev/null &&
    timeout 5 notify-send -u "$1" -a 'GitGuardex memory guard' -i dialog-warning "$3" "$4" 2>/dev/null || true
  if [[ "$1" == critical ]] && command -v canberra-gtk-play >/dev/null; then
    # In the foreground: systemd ends a oneshot's leftover children when it exits.
    timeout 5 canberra-gtk-play -i dialog-warning >/dev/null 2>&1 || true
  fi
}

# One snapshot of this user's processes:
# "pid ppid rss-KiB cgroup <lstart: 5 words> comm args".
snapshot="$(ps -u "$uid" -o pid=,ppid=,rss=,cgroup:400=,lstart=,args= 2>/dev/null || true)"
# Process names may contain spaces ("tmux: server"), so they come in a call of
# their own, "pid name", and spaces become "_".
names="$(ps -u "$uid" -o pid=,comm= 2>/dev/null || true)"

# Classify each process by its executable, script and subcommand at fixed
# positions (free-form arguments never decide) and print
# "<pid> <ppid> <rss-KiB> <tier> <queued> <start> <comm> <label>", where tier is
# 1 build/test, 2 headless Codex, 3 interactive Codex, 0 other, -1 protected,
# start is lstart with "_" for spaces, and label is the executable plus script
# only, so logs never carry arguments, prompts or credentials.
classified() {
  # The pattern goes through ENVIRON: awk -v would rewrite its backslash escapes.
  GX_GUARD_PROTECTED="$protected" GX_GUARD_SPARE_UNITS="${GX_GUARD_SPARE_UNITS:-}" awk -v self="$$" '
  BEGIN { protected = ENVIRON["GX_GUARD_PROTECTED"]; spare = ENVIRON["GX_GUARD_SPARE_UNITS"] }
  function base(x) { sub(/.*\//, "", x); return x }
  function codex_tier(w, n, i) {
    for (; i <= n && w[i] ~ /^-/; i++)
      if (w[i] ~ /^(-c|--config|-p|--profile|-C|--cd|-m|--model|-s|--sandbox|-a|--ask-for-approval|-i|--image|--enable|--disable|--add-dir|--cue-profile)$/) i++
    if (i > n) return 3
    if (w[i] ~ /^(exec|e)$/) return 2
    if (w[i] ~ /^(app-server|mcp-server|mcp|login|logout|proto|completion|sandbox|debug|apply|cloud|features)$/) return -1
    return 3 # resume, fork or an initial prompt: an interactive session
  }
  function watching(w, n, i, b,   k) {
    for (k = i; k <= n; k++) {
      if (w[k] ~ /^(--service(=.*)?|--serve|--watch(All)?(=.*)?|--ui)$/ && w[k] !~ /=(false|0)$/) return 1
      if (w[k] == "-w" && b ~ /^(tsc|webpack|rollup|esbuild|vitest|mocha)$/) return 1 # elsewhere -w is not watch
    }
    # vitest without "run" watches by default (outside CI).
    if (b == "vitest" && w[i] != "run" && w[i] != "bench") {
      for (k = i; k <= n; k++) if (w[k] == "--run") return 0
      return 1
    }
    return w[i] ~ /^(dev|serve|server|watch|preview|s)$/
  }
  function tier(c, a,   w, n, i, b, s, k) {
    if (c ~ protected && !(c ~ /^chrom/ && a ~ /(^| )--user-data-dir=\/tmp\/playwright/)) return -1
    if (c ~ /^chrom/) return (a ~ /(^| )--user-data-dir=\/tmp\/playwright/) ? 1 : -1
    n = split(a, w, " "); b = base(w[1]); i = 2; script = ""
    if (b == "deno") return w[i] ~ /^(test|bench|compile)$/
    if (b ~ /^(node|nodejs|tsx|python3?)$/) {
      for (; i <= n && w[i] ~ /^-/; i++) {
        if (w[i] ~ /^--test(=.*)?$/) return 1
        if (w[i] == "-m") return (w[i+1] == "pytest") ? 1 : 0
        # Inline code (-c, -pe, -uc, -cCODE, --eval=CODE): no script to name.
        if (w[i] ~ /^--(eval|print)(=.*)?$/ || w[i] ~ /^-[A-Za-z]*[cep]/) return 0
        if (w[i] ~ /^(-r|--require|--import|--loader|--experimental-loader|-W|-X)$/) i++
      }
      if (i > n) return 0
      script = w[i]; b = base(script); i++
      if (b ~ /\.(test|spec)\.[cm]?[jt]sx?$/ || b ~ /^build-site\.[cm]?[jt]s$/ || script ~ /(^|\/)scripts\/build[^\/]*\.[cm]?[jt]s$/) return 1
      sub(/\.[cm]?[jt]s$/, "", b)
    }
    if (b ~ /^codex(-(x86_64|aarch64)-.*)?$/) return codex_tier(w, n, i)
    if (b ~ /^cue(-upstream)?$/ && w[i] == "launch" && w[i+1] == "codex") return codex_tier(w, n, i + 2)
    if (b == "codex-companion") return 2
    if (b == "cargo") { if (w[i] ~ /^\+/) i++; return w[i] ~ /^(build|b|check|c|test|t|bench|clippy|rustc)$/ }
    if (b ~ /^(rustc|cc1|cc1plus|ld|ld\.lld|mold|tsc|jest|mocha|pytest|webpack|esbuild|rollup|ninja|make|gradle|vitest)$/) return !watching(w, n, i, b)
    if (b == "playwright") return w[i] == "test"
    if (b ~ /^(turbo|nx)$/) {
      if (w[i] ~ /^(run|run-many|affected)$/) i++
      for (; i <= n && w[i] ~ /^-/; i++) {
        if (w[i] ~ /^(-t|--target|--targets)$/) return w[i+1] ~ /(^|[:,])(test|build|typecheck|e2e)([:_,-]|$)/ && w[i+1] !~ /(watch|dev|serve)/
        if (w[i] ~ /^(--filter|-F)$/) i++
      }
      return w[i] ~ /(^|:)(test|build|typecheck|e2e)([:_-]|$)/ && w[i] !~ /(watch|dev|serve)/
    }
    if (b ~ /^(next|vite|astro|nuxt|svelte-kit)$/) return w[i] == "build"
    if (b == "go") return w[i] ~ /^(build|test)$/
    if (b == "docker") return w[i] == "build" || (w[i] == "buildx" && w[i+1] == "build")
    if (b ~ /^(npm|pnpm|yarn|bun|npx)$/) {
      for (; i <= n && w[i] ~ /^-/; i++) if (w[i] ~ /^(--filter|-F|-C|--dir|--prefix|--workspace)$/ || (w[i] == "-w" && b == "npm")) i++
      if (w[i] ~ /^(test|t|build|typecheck)$/) return 1
      # A watch or dev variant (build:watch, test-watch) is a long-running watcher, not a job.
      return w[i] ~ /^(run|run-script)$/ && w[i+1] ~ /^(test|build|typecheck|e2e)([:_-]|$)/ && w[i+1] !~ /(watch|dev|serve)/
    }
    return 0
  }
  FILENAME == ARGV[1] { p = $1; sub(/^ *[^ ]+ +/, ""); gsub(/ /, "_"); name[p] = $0; next }
  NF >= 10 && $1 != self {
    a = $0; for (j = 1; j <= 9; j++) sub(/^ *[^ ]+ +/, "", a)
    # A process without a name (it exited between the two reads) is left alone.
    script = ""; comm = ($1 in name) ? name[$1] : ""; t = (comm == "") ? -1 : tier(comm, a)
    # GX_GUARD_SPARE_UNITS: systemd units (a regex for the whole name) that are never frozen or stopped.
    if (spare != "" && $4 ~ ("/(" spare ")[.](scope|service)$")) t = -1
    split(a, v, " ")
    label = base(v[1]) (script != "" ? " " script : "")
    queued = ($4 ~ /-gxheavy\.slice\/run-[^\/]+\.scope/) # stage 1 owns queued jobs
    printf "%s %s %s %d %d %s_%s_%s_%s_%s %s %s\n", $1, $2, $3, t, queued, $5, $6, $7, $8, $9, (comm == "" ? "?" : comm), substr(label, 1, 160)
  }' <(printf '%s\n' "$names") - <<< "$snapshot"
}

# Print "<root-pid> <tier> <tree-MiB> <label>" for the unqueued job tree to stop:
# lowest tier first (build/test, then headless Codex, then interactive Codex), then largest.
# pick_job [skip-roots] [prefer-roots] [max-tier]: skipped roots (already frozen) are never
# chosen; preferred roots (frozen trees that still hold RAM) beat everything; a max tier
# leaves higher tiers alone (memory stalls with RAM free never stop an interactive session).
pick_job() {
  classified | awk -v skip="${1:-}" -v prefer="${2:-}" -v maxtier="${3:-0}" '
  { pid=$1; pp[pid]=$2; rss[pid]=$3; t[pid]=$4; q[pid]=$5; c[pid]=$7; kids[$2]=kids[$2] " " pid
    a=$0; for (j=1;j<=7;j++) sub(/^ *[^ ]+ +/, "", a); label[pid]=a }
  # A tree ends at protected processes and queued scopes: they are other workloads.
  # Shells are the exception: npm scripts, make recipes and tool calls run under sh -c.
  function inside(x) { return !q[x] && (t[x] >= 0 || c[x] ~ /^(bash|sh|dash|zsh|fish)$/) }
  function treerss(p,   n, i, s, k) { s=rss[p]; n=split(kids[p], k, " "); for (i=1;i<=n;i++) if (inside(k[i])) s+=treerss(k[i]); return s }
  END {
    n=split(skip, sa, " "); for (i=1;i<=n;i++) skipset[sa[i]]=1
    n=split(prefer, pa, " "); for (i=1;i<=n;i++) preferset[pa[i]]=1
    for (p in t) {
      if (t[p] < 1 || q[p] || (maxtier > 0 && t[p] > maxtier)) continue
      r=p; while ((pp[r] in t) && t[pp[r]]==t[p] && !q[pp[r]]) r=pp[r]  # job root: climb within one tier
      if (r in seen) continue; seen[r]=1
      if (r in skipset) continue
      s=treerss(r); score=t[p]*1e12 - s
      if (r in preferset) score -= 1e15
      if (best=="" || score<bestscore) { best=r; bestscore=score; bt=t[p]; bs=s }
    }
    if (best!="") printf "%s %d %d %s\n", best, bt, bs/1024, label[best]
  }'
}

# lstart of a live process, "_" for spaces (the form classified() records).
start_time() { ps -o lstart= -p "$1" 2>/dev/null | awk 'NF == 5 {print $1"_"$2"_"$3"_"$4"_"$5}'; }

# Print "<pid> <start>" for a tree, with identities from the snapshot. The walk
# does not enter protected processes (shells excepted) or queued scopes.
tree_members() {
  classified | awk -v root="$1" '
    { k[$2]=k[$2] " " $1; t[$1]=$4; q[$1]=$5; st[$1]=$6; cm[$1]=$7 }
    END { if (!(root in t)) exit
      q2[1]=root; n=1; i=1
      while (i<=n) { p=q2[i++]; print p, st[p]; m=split(k[p], c, " ")
        for (j=1;j<=m;j++) if (!q[c[j]] && (t[c[j]] >= 0 || cm[c[j]] ~ /^(bash|sh|dash|zsh|fish)$/)) q2[++n]=c[j] } }'
}

# signal_members <signal> <members>: signal only processes whose start time
# still matches the snapshot, so a reused PID is never hit; print how many.
signal_members() {
  local sig="$1" pid start sent=0
  while read -r pid start; do
    [[ -n "$pid" && -n "$start" && "$(start_time "$pid")" == "$start" ]] || continue
    kill "-$sig" "$pid" 2>/dev/null && sent=$(( sent + 1 ))
  done <<< "$2"
  echo "$sent"
}

# heavy_scopes <all|short>: print "<frozen 0|1> <bytes> <available-MiB> <cgroup>"
# for labelled GitGuardex heavy scopes; "short" keeps only those short of RAM.
heavy_scopes() {
  local cgroup bytes limit available unit description frozen
  for cgroup in "$manager"/{app,session}.slice/{app,session}-gxheavy.slice/run-*.scope; do
    IFS= read -r bytes < "$cgroup/memory.current" || continue
    IFS= read -r limit < "$cgroup/memory.max" || continue
    [[ "$bytes" =~ ^[0-9]+$ && "$limit" =~ ^[0-9]+$ ]] || continue
    available="$(available_mib "$host" "$cgroup")"
    if [[ "$1" == short ]]; then
      (( available < threshold || (pressure && bytes >= 512*1024*1024) )) || continue
    fi
    unit="${cgroup##*/}"
    description="$(systemctl --user show --property=Description --value "$unit" 2>/dev/null)" || continue
    [[ "$description" == 'GitGuardex heavy job' ]] || continue
    frozen=0; is_frozen scope "$unit" && frozen=1
    printf '%s %s %s %s\n' "$frozen" "$bytes" "$available" "$cgroup"
  done
}

# Frozen-job state: one "kind target start frozen-at-epoch" line per job, kind
# "tree" (target = root pid, start = its lstart) or "scope" (target = unit, start "-").
frozen_entries() { # oldest-frozen first; malformed lines are ignored
  [[ -n "$frozen_file" && -r "$frozen_file" ]] || return 0
  awk 'NF == 4 && ($1 == "tree" || $1 == "scope") && $4 ~ /^[0-9]+$/' "$frozen_file" 2>/dev/null | sort -k4,4n || true
}
is_frozen() { # is_frozen <kind> <target>
  [[ -n "$frozen_file" && -r "$frozen_file" ]] && awk -v k="$1" -v t="$2" '$1 == k && $2 == t {f = 1} END {exit !f}' "$frozen_file" 2>/dev/null
}
add_entry() { # add_entry <kind> <target> <start>: fails when the entry could not be recorded
  [[ -n "$frozen_file" ]] || return 1
  { printf '%s %s %s %s\n' "$1" "$2" "$3" "$(date +%s)" >> "$frozen_file"; } 2>/dev/null
}
members_file() { [[ -n "$state_dir" ]] && echo "$state_dir/tree-$1.members"; } # pid start, one per line
drop_entry() { # drop_entry <kind> <target>
  [[ "$1" != tree ]] || { local mf; mf="$(members_file "$2")" && rm -f -- "$mf" 2>/dev/null; }
  [[ -n "$frozen_file" && -e "$frozen_file" ]] || return 0
  { awk -v k="$1" -v t="$2" '!($1 == k && $2 == t)' "$frozen_file" > "$frozen_file.tmp" && mv -f "$frozen_file.tmp" "$frozen_file"; } 2>/dev/null || true
}
# Exempt jobs: frozen past the time limit with RAM above critical, then resumed.
exempt_entries() { # malformed lines are ignored
  [[ -n "$exempt_file" && -r "$exempt_file" ]] || return 0
  awk 'NF == 3 && ($1 == "tree" || $1 == "scope")' "$exempt_file" 2>/dev/null || true
}
add_exempt() { # add_exempt <kind> <target> <start>
  [[ -n "$exempt_file" ]] || return 0
  { printf '%s %s %s\n' "$1" "$2" "$3" >> "$exempt_file"; } 2>/dev/null || true
}
scope_exists() { # scope_exists <unit>: its cgroup is there, or systemd still knows it as running
  local cgroup state
  for cgroup in "$manager"/{app,session}.slice/{app,session}-gxheavy.slice/"$1"; do
    [[ -d "$cgroup" ]] && return 0
  done
  state="$(systemctl --user show --property=ActiveState --value "$1" 2>/dev/null)" || return 1
  [[ "$state" =~ ^(active|activating|deactivating|reloading)$ ]]
}
prune_exempt() { # drop exempt entries whose process or scope is gone
  local kind target start keep=''
  [[ -n "$exempt_file" && -s "$exempt_file" ]] || return 0
  while read -r kind target start; do
    [[ -n "$kind" ]] || continue
    case "$kind" in
      tree) [[ "$(start_time "$target")" == "$start" ]] || continue ;;
      scope) scope_exists "$target" || continue ;;
    esac
    keep+="$kind $target $start"$'\n'
  done < <(exempt_entries)
  { printf '%s' "$keep" > "$exempt_file.tmp" && mv -f "$exempt_file.tmp" "$exempt_file"; } 2>/dev/null || true
}
# State file readable and well formed; anything else sends --thaw on the last-resort sweep.
state_usable() {
  [[ -n "$frozen_file" ]] || return 1
  [[ -e "$frozen_file" ]] || return 0
  [[ -r "$frozen_file" ]] || return 1
  ! awk 'NF && !(NF == 4 && ($1 == "tree" || $1 == "scope") && $4 ~ /^[0-9]+$/) {bad = 1} END {exit !bad}' "$frozen_file" 2>/dev/null
}
# thaw_entry <kind> <target> <start>: true when something was resumed. A tree is
# resumed only while its root still has the recorded start time (PIDs get reused).
thaw_entry() {
  local members
  case "$1" in
    scope) systemctl --user thaw "$2" 2>/dev/null ;;
    tree)
      local saved='' mf
      # Members recorded at freeze time: they are resumed even when the root died meanwhile
      # (SIGKILL/OOM reach a stopped process), or they would stay stopped holding RAM.
      mf="$(members_file "$2")" && [[ -r "$mf" && ! -L "$mf" ]] && saved="$(cat -- "$mf" 2>/dev/null)"
      if [[ "$(start_time "$2")" != "$3" ]]; then
        [[ -z "$saved" ]] || signal_members CONT "$saved" >/dev/null
        return 1
      fi
      members="$(tree_members "$2")"
      [[ -z "$saved" ]] || signal_members CONT "$saved" >/dev/null
      (( $(signal_members CONT "$members") > 0 )) ;;
    *) return 1 ;;
  esac
}
# stop_entry <kind> <target>: SIGTERM a job that was just thawed.
stop_entry() {
  local members
  if [[ "$1" == scope ]]; then
    systemctl --user kill --kill-whom=all --signal=SIGTERM "$2" 2>/dev/null || true
    sleep 2
    if short_of_ram "$critical"; then systemctl --user kill --kill-whom=all --signal=SIGKILL "$2" 2>/dev/null || true; fi
  else
    members="$(tree_members "$2")"
    signal_members TERM "$members" >/dev/null
    sleep 3
    if short_of_ram "$critical"; then signal_members KILL "$members" >/dev/null; fi
  fi
}
# Last resort when the state file is lost: resume every stopped job tree of
# this user and thaw every labelled heavy scope. Harmless when nothing is stopped.
thaw_stopped_jobs() {
  local pid start state cgroup unit
  while read -r pid start; do
    [[ -n "$pid" && "$(start_time "$pid")" == "$start" ]] || continue
    state="$(sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null | cut -c1 || true)"
    # freeze_tree stopped every member, helpers included: resume the whole tree.
    [[ "$state" != T ]] || signal_members CONT "$(tree_members "$pid")" >/dev/null || true
  done < <(classified | awk '$4 >= 1 && !$5 {print $1, $6}')
  for cgroup in "$manager"/{app,session}.slice/{app,session}-gxheavy.slice/run-*.scope; do
    unit="${cgroup##*/}"
    systemctl --user thaw "$unit" 2>/dev/null || true
  done
}
thaw_everything() { # resume everything the state file lists; sweep for strays only without a usable file
  local kind target start at usable=1 keep=''
  state_usable || usable=0
  while read -r kind target start at; do
    [[ -n "$kind" ]] || continue
    thaw_entry "$kind" "$target" "$start" && continue
    # A scope that still exists but would not thaw stays listed, so the next tick retries it.
    [[ "$kind" == scope ]] && scope_exists "$target" && keep+="$kind $target $start $at"$'\n'
  done < <(frozen_entries)
  (( usable )) || thaw_stopped_jobs
  [[ -n "$frozen_file" ]] || return 0
  if [[ -n "$keep" ]]; then
    { printf '%s' "$keep" > "$frozen_file.tmp" && mv -f "$frozen_file.tmp" "$frozen_file"; } 2>/dev/null || true
  else
    rm -f -- "$frozen_file" "$frozen_file.tmp" 2>/dev/null || true
  fi
}

if [[ "${1:-}" == --thaw ]]; then
  thaw_everything
  say 'Memory guard: thawed every frozen job.'
  exit 0
fi

if ! host="$(host_available_mib)"; then
  echo 'Memory guard: no valid MemAvailable reading; no action this tick.'
  exit 0
fi
pressure=0
stalled && pressure=1
# The 10-60 s PSI averages still show a stall a recent stop already ended:
# for a minute after one, act on MemAvailable alone.
if (( pressure )) && [[ -n "$state_dir" ]] && read -r last_stop 2>/dev/null < "$state_dir/last-stop" &&
  [[ "$last_stop" =~ ^[0-9]+$ ]] && (( $(date +%s) - last_stop < 60 )); then
  pressure=0
fi

# "Nothing to stop" lasts as long as RAM stays short: log it when it starts, then every 10 minutes.
# The stamp is removed here and rewritten by report_idle, so any other outcome of a tick ends the state.
idle_file=''; idle_at=''; idle_was=''; idle_skipped=''
if (( ! dry_run )) && [[ -n "$state_dir" ]]; then
  idle_file="$state_dir/idle" # "logged-at-epoch state skipped-repeats"
  read -r idle_at idle_was idle_skipped 2>/dev/null < "$idle_file" || true
  rm -f -- "$idle_file" 2>/dev/null || true
fi
report_idle() { # report_idle <state> <printf-format> <MiB>
  local now note=''
  if [[ -n "$idle_file" ]]; then
    now="$(date +%s)"
    if [[ "$idle_was" == "$1" && "$idle_at" =~ ^[0-9]+$ && "$idle_skipped" =~ ^[0-9]+$ ]]; then
      if (( now - idle_at < 600 )); then
        { printf '%s %s %s\n' "$idle_at" "$1" "$(( idle_skipped + 1 ))" > "$idle_file"; } 2>/dev/null || true
        # A dropped snapshot counts as taken, or every tick would collect it again.
        [[ -z "$top" ]] || { printf '%s\n' "$now" > "$state_dir/last-snapshot"; } 2>/dev/null || true
        top=''
        return 0
      fi
      (( idle_skipped == 0 )) || note=" ($idle_skipped repeats not logged)"
    fi
    { printf '%s %s 0\n' "$now" "$1" > "$idle_file"; } 2>/dev/null || true
  fi
  [[ -n "$top" ]] || top="$(top_ram)" # the once-a-minute snapshot may not be due on this tick
  say "$2$note" "$3"
}

# Frozen jobs: never leave work stopped. Freezing off or an unreadable state file
# resumes everything; otherwise stop what outstayed GX_GUARD_FREEZE_MAX_S, and
# once RAM is back above the thaw level resume the oldest frozen job (one per tick).
(( ! freeze_on || levels_ok )) ||
  say 'Memory guard: freeze levels inconsistent (critical %s, freeze %s, thaw %s MiB; need critical < freeze <= thaw); freezing disabled.' "$critical" "$freeze_below" "$thaw_above"
if (( ! dry_run )) && [[ -n "$frozen_file" ]]; then
  prune_exempt
  if [[ -e "$frozen_file" && ! -r "$frozen_file" ]]; then
    say 'Memory guard: freeze state unreadable; thawing every stopped job.'
    thaw_everything
  elif (( ! freeze_on )); then
    if [[ -s "$frozen_file" ]]; then
      say 'Memory guard: freezing is off (GX_GUARD_FREEZE=0); thawing every frozen job.'
      thaw_everything
    fi
  else
    now_epoch="$(date +%s)"
    while read -r kind target start at; do
      [[ -n "$kind" ]] || continue
      # RAM back: resume, even past the time limit (suspend/resume or a paused timer).
      # A queued scope also needs the stage-1 reserve back, or stage 1 would stop it next tick.
      # 512 MiB of hysteresis above the reserve: freezing frees nothing, so thawing right at the
      # reserve would let stage 1 refreeze it next tick (and reset its frozen-at time) forever.
      need="$thaw_above"; [[ "$kind" != scope ]] || (( need >= threshold + 512 )) || need=$(( threshold + 512 ))
      if (( host >= need )); then
        if thaw_entry "$kind" "$target" "$start"; then
          drop_entry "$kind" "$target"
          say 'Memory guard: thawed %s %s (%s MiB free, thaw level %s MiB).' "$kind" "$target" "$host" "$thaw_above"
          exit 0
        fi
        # A scope that still exists but would not thaw stays listed; trees are gone on a start-time mismatch.
        [[ "$kind" == scope ]] && scope_exists "$target" || drop_entry "$kind" "$target"
      elif (( now_epoch - at > freeze_max )); then
        if thaw_entry "$kind" "$target" "$start"; then
          drop_entry "$kind" "$target"
          if [[ "$kind" == tree ]] && (( host >= critical )); then
            # Never worse than before freezing: an unqueued tree kept running above critical, so let it
            # run and do not freeze it again. A queued scope was stopped by stage 1 before freezing
            # existed, so a timed-out scope falls through to the stop below.
            add_exempt "$kind" "$target" "$start"
            say 'Memory guard: %s %s frozen for %s s (limit %s s); resumed, will not freeze it again.' "$kind" "$target" "$(( now_epoch - at ))" "$freeze_max"
            exit 0
          fi
          if [[ "$kind" == scope ]] && (( host >= threshold )); then
            # Above the reserve stage 1 would not stop it either: let it run.
            say 'Memory guard: scope %s frozen for %s s (limit %s s); RAM is above the reserve, resumed.' "$target" "$(( now_epoch - at ))" "$freeze_max"
            exit 0
          fi
          say 'Memory guard: %s %s frozen for %s s (limit %s s); thawed, now stopping it.' "$kind" "$target" "$(( now_epoch - at ))" "$freeze_max"
          mark_stop
          stop_entry "$kind" "$target"
          alarm critical 0 'Frozen job timed out' "Stopped frozen ${kind} ${target} after ${freeze_max} s."
          exit 0
        fi
        [[ "$kind" == scope ]] && scope_exists "$target" || drop_entry "$kind" "$target" # gone, or the PID was reused
      fi
    done < <(frozen_entries)
  fi
fi

# Leave evidence: under pressure, name the largest processes (name and script only).
# Above the critical level once a minute, so a long low-RAM stretch does not flood the log.
snapshot_due=1
if (( host >= critical && ! dry_run )) && [[ -n "$state_dir" ]]; then
  last_snapshot=0
  read -r last_snapshot 2>/dev/null < "$state_dir/last-snapshot" || true
  [[ "$last_snapshot" =~ ^[0-9]+$ ]] || last_snapshot=0
  (( $(date +%s) - last_snapshot >= 60 )) || snapshot_due=0
fi
top_ram() { # "pid MiB comm label" of the three largest processes, biggest first
  classified | sort -k3,3nr | awk '{a=$0; for (j=1;j<=7;j++) sub(/^ *[^ ]+ +/, "", a); printf "%s %d %s %s\n", $1, $3/1024, $7, a; if (++k >= 3) exit}' || true
}
if (( snapshot_due && (host < notify_below || pressure) )); then
  top="$(top_ram)"
fi

# Stage 0: a build/test or Codex process past GX_GUARD_RUNAWAY_MIB (default a
# quarter of RAM) that grew by GX_GUARD_RUNAWAY_GROWTH_MIB within one tick is
# stopped once RAM falls below the reserve, before earlyoom picks a browser tab.
if (( runaway_mib > 0 )); then
  now_epoch="$(date +%s)"
  previous=''
  [[ -z "$state_dir" ]] || previous="$(cat "$state_dir/runaway-samples" 2>/dev/null || true)"
  jobs="$(classified | awk -v floor="$(( runaway_mib * 1024 / 2 ))" '$4 >= 1 && !$5 && $3 >= floor')"
  # Keep this tick's samples: "pid start MiB epoch". A dry run leaves the live samples alone.
  if [[ -n "$state_dir" ]] && (( ! dry_run )); then
    { awk -v e="$now_epoch" '{print $1, $6, int($3/1024), e}' <<< "$jobs" > "$state_dir/runaway-samples"; } 2>/dev/null || true
  fi
  read -r big_pid big_mib big_grew big_comm big_label < <(
    awk -v e="$now_epoch" -v limit="$runaway_mib" -v growth="$growth_mib" '
      NR == FNR { if (NF == 4 && e - $4 <= 15) prev[$1 " " $2] = $3; next }
      { mib = int($3/1024); key = $1 " " $6
        if (mib >= limit && (key in prev) && mib - prev[key] >= growth && mib > best) {
          a=$0; for (j=1;j<=7;j++) sub(/^ *[^ ]+ +/, "", a)
          best = mib; line = $1 " " mib " " (mib - prev[key]) " " $7 " " a } }
      END { if (line != "") print line }' <(printf '%s\n' "$previous") <(printf '%s\n' "$jobs")) || true
  if [[ -n "${big_pid:-}" ]] && (( host < threshold )); then
    say 'RUNAWAY: pid %s %s uses %s MiB (+%s MiB in one tick; limit %s MiB, %s MiB free): %s' \
      "$big_pid" "$big_comm" "$big_mib" "$big_grew" "$runaway_mib" "$host" "$big_label"
    (( ! dry_run )) || exit 0
    members="$(tree_members "$big_pid")"
    if (( $(signal_members TERM "$members") == 0 )); then
      say 'Memory guard: could not signal runaway pid %s (it exited or was replaced).' "$big_pid"
      exit 0
    fi
    mark_stop
    alarm critical 0 "Runaway process stopped: ${big_mib} MiB" "${big_comm} pid ${big_pid} grew past ${runaway_mib} MiB."
    sleep 3
    if short_of_ram "$critical"; then signal_members KILL "$members" >/dev/null; fi
    exit 0
  fi
fi

# Freeze stage: between the freeze and critical levels, pause the largest
# build/test job (queued scope or unqueued tree) instead of killing anything.
freeze_scope() { # freeze_scope <cgroup> <bytes>
  local unit="${1##*/}"
  say 'Memory guard: froze %s (%s MiB, %s MiB free).' "$unit" "$(( $2 / 1048576 ))" "$host"
  (( ! dry_run )) || exit 0
  systemctl --user freeze "$unit" 2>/dev/null || { say 'Memory guard: freeze failed for %s.' "$unit"; return 1; }
  # Unrecorded = never thawed: undo the freeze instead of stranding the job.
  add_entry scope "$unit" - || { systemctl --user thaw "$unit" 2>/dev/null || true; say 'Memory guard: could not record frozen %s; thawed it again.' "$unit"; return 1; }
}
# A terminal's foreground job (its process group owns the tty) must not be SIGSTOPped: the shell
# would take the terminal back and, after SIGCONT, the job would be stranded in the background.
tty_foreground() { # tty_foreground <pid>
  local fields
  fields="$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null)" || return 1
  awk '{exit !($6 > 0 && $6 == $3)}' <<< "$fields" # after "comm) ": $3 pgrp, $6 tpgid
}
freeze_tree() { # freeze_tree <root-pid> <MiB> <label>
  local members start
  say 'Memory guard: froze build/test tree pid %s (%s MiB, %s MiB free): %s' "$1" "$2" "$host" "$3"
  (( ! dry_run )) || exit 0
  members="$(tree_members "$1")"
  read -r _ start <<< "$members" || true
  if [[ -z "${start:-}" ]] || (( $(signal_members STOP "$members") == 0 )); then
    say 'Memory guard: could not freeze tree pid %s (it exited or was replaced).' "$1"; return 1
  fi
  if ! add_entry tree "$1" "$start"; then
    signal_members CONT "$members" >/dev/null
    say 'Memory guard: could not record frozen tree pid %s; resumed it.' "$1"; return 1
  fi
  local mf; mf="$(members_file "$1")" && { printf '%s\n' "$members" > "$mf"; } 2>/dev/null || true
}
# No usable state file = no way to thaw later: skip the freeze stage entirely.
if (( freeze_on && levels_ok && host < freeze_below && host >= critical )) && [[ -n "$frozen_file" ]]; then
  tpid=''; tmib=0; spick=''; sbytes=0; skip_roots=''; exempt_scopes=' '
  while read -r kind target start; do # exempt jobs (and frozen trees) are never picked
    if [[ "$kind" == scope ]]; then exempt_scopes+="$target "
    elif [[ "$(start_time "$target")" == "$start" ]]; then skip_roots+="$target "; fi
  done < <(exempt_entries)
  skip_roots+="$(frozen_entries | awk '$1 == "tree" {printf "%s ", $2}')"
  for _ in 1 2 3; do # skip terminal foreground jobs (see tty_foreground)
    tpid=''; read -r tpid ttier tmib targs < <(pick_job "$skip_roots") || true
    [[ -n "$tpid" ]] && tty_foreground "$tpid" || break
    skip_roots+="$tpid "; tpid='' # three foreground picks in a row: freeze nothing this tick
  done
  [[ "${ttier:-}" == 1 ]] || tpid=''
  while read -r fz sbytes_c _ cg; do
    [[ -n "$cg" && "$exempt_scopes" != *" ${cg##*/} "* && "$fz" == 0 ]] || continue
    spick="$cg"; sbytes="$sbytes_c"; break
  done < <(heavy_scopes all | sort -k2,2nr)
  smib=$(( ${sbytes:-0} / 1048576 ))
  order='scope tree'; (( smib >= ${tmib:-0} )) || order='tree scope'
  for kind in $order; do
    if [[ "$kind" == scope && -n "${spick:-}" ]]; then
      if freeze_scope "$spick" "$sbytes"; then
        alarm normal 60 "Low RAM: ${host} MiB free" "Froze GitGuardex heavy job ${spick##*/}; it resumes when memory recovers."
        exit 0
      fi
    elif [[ "$kind" == tree && -n "${tpid:-}" ]]; then
      if freeze_tree "$tpid" "$tmib" "$targs"; then
        alarm normal 60 "Low RAM: ${host} MiB free" "Froze build/test pid ${tpid}; it resumes when memory recovers."
        exit 0
      fi
    fi
  done
fi

# Stage 1: transient, memory-limited GitGuardex workers only. Try eligible
# scopes from the largest down (frozen ones first: they hold RAM without
# progressing); the first that accepts SIGTERM ends the tick.
candidates="$(heavy_scopes short | sort -k1,1nr -k2,2nr)"

while read -r was_frozen bytes target_available target_cgroup; do
  [[ -n "${target_cgroup:-}" ]] || continue
  target="${target_cgroup##*/}"
  # A frozen scope waits for its timeout or a thaw until RAM is critical.
  (( ! (was_frozen && freeze_on && target_available >= critical) )) || continue
  # Above critical a queued scope is paused, not stopped (one per tick), when it can be recorded.
  # Only a host-RAM shortfall: a cgroup-only or PSI-only candidate would be thawed by the next
  # tick (host >= threshold) and refrozen after it, forever, never reaching the time limit.
  if (( ! was_frozen && freeze_on && levels_ok && target_available >= critical && host < threshold )) && [[ -n "$frozen_file" ]]; then
    (( ! dry_run )) || { say 'Memory guard: would freeze %s (%s MiB effective headroom).' "$target" "$target_available"; exit 0; }
    if freeze_scope "$target_cgroup" "$bytes"; then
      alarm normal 60 "Low RAM: ${target_available} MiB free" "Froze GitGuardex heavy job ${target}; it resumes when memory recovers."
      exit 0
    fi
  fi
  reason="below ${threshold} MiB RAM reserve"
  title="Low RAM: ${target_available} MiB free"
  if (( target_available >= threshold )); then
    reason='sustained memory stalls (PSI full avg10 ≥35%, avg60 ≥20%)'
    title='Memory stalls'
  fi
  say 'Memory warning: %s MiB effective headroom (%s); %s uses %s MiB.' "$target_available" "$reason" "$target" "$((bytes/1024/1024))"
  (( ! dry_run )) || exit 0
  if (( was_frozen )); then # a frozen scope cannot handle SIGTERM
    systemctl --user thaw "$target" 2>/dev/null || true
    drop_entry scope "$target"
  fi
  if ! systemctl --user kill --kill-whom=all --signal=SIGTERM "$target" 2>/dev/null; then
    say 'Memory guard: SIGTERM failed for %s; trying the next scope.' "$target"
    continue
  fi
  say 'Memory guard: %s accepted SIGTERM.' "$target"
  mark_stop
  alarm critical 0 "$title" "Stopping GitGuardex heavy job ${target} ($((bytes/1024/1024)) MiB)."
  sleep 2
  # Escalate only the scope that accepted SIGTERM, and only while RAM is still short.
  if systemctl --user is-active --quiet "$target" && now="$(host_available_mib)" &&
    (( $(available_mib "$now" "$target_cgroup") < threshold )); then
    systemctl --user kill --kill-whom=all --signal=SIGKILL "$target" || true
  fi
  exit 0
done <<< "$candidates"

# Stage 2: heavy work started outside the queue (agent shells, tmux, Codex).
if (( host < critical || pressure )); then
  prefer=''
  while read -r kind target start _; do # frozen trees still hold RAM: stop them first
    [[ "$kind" != tree && -n "$kind" ]] || [[ "$(start_time "$target")" != "$start" ]] || prefer+="$target "
  done < <(frozen_entries)
  # Below critical frozen trees go first (they still hold RAM). Under pressure alone they are
  # skipped: a stopped tree causes no stalls, and its timeout/thaw decides its fate.
  if (( host < critical )); then read -r rpid rtier rmib rargs < <(pick_job '' "$prefer") || true
  # Stalls alone (RAM above critical): only builds, tests and headless Codex workers. An
  # interactive Codex session is someone's terminal; it goes only on a real RAM shortfall.
  else read -r rpid rtier rmib rargs < <(pick_job "$prefer" '' 2) || true; fi
  if [[ -n "${rpid:-}" ]]; then
    label=('' 'build/test' 'Codex worker' 'interactive Codex')
    if (( host < critical )); then cause="CRITICAL: ${host} MiB host headroom"; title="Low RAM: ${host} MiB free"
    else cause="Memory stalls (${host} MiB free)"; title='Memory stalls'; fi
    say '%s; stopping %s tree pid %s (%s MiB): %s' "$cause" "${label[$rtier]}" "$rpid" "$rmib" "$rargs"
    (( ! dry_run )) || exit 0
    members="$(tree_members "$rpid")"
    was_frozen=0; ! is_frozen tree "$rpid" || was_frozen=1
    if (( $(signal_members TERM "$members") == 0 )); then
      (( ! was_frozen )) || drop_entry tree "$rpid"
      say 'Memory guard: could not signal %s tree pid %s (it exited or was replaced).' "${label[$rtier]}" "$rpid"
      exit 0
    fi
    if (( was_frozen )); then # a stopped process cannot handle SIGTERM
      signal_members CONT "$members" >/dev/null
      drop_entry tree "$rpid"
    fi
    mark_stop
    alarm critical 0 "$title" "Stopped ${label[$rtier]} pid ${rpid} (${rmib} MiB)."
    sleep 3
    # Escalate only while RAM is still short; a job that exits on SIGTERM frees it.
    if short_of_ram "$critical"; then signal_members KILL "$members" >/dev/null; fi
    exit 0
  fi
  if (( host < critical )); then
    report_idle critical 'CRITICAL: %s MiB host headroom; no build/test/Codex tree to stop.' "$host"
    alarm critical 30 "Low RAM: ${host} MiB free" 'No build, test or Codex job to stop. Close something now.'
  else # memory stalls with RAM free: report them, but this is not a low-RAM alarm
    report_idle stalls 'Memory stalls (%s MiB free); no build/test/Codex tree to stop.' "$host"
    alarm normal 300 'Memory stalls' "The system is waiting on memory (${host} MiB free); no build, test or Codex job to stop."
  fi
elif (( host < threshold )); then
  flush_top
  printf 'Memory warning: %s MiB host headroom; no eligible GitGuardex build/test to stop.\n' "$host"
  (( host >= notify_below )) ||
    alarm normal 120 "RAM running low: ${host} MiB free" "Below ${critical} MiB, builds, tests and Codex jobs are stopped automatically."
fi
flush_top # a tick that said nothing else still leaves its snapshot
