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
' "$key" 2>/dev/null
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
import stat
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
path = Path(hashlib.sha256(session.encode()).hexdigest() + ".json")
if event == "SessionStart":
    directory.mkdir(mode=0o700, exist_ok=True)
dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
info = os.fstat(dir_fd)
if info.st_uid != os.geteuid() or info.st_mode & 0o022:
    sys.exit(0)
try:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        sys.exit(0)
    with os.fdopen(fd) as stored:
        previous = json.load(stored)
except (FileNotFoundError, ValueError):
    previous = None

# Status alone misses repeated edits to a dirty path. Stream tracked patches and
# use index IDs as well, since staging can change without changing the worktree.
def fingerprint():
    digest = hashlib.sha256(sys.stdin.buffer.read())
    paths = ["--", ".", ":(exclude).omx/state/agent-file-locks.json"]
    diff = ["git", "diff", "--no-ext-diff", "--no-textconv"]
    for flags in [["--binary"], ["--cached", "--raw", "--no-abbrev"]]:
        with subprocess.Popen(diff + flags + [head] + paths, stdout=subprocess.PIPE) as proc:
            for chunk in iter(lambda: proc.stdout.read(65536), b""):
                digest.update(chunk)
            if proc.wait():
                sys.exit(1)
    names = subprocess.check_output(["git", "ls-files", "-z", "--others", "--exclude-standard"] + paths)
    limit = 4 * 1024 * 1024
    for name in names.split(b"\0"):
        if not name:
            continue
        digest.update(name + b"\0")
        info = os.lstat(name)
        if stat.S_ISLNK(info.st_mode):
            content = os.readlink(name)
        elif stat.S_ISREG(info.st_mode) and info.st_size <= limit:
            with open(name, "rb") as f:
                content = f.read(limit)
        else:
            content = f"{info.st_size}:{info.st_mtime_ns}".encode()
        digest.update(hashlib.sha256(content).digest())
    return digest.hexdigest()

# Resume and compaction keep the original snapshot, even after a week.
keep = isinstance(previous, dict) and previous.get("worktree") == worktree
if event == "Stop" or not keep:
    snapshot = {"worktree": worktree, "head": head, "dirty": fingerprint()}
if event == "SessionStart":
    os.fchdir(dir_fd)
    if not keep:
        with tempfile.NamedTemporaryFile(dir=".", delete=False, mode="w") as tmp:
            json.dump(snapshot, tmp)
        os.replace(tmp.name, path)
    cutoff = time.time() - 7 * 86400
    for old in Path(".").glob("*.json"):
        if old != path and old.lstat().st_mtime < cutoff:
            old.unlink()
elif previous == snapshot:
    print("unchanged")
' "$event" "$session_id" "$worktree_path" 2>/dev/null
}

# Use the CLI runtime so permission checks still work without Python. Only
# inspect tool calls, never prompts, assistant prose or command output.
skip_stop() {
  "$NODE_BIN" - 3<<<"$payload" <<'JS'
const fs = require("node:fs");
const hook = JSON.parse(fs.readFileSync(3, "utf8"));
function restricted(data) {
  const policy = data?.sandbox_policy ?? data?.sandboxPolicy ?? data?.sandbox_mode ?? data?.sandbox;
  return data?.permission_mode === "plan" ||
    [data?.permission_mode, policy?.type, policy?.mode, policy].some(
      value => typeof value === "string" && /^read[-_ ]?only$/i.test(value)
    );
}
if (hook.stop_hook_active === true || restricted(hook)) process.exit(0);
if (!hook.transcript_path) process.exit(1);

const edit = /^(edit|write|multiedit|notebookedit|apply_patch|edit_file|write_file|replace_file_content)$/i;
const git = /\bgit\s+(commit|merge|rebase|cherry-pick|am|revert|reset|add|rm|mv|stash)(?=\s|$|[;&|)"'\x60])/i;
function mutation(call) {
  const name = call.name ?? "";
  if (edit.test(name)) return true;
  let input = call.input ?? call.arguments;
  if (typeof input === "string" && call.type === "function_call") {
    try { input = JSON.parse(input); } catch { return false; }
  }
  // Codex can wrap tool invocations in an exec custom_tool_call.
  if (name === "exec" && typeof input === "string") {
    return /\btools\.apply_patch\s*\(/.test(input) ||
      (/\btools\.exec_command\s*\(/.test(input) && git.test(input));
  }
  if (!/^(bash|shell|shell_command|exec_command|local_shell_call|powershell)$/i.test(name)) return false;
  const cmd = input?.command ?? input?.cmd ?? input;
  return git.test(Array.isArray(cmd) ? cmd.join(" ") : cmd);
}

const fd = fs.openSync(hook.transcript_path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
const info = fs.fstatSync(fd);
if (!info.isFile()) process.exit(1);
const tail = Buffer.alloc(Math.min(info.size, 4 * 1024 * 1024));
fs.readSync(fd, tail, 0, tail.length, info.size - tail.length);
fs.closeSync(fd);
let parsed = false;
let changed = false;
for (const line of tail.toString().split("\n")) {
  let row;
  try { row = JSON.parse(line); } catch { continue; } // Partial first or last line.
  if (!row?.type) continue;
  parsed = true;
  const item = row.type === "response_item" ? row.payload : row;
  if (restricted(row) || restricted(row.payload)) process.exit(0);
  if (row.type === "assistant" && Array.isArray(row.message?.content)) {
    changed ||= row.message.content.some(c => c?.type === "tool_use" && mutation(c));
  } else if (item?.type === "function_call" || item?.type === "custom_tool_call") {
    changed ||= mutation(item);
  }
}
// No usable records means the snapshot alone decides.
process.exit(parsed && !changed ? 0 : 1);
JS
}

payload="$(cat || true)"
event="Stop"
if [[ -n "$payload" ]]; then
  if ! event="$(json_field hook_event_name <<<"$payload")"; then
    pattern='"hook_event_name"[[:space:]]*:[[:space:]]*"([^"]+)"'
    [[ "$payload" =~ $pattern ]] || exit 0
    event="${BASH_REMATCH[1]}"
  fi
  [[ "$event" == "Stop" || "$event" == "SessionStart" ]] || exit 0
  if [[ "$event" == "Stop" ]] && skip_stop 2>/dev/null; then
    exit 0
  fi
fi
session_cwd="$(json_field cwd <<<"$payload")" || session_cwd=""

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

session_id="$(json_field session_id <<<"$payload")" || session_id=""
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
