#!/usr/bin/env bash
# Claude/Codex hooks: when a session changes an agent/* worktree,
# hand the lane to the canonical GitGuardex finish flow so commits, PR merge wait,
# and sandbox cleanup stay coupled.
#
# Modes:
#   GUARDEX_CLAUDE_STOP_FINISH=commit  auto-commit dirty work via gx finish (default)
#   GUARDEX_CLAUDE_STOP_FINISH=clean   finish only clean committed lanes
#   GUARDEX_CLAUDE_STOP_FINISH=off     disable the hook
#
# The hook is fail-open: finish failures keep the sandbox and print a recovery
# command, but never block Claude's Stop event.

set -euo pipefail

NODE_BIN="${GUARDEX_NODE_BIN:-node}"
CLI_ENTRY="${GUARDEX_CLI_ENTRY:-}"
_STOP_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=lib/guardex-base-branch.sh
source "${_STOP_SCRIPT_DIR}/lib/guardex-base-branch.sh"

run_guardex_cli() {
  if [[ -n "$CLI_ENTRY" ]]; then
    "$NODE_BIN" "$CLI_ENTRY" "$@"
    return $?
  fi
  if command -v gx >/dev/null 2>&1; then
    gx "$@"
    return $?
  fi
  if command -v gitguardex >/dev/null 2>&1; then
    gitguardex "$@"
    return $?
  fi
  echo "[agent-claude-stop-finish] GitGuardex CLI entrypoint unavailable; rerun via gx." >&2
  return 127
}

normalize_mode() {
  local raw="${1:-commit}" lowered
  lowered="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$lowered" in
    ''|1|true|yes|on|commit|dirty|auto) printf 'commit' ;;
    clean|committed) printf 'clean' ;;
    0|false|no|off|none|disabled) printf 'off' ;;
    *)
      echo "[agent-claude-stop-finish] Unknown GUARDEX_CLAUDE_STOP_FINISH='${raw}', using commit." >&2
      printf 'commit'
      ;;
  esac
}

json_field() {
  local key="$1"
  python3 -c '
import json
import sys

key = sys.argv[1]
try:
    data = json.loads(sys.stdin.read() or "{}")
except Exception:
    data = {}
value = data.get(key, "")
if isinstance(value, bool):
    print("true" if value else "false")
elif value is not None:
    print(value)
' "$key" 2>/dev/null || true
}

base_ref_for_count() {
  local repo="$1" base="$2"
  if git -C "$repo" show-ref --verify --quiet "refs/heads/${base}"; then
    printf '%s' "$base"
    return 0
  fi
  if git -C "$repo" show-ref --verify --quiet "refs/remotes/origin/${base}"; then
    printf 'origin/%s' "$base"
    return 0
  fi
  return 1
}

# Only a matching snapshot can suppress finish. Older installs, missing or
# unreadable state, and sessions that switched worktrees keep the legacy flow.
session_baseline() {
  python3 -c '
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

event, session, worktree = sys.argv[1:]
os.chdir(worktree)
common, head = subprocess.check_output(
    ["git", "rev-parse", "--git-common-dir", "HEAD"], text=True
).splitlines()
directory = Path(common) / "guardex-stop-finish"
path = directory / (hashlib.sha256(session.encode()).hexdigest() + ".json")
dirty = hashlib.sha256(sys.stdin.buffer.read()).hexdigest()
snapshot = {"worktree": worktree, "head": head, "dirty": dirty}
if directory.is_symlink():
    sys.exit(0)
if event == "SessionStart":
    directory.mkdir(mode=0o700, exist_ok=True)
    # Resume and compaction fire SessionStart again; keep the first snapshot of
    # this worktree so work done earlier in the session still counts as a change.
    try:
        keep = json.loads(path.read_text()).get("worktree") == worktree
    except (OSError, ValueError, AttributeError):
        keep = False
    if not keep:
        with tempfile.NamedTemporaryFile(dir=directory, delete=False, mode="w") as tmp:
            json.dump(snapshot, tmp)
        os.replace(tmp.name, path)
    cutoff = time.time() - 7 * 86400
    for old in directory.glob("*.json"):
        if old.stat().st_mtime < cutoff:
            old.unlink()
elif json.loads(path.read_text()) == snapshot:
    print("unchanged")
' "$event" "$session_id" "$worktree_path" 2>/dev/null
}

payload="$(cat || true)"
event="$(printf '%s' "$payload" | json_field hook_event_name)"
stop_hook_active="$(printf '%s' "$payload" | json_field stop_hook_active)"
session_cwd="$(printf '%s' "$payload" | json_field cwd)"

if [[ -n "$event" && "$event" != "Stop" && "$event" != "SessionStart" ]]; then
  exit 0
fi
if [[ "$stop_hook_active" == "true" ]]; then
  exit 0
fi

mode="$(normalize_mode "${GUARDEX_CLAUDE_STOP_FINISH:-commit}")"
if [[ "$mode" == "off" ]]; then
  exit 0
fi

if [[ -z "$session_cwd" || ! -d "$session_cwd" ]]; then
  session_cwd="$PWD"
fi

if ! worktree_path="$(git -C "$session_cwd" rev-parse --show-toplevel 2>/dev/null)"; then
  exit 0
fi
if [[ "$event" != "SessionStart" ]]; then
  if ! branch="$(git -C "$worktree_path" rev-parse --abbrev-ref HEAD 2>/dev/null)" || [[ "$branch" != agent/* ]]; then
    exit 0
  fi
fi

session_id="$(printf '%s' "$payload" | json_field session_id)"
baseline=""
if status="$(git -C "$worktree_path" status --porcelain -- . ":(exclude).omx/state/agent-file-locks.json" 2>/dev/null)" &&
   [[ -n "$session_id" ]]; then
  baseline="$(printf '%s' "$status" | session_baseline)" || baseline=""
fi
if [[ "$event" == "SessionStart" ]]; then
  exit 0
fi
if [[ "$baseline" == "unchanged" ]]; then
  echo "[agent-claude-stop-finish] ${branch}: this session made no changes; not finishing" >&2
  exit 0
fi

base_branch="$(resolve_base_branch "$worktree_path" "$branch")"
base_ref=""
ahead="0"
if base_ref="$(base_ref_for_count "$worktree_path" "$base_branch")"; then
  ahead="$(git -C "$worktree_path" rev-list --count "${base_ref}..${branch}" 2>/dev/null || printf '0')"
fi
dirty="$(grep -c . <<<"$status" || true)"

if [[ "$dirty" -eq 0 && "$ahead" -eq 0 ]]; then
  exit 0
fi

# --gate-review is not optional here. This hook fires unattended at the end of
# every agent turn, so a bare --via-pr lands the work with NOTHING having read
# it: the merge runs as soon as the *required* checks pass, and a repo without
# branch protection has none. Measured on opencue/gitguardex #700 —
# ready_for_review at 22:05:56Z, merged at 22:06:00Z, four seconds later, zero
# reviews on the PR, while a separately launched gated run was still reviewing
# that very branch.
#
# The gate is fail-closed: a CRITICAL/HIGH finding, red CI, or a PR GitHub will
# not merge each abort before the merge runs. Auto-landing unreviewed agent work
# is the outcome this tool exists to prevent.
finish_cmd=(
  branch finish --branch "$branch" --base "$base_branch" --via-pr
  --gate-review
  --wait-for-merge --cleanup
)

if [[ "$dirty" -gt 0 && "$mode" == "clean" ]]; then
  echo "[agent-claude-stop-finish] ${branch}: ${dirty} uncommitted change(s); clean-only mode left the sandbox open." >&2
  echo "[agent-claude-stop-finish] Finish manually when ready: gx ${finish_cmd[*]}" >&2
  exit 0
fi

echo "[agent-claude-stop-finish] ${branch}: handing off to gx ${finish_cmd[*]}" >&2
finish_output=""
if finish_output="$(run_guardex_cli "${finish_cmd[@]}" 2>&1)"; then
  printf '%s\n' "$finish_output"
  if grep -q '^MERGE_HELD=1$' <<<"$finish_output"; then
    echo "[agent-claude-stop-finish] ${branch}: merge held (guardex:merge-hold); sandbox kept at ${worktree_path}. Lift with: gx branch finish --branch ${branch} --auto-promote" >&2
  else
    echo "[agent-claude-stop-finish] ${branch}: finish completed." >&2
  fi
  exit 0
fi

printf '%s\n' "$finish_output" >&2
echo "[agent-claude-stop-finish] ${branch}: finish did not complete; sandbox kept at ${worktree_path}." >&2
echo "[agent-claude-stop-finish] Retry when ready: gx ${finish_cmd[*]}" >&2
exit 0
