#!/usr/bin/env bash
# Quiet wrapper around scripts/agent-autofinish-watch.sh that surfaces stalled
# agent/* worktrees. Prints nothing when everything's clean; prints a one-line
# summary per stalled worktree + a finish hint when there's work to recover.
#
# Merged lanes are removed without asking (worktrunk-style): a lane whose PR
# already merged is reaped through `gx worktree prune`, which still keeps dirty
# worktrees and worktrees with a live process. Only lanes that still need a
# human (uncommitted work, unpushed commits) are reported.
# Opt out with GUARDEX_AUTO_REAP_MERGED=0 (report-only, the old behavior).
#
# Designed to be wired as a SessionStart hook so Claude Code (and the user)
# learn about half-finished codex/claude agent runs at the top of each session.
#
# Exit codes:
#   0 — always (informational; watcher missing is a soft fail)

set -euo pipefail

repo_root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
watcher="${repo_root}/scripts/agent-autofinish-watch.sh"

if [[ ! -x "$watcher" ]]; then
  exit 0
fi

reaped=0
if [[ "${GUARDEX_AUTO_REAP_MERGED:-1}" != "0" ]]; then
  reap_output="$(bash "$watcher" --once --auto-merge 2>&1 || true)"
  reaped="$(printf '%s\n' "$reap_output" | sed -n 's/.*\] scanned=.* reaped=\([0-9]*\).*/\1/p' | tail -n1)"
  [[ "$reaped" =~ ^[0-9]+$ ]] || reaped=0
fi

raw_output="$(bash "$watcher" --once --dry-run 2>&1 || true)"

# Filter to per-worktree status lines only ("[agent-autofinish-watch] agent/<branch>: ...").
stalled_lines="$(printf '%s\n' "$raw_output" | grep -E '^\[agent-autofinish-watch\] agent/' || true)"

if [[ "$reaped" -gt 0 ]]; then
  printf '✓ Auto-removed %s merged agent worktree(s) (PR merged, clean).\n' "$reaped"
fi

if [[ -z "$stalled_lines" ]]; then
  exit 0
fi

stalled_count="$(printf '%s\n' "$stalled_lines" | wc -l | tr -d ' ')"

printf '⚠ Stalled agent worktrees detected (%s):\n' "$stalled_count"
printf '%s\n' "$stalled_lines" | sed 's/^\[agent-autofinish-watch\] /  • /'
printf '\nResolve options:\n'
printf '  • Inspect:     bash scripts/agent-autofinish-watch.sh --once --dry-run\n'
printf '  • Auto-finish: bash scripts/agent-autofinish-watch.sh --once --auto-merge\n'
printf '  • Run daemon:  bash scripts/agent-autofinish-watch.sh --daemon --auto-merge\n'
if printf '%s\n' "$stalled_lines" | grep -q -- '-> prunable'; then
  printf '  • Merged lanes still listed were kept on purpose (dirty or in use):\n'
  printf '    commit or discard their changes, then run: gx cleanup --branch <agent/*>\n'
fi

exit 0
