#!/usr/bin/env bash
set -euo pipefail

TASK_NAME="task"
AGENT_NAME="agent"
BASE_BRANCH=""
BASE_BRANCH_EXPLICIT=0
WORKTREE_ROOT_REL=""
WORKTREE_ROOT_EXPLICIT=0
SPARSE_EXCLUDES=()
TASK_ID=""
PREVIEW=0
REMEMBER_SPARSE=0
PROVISION_MODE="${GUARDEX_PROVISION_MODE:-full}"
NODE_BIN="${GUARDEX_NODE_BIN:-node}"
CLI_ENTRY="${GUARDEX_CLI_ENTRY:-}"
OPENSPEC_AUTO_INIT_RAW="${GUARDEX_OPENSPEC_AUTO_INIT:-true}"
OPENSPEC_PLAN_SLUG_OVERRIDE="${GUARDEX_OPENSPEC_PLAN_SLUG:-}"
OPENSPEC_CHANGE_SLUG_OVERRIDE="${GUARDEX_OPENSPEC_CHANGE_SLUG:-}"
OPENSPEC_CAPABILITY_SLUG_OVERRIDE="${GUARDEX_OPENSPEC_CAPABILITY_SLUG:-}"
OPENSPEC_MASTERPLAN_LABEL_RAW="${GUARDEX_OPENSPEC_MASTERPLAN_LABEL-masterplan}"
# Default tier is T1 (direct execution, no OpenSpec scaffold). T2/T3 remain
# explicit structured-workflow choices.
# Select --tier T2 for an explicit structured change or T3 for plan-driven work.
OPENSPEC_TIER_RAW="${GUARDEX_OPENSPEC_TIER:-T1}"
REUSE_EXISTING_RAW="${GUARDEX_BRANCH_START_REUSE_EXISTING:-true}"
AUTO_TRANSFER_ENABLED_RAW="${GUARDEX_AUTO_TRANSFER:-true}"
AUTO_TRANSFER_EXCLUDE_DEFAULT='.omc/**:.omx/state/**:.dev-ports.json:apps/logs/**:.codex/settings.local.json:.claude/settings.local.json:.codex/state/**:.claude/state/**'
AUTO_TRANSFER_EXCLUDE_RAW="${GUARDEX_AUTO_TRANSFER_EXCLUDE-$AUTO_TRANSFER_EXCLUDE_DEFAULT}"
PRINT_NAME_ONLY=0
POSITIONAL_ARGS=()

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
  echo "[agent-branch-start] GitGuardex CLI entrypoint unavailable; rerun via gx." >&2
  return 127
}

print_usage() {
  cat <<'USAGE'
Usage: gx branch start [task] [agent] [base] [options]

Start an isolated agent/* branch + worktree for a task.

Positional:
  task                 Task name/slug (default: "task")
  agent                Agent name (default: "agent")
  base                 Base branch to fork from (default: repo default)

Options:
  --task <name>        Task name/slug
  --task-id <id>       Stable task identity; reuse its worktree even after a title change
  --preview           Read-only checkout estimate; no fetch, cleanup or creation
  --remember-sparse   Save explicit --sparse-exclude choices after creating a NEW worktree
  --provision-mode <minimal|docs|full>  Preparation level (default full); reduced modes skip dependencies and hooks
  --agent <name>       Agent name
  --base <branch>      Base branch to fork from
  --worktree-root <p>  Worktree root dir (default: .omx/agent-worktrees)
  --sparse-exclude <dir>  Omit a tracked directory from a NEW checkout (repeatable).
                         Literal repo-relative paths only; not globs.
                         Defaults to git config --add multiagent.worktreeSparseExclude <dir>.
                         Existing worktrees are unchanged. Restore omitted files with
                         git sparse-checkout disable inside the new worktree.
  --reuse-existing     Reuse an existing matching worktree (default)
  --new                Force a fresh worktree instead of reusing
  --tier <T1|T2|T3>    OpenSpec tier for scaffolding (default T1; T2 for a
                       behavior change, T3 for plan-driven work)
  --transfer           Auto-transfer uncommitted changes into the worktree (default)
  --no-transfer        Do not auto-transfer uncommitted changes
  --transfer-exclude <globs>  Colon-separated globs to exclude from transfer
  --print-name-only    Print the computed branch name and exit
  -h, --help           Show this help and exit
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      print_usage
      exit 0
      ;;
    --task)
      TASK_NAME="${2:-task}"
      shift 2
      ;;
    --task-id)
      if [[ -n "$TASK_ID" ]]; then
        echo "[agent-branch-start] --task-id must appear once." >&2
        exit 1
      fi
      TASK_ID="${2:-}"
      if [[ ! "$TASK_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$ ]]; then
        echo "[agent-branch-start] Invalid --task-id (use 1-128 letters, digits, . _ : -)." >&2
        exit 1
      fi
      shift 2
      ;;
    --preview)
      PREVIEW=1
      shift
      ;;
    --provision-mode)
      PROVISION_MODE="${2:-}"
      if [[ "$PROVISION_MODE" != minimal && "$PROVISION_MODE" != docs && "$PROVISION_MODE" != full ]]; then
        echo "[agent-branch-start] Invalid --provision-mode; expected minimal, docs or full." >&2
        exit 1
      fi
      shift 2
      ;;
    --remember-sparse)
      REMEMBER_SPARSE=1
      shift
      ;;
    --agent)
      AGENT_NAME="${2:-agent}"
      shift 2
      ;;
    --base)
      BASE_BRANCH="${2:-}"
      BASE_BRANCH_EXPLICIT=1
      shift 2
      ;;
    --print-name-only)
      PRINT_NAME_ONLY=1
      shift
      ;;
    --tier)
      OPENSPEC_TIER_RAW="${2:-$OPENSPEC_TIER_RAW}"
      shift 2
      ;;
    --reuse-existing|--reuse)
      REUSE_EXISTING_RAW="true"
      shift
      ;;
    --new|--no-reuse|--no-reuse-existing)
      REUSE_EXISTING_RAW="false"
      shift
      ;;
    --no-transfer)
      AUTO_TRANSFER_ENABLED_RAW="false"
      shift
      ;;
    --transfer)
      AUTO_TRANSFER_ENABLED_RAW="true"
      shift
      ;;
    --transfer-exclude)
      AUTO_TRANSFER_EXCLUDE_RAW="${2:-}"
      shift 2
      ;;
    --in-place|--allow-in-place)
      echo "[agent-branch-start] In-place branch mode is disabled." >&2
      echo "[agent-branch-start] This command always creates an isolated worktree to keep your active checkout unchanged." >&2
      exit 1
      ;;
    --worktree-root)
      WORKTREE_ROOT_REL="${2:-.omx/agent-worktrees}"
      WORKTREE_ROOT_EXPLICIT=1
      shift 2
      ;;
    --sparse-exclude)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "[agent-branch-start] --sparse-exclude requires a repo-relative directory." >&2
        exit 1
      fi
      SPARSE_EXCLUDES+=("$2")
      shift 2
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        POSITIONAL_ARGS+=("$1")
        shift
      done
      break
      ;;
    -*)
      echo "[agent-branch-start] Unknown option: $1" >&2
      print_usage >&2
      exit 1
      ;;
    *)
      POSITIONAL_ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ "$PROVISION_MODE" != minimal && "$PROVISION_MODE" != docs && "$PROVISION_MODE" != full ]]; then
  echo "[agent-branch-start] Invalid provisioning mode; expected minimal, docs or full." >&2
  exit 1
fi
export GUARDEX_PROVISION_MODE="$PROVISION_MODE"

if [[ "${#POSITIONAL_ARGS[@]}" -gt 3 ]]; then
  echo "[agent-branch-start] Too many positional arguments." >&2
  print_usage >&2
  exit 1
fi

if [[ "${#POSITIONAL_ARGS[@]}" -ge 1 ]]; then
  TASK_NAME="${POSITIONAL_ARGS[0]}"
fi

if [[ "${#POSITIONAL_ARGS[@]}" -ge 2 ]]; then
  AGENT_NAME="${POSITIONAL_ARGS[1]}"
fi

if [[ "${#POSITIONAL_ARGS[@]}" -ge 3 ]]; then
  BASE_BRANCH="${POSITIONAL_ARGS[2]}"
  BASE_BRANCH_EXPLICIT=1
fi

sanitize_slug() {
  local raw="$1"
  local fallback="${2:-task}"
  local slug
  slug="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//; s/-{2,}/-/g')"
  if [[ -z "$slug" ]]; then
    slug="$fallback"
  fi
  printf '%s' "$slug"
}

normalize_positive_int() {
  local raw="$1"
  local fallback="$2"
  if [[ "$raw" =~ ^[0-9]+$ ]] && [[ "$raw" -gt 0 ]]; then
    printf '%s' "$raw"
    return 0
  fi
  printf '%s' "$fallback"
}

shorten_slug() {
  local slug="$1"
  local raw_max="$2"
  local max_len
  max_len="$(normalize_positive_int "$raw_max" "32")"
  if [[ "${#slug}" -le "$max_len" ]]; then
    printf '%s' "$slug"
    return 0
  fi
  local shortened="${slug:0:max_len}"
  shortened="$(printf '%s' "$shortened" | sed -E 's/-+$//')"
  if [[ -z "$shortened" ]]; then
    shortened="${slug:0:max_len}"
  fi
  printf '%s' "$shortened"
}

env_flag_truthy() {
  local raw="${1:-}"
  local lowered
  lowered="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$lowered" in
    1|true|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

maybe_fail_after_auto_transfer_stash() {
  if env_flag_truthy "${GUARDEX_TEST_FAIL_AFTER_AUTO_TRANSFER_STASH:-}"; then
    echo "[agent-branch-start] Simulated failure after capturing auto-transfer stash." >&2
    return 1
  fi

  return 0
}

default_worktree_root_rel() {
  local raw_agent="$1"
  local override="${GUARDEX_AGENT_TYPE:-}"
  local lowered_agent lowered_override
  lowered_agent="$(printf '%s' "$raw_agent" | tr '[:upper:]' '[:lower:]')"
  lowered_override="$(printf '%s' "$override" | tr '[:upper:]' '[:lower:]')"

  if [[ -n "${CLAUDE_CODE_SESSION_ID:-}" ]] || env_flag_truthy "${CLAUDECODE:-}"; then
    printf '.omc/agent-worktrees'
    return 0
  fi

  if [[ "$lowered_agent" == *claude* ]] || [[ "$lowered_override" == *claude* ]]; then
    printf '.omc/agent-worktrees'
    return 0
  fi

  printf '.omx/agent-worktrees'
}

# Collapse arbitrary agent identifiers to a clean role token. Priority:
# GUARDEX_AGENT_TYPE env override, then recognizable claude/codex aliases, then
# a small legacy compatibility set, then the literal requested role after slug
# sanitization. This preserves explicit roles such as planner/executor while
# keeping the older bot -> codex fallback stable for existing callers.
normalize_role() {
  local raw_agent="$1"
  local override="${GUARDEX_AGENT_TYPE:-}"
  if [[ -n "$override" ]]; then
    sanitize_slug "$override" "agent"
    return 0
  fi
  local lowered
  lowered="$(printf '%s' "$raw_agent" | tr '[:upper:]' '[:lower:]')"
  if [[ "$lowered" == *claude* ]]; then
    printf 'claude'
    return 0
  fi
  if [[ "$lowered" == *codex* ]]; then
    printf 'codex'
    return 0
  fi
  if [[ -n "${CLAUDECODE:-}" && "${CLAUDECODE}" != "0" && "${CLAUDECODE}" != "false" ]]; then
    printf 'claude'
    return 0
  fi
  local sanitized
  sanitized="$(sanitize_slug "$raw_agent" "codex")"
  if [[ "$sanitized" == "bot" ]]; then
    printf 'codex'
    return 0
  fi
  printf '%s' "$sanitized"
}

# Timestamp the branch/worktree/openspec slug so parallel agents never collide
# and names sort chronologically. Format: YYYY-MM-DD-HH-MM (local time).
# Colons are illegal in git refs, so the HH:MM the user sees is stored as
# HH-MM in the slug. Can be overridden for tests via GUARDEX_BRANCH_TIMESTAMP.
compose_branch_timestamp() {
  if [[ -n "${GUARDEX_BRANCH_TIMESTAMP:-}" ]]; then
    printf '%s' "$GUARDEX_BRANCH_TIMESTAMP"
    return 0
  fi
  date +%Y-%m-%d-%H-%M
}

compose_branch_descriptor() {
  local task_slug="$1"
  local stamp="$2"
  local task_max task_part
  task_max="$(normalize_positive_int "${GUARDEX_BRANCH_TASK_SLUG_MAX:-40}" "40")"
  task_part="$(shorten_slug "$task_slug" "$task_max")"
  printf '%s-%s' "$task_part" "$stamp"
}

normalize_bool() {
  local raw="${1:-}"
  local fallback="${2:-0}"
  local lowered
  lowered="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$lowered" in
    1|true|yes|on) printf '1' ;;
    0|false|no|off) printf '0' ;;
    '') printf '%s' "$fallback" ;;
    *) printf '%s' "$fallback" ;;
  esac
}

OPENSPEC_AUTO_INIT="$(normalize_bool "$OPENSPEC_AUTO_INIT_RAW" "1")"
REUSE_EXISTING_WORKTREE="$(normalize_bool "$REUSE_EXISTING_RAW" "1")"

normalize_tier() {
  local raw="${1:-}"
  local fallback="${2:-T1}"
  local upper
  upper="$(printf '%s' "$raw" | tr '[:lower:]' '[:upper:]')"
  case "$upper" in
    T0|T1|T2|T3) printf '%s' "$upper" ;;
    '') printf '%s' "$fallback" ;;
    *) return 1 ;;
  esac
}

if ! OPENSPEC_TIER="$(normalize_tier "$OPENSPEC_TIER_RAW" "T1")"; then
  echo "[agent-branch-start] Unsupported OpenSpec tier: ${OPENSPEC_TIER_RAW}" >&2
  exit 1
fi

OPENSPEC_SKIP_CHANGE=0
OPENSPEC_SKIP_PLAN=0
OPENSPEC_MINIMAL=0
case "$OPENSPEC_TIER" in
  T0)
    OPENSPEC_SKIP_CHANGE=1
    OPENSPEC_SKIP_PLAN=1
    ;;
  T1)
    OPENSPEC_SKIP_CHANGE=1
    OPENSPEC_SKIP_PLAN=1
    ;;
  T2)
    OPENSPEC_SKIP_PLAN=1
    ;;
esac

resolve_openspec_masterplan_label() {
  local raw="${OPENSPEC_MASTERPLAN_LABEL_RAW:-}"
  local label

  if [[ "$OPENSPEC_AUTO_INIT" -ne 1 ]] || [[ "$OPENSPEC_SKIP_PLAN" -eq 1 ]] || [[ -z "$raw" ]]; then
    printf ''
    return 0
  fi

  label="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//; s/-{2,}/-/g')"
  printf '%s' "$label"
}

resolve_openspec_plan_slug() {
  local branch_name="$1"
  local agent_slug="$2"
  local task_slug="$3"
  local masterplan_label=""
  local branch_leaf=""
  if [[ -n "$OPENSPEC_PLAN_SLUG_OVERRIDE" ]]; then
    sanitize_slug "$OPENSPEC_PLAN_SLUG_OVERRIDE" "$task_slug"
    return 0
  fi
  masterplan_label="$(resolve_openspec_masterplan_label)"
  if [[ -n "$masterplan_label" ]] && [[ "$branch_name" == "agent/${agent_slug}/"* ]]; then
    branch_leaf="${branch_name#agent/${agent_slug}/}"
    sanitize_slug "agent-${agent_slug}-${masterplan_label}-${branch_leaf}" "$task_slug"
    return 0
  fi
  sanitize_slug "${branch_name//\//-}" "$task_slug"
}

resolve_openspec_change_slug() {
  local branch_name="$1"
  local task_slug="$2"
  if [[ -n "$OPENSPEC_CHANGE_SLUG_OVERRIDE" ]]; then
    sanitize_slug "$OPENSPEC_CHANGE_SLUG_OVERRIDE" "$task_slug"
    return 0
  fi
  sanitize_slug "${branch_name//\//-}" "$task_slug"
}

resolve_openspec_capability_slug() {
  local task_slug="$1"
  if [[ -n "$OPENSPEC_CAPABILITY_SLUG_OVERRIDE" ]]; then
    sanitize_slug "$OPENSPEC_CAPABILITY_SLUG_OVERRIDE" "$task_slug"
    return 0
  fi
  sanitize_slug "$task_slug" "general-behavior"
}

resolve_repo_prefix() {
  basename "$worktree_repo_root"
}

resolve_worktree_leaf() {
  local branch_name="$1"
  local agent_slug="$2"
  local masterplan_label=""
  local branch_leaf=""
  local repo_prefix
  repo_prefix="$(resolve_repo_prefix)"

  masterplan_label="$(resolve_openspec_masterplan_label)"
  if [[ -n "$masterplan_label" ]] && [[ "$branch_name" == "agent/${agent_slug}/"* ]]; then
    branch_leaf="${branch_name#agent/${agent_slug}/}"
    printf '%s__%s__%s__%s' "$repo_prefix" "$agent_slug" "$masterplan_label" "$branch_leaf"
    return 0
  fi

  if [[ "$branch_name" == agent/*/* ]]; then
    local without_agent="${branch_name#agent/}"
    printf '%s__%s' "$repo_prefix" "${without_agent//\//__}"
    return 0
  fi

  printf '%s' "${branch_name//\//__}"
}

print_reused_agent_worktree() {
  if [[ "$REMEMBER_SPARSE" -eq 1 ]]; then
    echo "[agent-branch-start] --remember-sparse requires a new worktree; no configuration changed." >&2
    return 1
  fi
  local branch_name="$1"
  local worktree_path="$2"
  local stored_base=""

  if [[ "$BASE_BRANCH_EXPLICIT" -eq 1 ]]; then
    if ! git -C "$repo_root" show-ref --verify --quiet "refs/heads/${BASE_BRANCH}" \
      && ! git -C "$repo_root" show-ref --verify --quiet "refs/remotes/origin/${BASE_BRANCH}"; then
      echo "[agent-branch-start] Base branch not found locally or on origin: ${BASE_BRANCH}" >&2
      return 1
    fi
    if ! git -C "$repo_root" config "branch.${branch_name}.guardexBase" "$BASE_BRANCH"; then
      echo "[agent-branch-start] Failed to persist base '${BASE_BRANCH}' for reused branch '${branch_name}'." >&2
      return 1
    fi
  elif [[ -z "$BASE_BRANCH" ]]; then
    stored_base="$(git -C "$repo_root" config --get "branch.${branch_name}.guardexBase" || true)"
    if [[ -n "$stored_base" ]]; then
      BASE_BRANCH="$stored_base"
    else
      echo "[agent-branch-start] Warning: reused branch '${branch_name}' has no GitGuardex base metadata; pass --base <branch> to repair it." >&2
    fi
  fi

  echo "[agent-branch-start] Reusing existing branch: ${branch_name}"
  echo "[agent-branch-start] Worktree: ${worktree_path}"
  echo "[agent-branch-start] OpenSpec tier: ${OPENSPEC_TIER}"
  echo "[agent-branch-start] OpenSpec change: existing worktree"
  echo "[agent-branch-start] OpenSpec plan: existing worktree"
  print_agent_next_steps "$branch_name" "$worktree_path" "continue work in this existing sandbox" "$BASE_BRANCH"
}

print_agent_next_steps() {
  local branch_name="$1"
  local worktree_path="$2"
  local work_step="$3"
  local base_branch="${4:-main}"

  if [[ -z "$base_branch" ]]; then
    base_branch="main"
  fi

  # Pre-`Ready:` post-condition check. `git worktree add` has been observed
  # to return 0 with the worktree dir still missing on disk (race condition
  # during the OpenSpec / dependency-symlink phase between `worktree add`
  # and now). If we print `Ready:` in that state, callers cd into a
  # vanished directory and lose subsequent edits silently. Surface it as
  # an exit-1 error instead — operator can retry + `git worktree prune`.
  if [[ ! -d "$worktree_path" || ! -e "$worktree_path/.git" ]]; then
    printf '[agent-branch-start] ERROR: worktree did not materialize on disk before Ready:\n' >&2
    printf '[agent-branch-start]   branch:   %s\n' "$branch_name" >&2
    printf '[agent-branch-start]   expected: %s\n' "$worktree_path" >&2
    printf '[agent-branch-start] Run `git worktree prune` to clear ghost entries, then retry.\n' >&2
    exit 1
  fi

  echo "[agent-branch-start] Ready:"
  echo "  branch:   ${branch_name}"
  echo "  worktree: ${worktree_path}"
  echo "  next:"
  echo "    cd \"${worktree_path}\""
  echo "    gx locks claim --branch \"${branch_name}\" <file...>"
  echo "    # ${work_step}"
  echo "    gx branch finish --branch \"${branch_name}\" --base ${base_branch} --via-pr --wait-for-merge --cleanup"
  if [[ -n "$CLI_ENTRY" ]] && { [[ -n "${GUARDEX_OPENVIKING_URL:-}" ]] ||
    git -C "$repo_root" config --local --no-includes --get guardex.openviking.url >/dev/null 2>&1; }; then
    "$NODE_BIN" "${CLI_ENTRY%/*}/../src/context/openviking.js" start "$repo_root" "$branch_name" "$TASK_NAME" \
      || echo "[gitguardex] OpenViking context search unavailable; continuing." >&2
  fi
}

has_local_changes() {
  local root="$1"
  if ! git -C "$root" diff --quiet; then
    return 0
  fi
  if ! git -C "$root" diff --cached --quiet; then
    return 0
  fi
  if [[ -n "$(git -C "$root" ls-files --others --exclude-standard)" ]]; then
    return 0
  fi
  return 1
}

meaningful_slug_tokens() {
  local raw="$1"
  printf '%s' "$raw" \
    | tr '[:upper:]' '[:lower:]' \
    | tr '/_' '--' \
    | tr '-' '\n' \
    | awk '
      length($0) < 4 { next }
      $0 ~ /^[0-9]+$/ { next }
      $0 ~ /^(agent|agents|branch|codex|claude|continue|dirty|existing|fix|from|implement|make|matching|openspec|reuse|start|task|that|this|update|with|worktree|worktrees)$/ { next }
      !seen[$0]++ { print }
    '
}

token_match_score() {
  local task_slug="$1"
  local branch_descriptor="$2"
  local task_tokens branch_tokens token score
  task_tokens="$(meaningful_slug_tokens "$task_slug")"
  branch_tokens="$(meaningful_slug_tokens "$branch_descriptor")"
  score=0

  if [[ -z "$task_tokens" ]] || [[ -z "$branch_tokens" ]]; then
    printf '0'
    return 0
  fi

  while IFS= read -r token; do
    if grep -Fxq "$token" <<<"$branch_tokens"; then
      score=$((score + 1))
    fi
  done <<<"$task_tokens"

  printf '%s' "$score"
}

managed_worktree_roots() {
  local repo="$1"
  local explicit_root="$2"
  local root
  local seen_roots=$'\n'

  if [[ "$explicit_root" != /* ]]; then
    explicit_root="${repo}/${explicit_root}"
  fi
  for root in \
    "$explicit_root" \
    "${repo}/.omx/agent-worktrees" \
    "${repo}/.omc/agent-worktrees"; do
    if [[ -n "$root" && "$seen_roots" != *$'\n'"$root"$'\n'* ]]; then
      seen_roots+="${root}"$'\n'
      printf '%s\n' "$root"
    fi
  done
}

branch_published_then_remote_pruned() {
  # Detect the post-`gx branch finish --via-pr --cleanup` state: the agent
  # branch was published (so upstream config is set), but the remote-tracking
  # ref no longer exists (because `push origin --delete` ran during cleanup).
  # That combination only arises after a finish that successfully merged the
  # PR and pruned the remote branch — a freshly-created agent branch never
  # has an upstream until publish, so this never false-positives on the
  # "started, dirty, no commits yet" case that we want to keep reusable.
  local repo="$1"
  local branch="$2"
  local upstream
  upstream="$(git -C "$repo" config --get "branch.${branch}.remote" 2>/dev/null || true)"
  [[ -n "$upstream" ]] || return 1
  if git -C "$repo" show-ref --verify --quiet "refs/remotes/${upstream}/${branch}"; then
    return 1
  fi
  return 0
}

find_matching_dirty_agent_worktree() {
  local repo="$1"
  local worktree_root_rel="$2"
  local task_slug="$3"
  local agent_slug="$4"
  local best_score=0
  local best_branch=""
  local best_worktree=""
  local best_count=0
  local root entry branch descriptor score

  while IFS= read -r root; do
    [[ -d "$root" ]] || continue
    while IFS= read -r entry; do
      [[ -d "$entry" ]] || continue
      if ! branch="$(git -C "$entry" rev-parse --abbrev-ref HEAD 2>/dev/null)"; then
        continue
      fi
      [[ "$branch" == "agent/${agent_slug}/"* ]] || continue
      has_local_changes "$entry" || continue
      # Skip merged-and-cleaned worktrees that happen to still be on disk
      # (e.g. operator's shell is cwd'd inside; cleanup deferred). Reusing
      # such a worktree would silently hand the next agent a stale HEAD.
      if branch_published_then_remote_pruned "$repo" "$branch"; then
        echo "[agent-branch-start] Skipping merged-and-cleaned worktree: ${entry} (branch ${branch} has no remote tracking ref)" >&2
        continue
      fi

      descriptor="${branch#agent/${agent_slug}/}"
      score="$(token_match_score "$task_slug" "$descriptor")"
      [[ "$score" =~ ^[0-9]+$ ]] || score=0
      [[ "$score" -gt 0 ]] || continue

      if [[ "$score" -gt "$best_score" ]]; then
        best_score="$score"
        best_branch="$branch"
        best_worktree="$entry"
        best_count=1
      elif [[ "$score" -eq "$best_score" ]]; then
        best_count=$((best_count + 1))
      fi
    done < <(find "$root" -mindepth 1 -maxdepth 1 -type d -print 2>/dev/null | sort)
  done < <(managed_worktree_roots "$repo" "$worktree_root_rel")

  if [[ "$best_score" -gt 0 && "$best_count" -eq 1 && -n "$best_branch" && -n "$best_worktree" ]]; then
    printf '%s\t%s\n' "$best_branch" "$best_worktree"
  fi
}

resolve_stash_ref_by_message() {
  local root="$1"
  local message="$2"
  local stash_list
  stash_list="$(git -C "$root" stash list 2>/dev/null || true)"
  if [[ -z "$stash_list" ]]; then
    printf ''
    return 0
  fi

  awk -v msg="$message" '$0 ~ msg { ref=$1; sub(/:$/, "", ref); print ref; exit }' <<<"$stash_list"
}

resolve_protected_branches() {
  local root="$1"
  local raw
  raw="${GUARDEX_PROTECTED_BRANCHES:-$(git -C "$root" config --get multiagent.protectedBranches || true)}"
  if [[ -z "$raw" ]]; then
    raw="dev main master"
  fi
  raw="${raw//,/ }"
  printf '%s' "$raw"
}

is_protected_branch_name() {
  local branch="$1"
  local protected_raw="$2"
  for protected_branch in $protected_raw; do
    if [[ "$branch" == "$protected_branch" ]]; then
      return 0
    fi
  done
  return 1
}

hydrate_local_helper_in_worktree() {
  local repo="$1"
  local worktree="$2"
  local relative_path="$3"
  local worktree_target="${worktree}/${relative_path}"
  local source_path=""

  if [[ -e "$worktree_target" ]]; then
    return 0
  fi

  if [[ -f "${repo}/${relative_path}" ]]; then
    source_path="${repo}/${relative_path}"
  elif [[ -f "${repo}/templates/${relative_path}" ]]; then
    source_path="${repo}/templates/${relative_path}"
  fi

  if [[ -z "$source_path" ]]; then
    return 0
  fi

  mkdir -p "$(dirname "$worktree_target")"
  cp "$source_path" "$worktree_target"
  if [[ -x "$source_path" ]]; then
    chmod +x "$worktree_target"
  fi

  echo "[agent-branch-start] Hydrated local helper in worktree: ${relative_path}"
}

initialize_openspec_plan_workspace() {
  local repo="$1"
  local worktree="$2"
  local plan_slug="$3"

  if [[ "$OPENSPEC_AUTO_INIT" -ne 1 ]] || [[ "$OPENSPEC_SKIP_PLAN" -eq 1 ]]; then
    return 0
  fi

  local init_output=""
  if ! init_output="$(
    cd "$worktree"
    run_guardex_cli internal run-shell planInit "$plan_slug" 2>&1
  )"; then
    printf '%s\n' "$init_output" >&2
    echo "[agent-branch-start] OpenSpec workspace initialization failed for plan '${plan_slug}'." >&2
    return 1
  fi

  if [[ -n "$init_output" ]]; then
    printf '%s\n' "$init_output"
  fi
  echo "[agent-branch-start] OpenSpec plan workspace: ${worktree}/openspec/plan/${plan_slug}"
}

initialize_openspec_change_workspace() {
  local repo="$1"
  local worktree="$2"
  local change_slug="$3"
  local capability_slug="$4"

  if [[ "$OPENSPEC_AUTO_INIT" -ne 1 ]] || [[ "$OPENSPEC_SKIP_CHANGE" -eq 1 ]]; then
    return 0
  fi

  local init_output=""
  if ! init_output="$(
    cd "$worktree"
    GUARDEX_OPENSPEC_MINIMAL="$OPENSPEC_MINIMAL" \
      run_guardex_cli internal run-shell changeInit "$change_slug" "$capability_slug" 2>&1
  )"; then
    printf '%s\n' "$init_output" >&2
    echo "[agent-branch-start] OpenSpec workspace initialization failed for change '${change_slug}'." >&2
    return 1
  fi

  if [[ -n "$init_output" ]]; then
    printf '%s\n' "$init_output"
  fi
  echo "[agent-branch-start] OpenSpec change workspace: ${worktree}/openspec/changes/${change_slug}"
}

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "[agent-branch-start] Not inside a git repository." >&2
  exit 1
fi

repo_root="$(git rev-parse --show-toplevel)"
if [[ "$REMEMBER_SPARSE" -eq 1 && ( "${#SPARSE_EXCLUDES[@]}" -eq 0 || "$PREVIEW" -eq 1 || "$PRINT_NAME_ONLY" -eq 1 ) ]]; then
  echo "[agent-branch-start] --remember-sparse requires explicit --sparse-exclude choices and a normal start." >&2
  exit 1
fi
if [[ ${#SPARSE_EXCLUDES[@]} -eq 0 ]]; then
  while IFS= read -r -d '' sparse_dir; do
    SPARSE_EXCLUDES+=("$sparse_dir")
  done < <(git -C "$repo_root" config --null --get-all multiagent.worktreeSparseExclude || true)
fi
# Fail before moving local edits. Paths become anchored Git patterns, so refuse
# pattern syntax and traversal instead of accidentally excluding source code.
for sparse_dir in "${SPARSE_EXCLUDES[@]}"; do
  case "$sparse_dir" in
    ""|/*|-*|*'*'*|*'?'*|*'['*|*']'*|*'\'*|*$'\n'*|*$'\r'*|*$'\t'*|*" ")
      echo "[agent-branch-start] Invalid --sparse-exclude directory: $sparse_dir" >&2
      exit 1
      ;;
  esac
  case "/$sparse_dir/" in
    *"/../"*|*"/./"*|*"/.git/"*|*"//"*)
      echo "[agent-branch-start] Invalid --sparse-exclude directory: $sparse_dir" >&2
      exit 1
      ;;
  esac
done
# Keep source-checkout/base/transfer semantics, but place new lanes beside
# each other under the primary checkout, never under the current linked lane.
worktree_repo_root="$(git worktree list --porcelain | sed -n '1s/^worktree //p')"
# For a submodule git lists .git/modules/<name> there. A lane below .git is no
# use: Vite, Tailwind and other tools refuse or skip files under it.
worktree_repo_root="$(git -C "$worktree_repo_root" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$worktree_repo_root")"
if [[ -z "$worktree_repo_root" ]]; then
  echo "[agent-branch-start] Cannot resolve the primary worktree root." >&2
  exit 1
fi

guardex_env_helper="${repo_root}/scripts/guardex-env.sh"
if [[ -f "$guardex_env_helper" ]]; then
  # shellcheck source=/dev/null
  source "$guardex_env_helper"
fi
if declare -F guardex_repo_is_enabled >/dev/null 2>&1 && ! guardex_repo_is_enabled "$repo_root"; then
  toggle_source="$(guardex_repo_toggle_source "$repo_root" || true)"
  toggle_raw="$(guardex_repo_toggle_raw "$repo_root" || true)"
  if [[ -n "$toggle_source" && -n "$toggle_raw" ]]; then
    echo "[agent-branch-start] GitGuardex is disabled for this repo (${toggle_source}: GUARDEX_ON=${toggle_raw})." >&2
  else
    echo "[agent-branch-start] GitGuardex is disabled for this repo." >&2
  fi
  echo "[agent-branch-start] Skip GitGuardex worktree/OpenSpec flow or re-enable with GUARDEX_ON=1." >&2
  exit 1
fi

if [[ "$BASE_BRANCH_EXPLICIT" -eq 1 && -z "$BASE_BRANCH" ]]; then
  echo "[agent-branch-start] --base requires a non-empty branch name." >&2
  exit 1
fi

current_branch="$(git -C "$repo_root" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
if [[ -n "$TASK_ID" && "$PRINT_NAME_ONLY" -eq 0 ]]; then
  task_branch=""
  while IFS= read -r candidate; do
    [[ "$(git config --get "branch.${candidate}.guardexTaskId" || true)" == "$TASK_ID" ]] || continue
    if [[ -n "$task_branch" ]]; then
      echo "[agent-branch-start] Ambiguous task ID: $TASK_ID; refusing another worktree." >&2
      exit 1
    fi
    task_branch="$candidate"
  done < <(git for-each-ref --format='%(refname:short)' refs/heads/)
  if [[ -n "$task_branch" ]]; then
    if [[ "$REUSE_EXISTING_WORKTREE" -eq 0 || "$task_branch" != "agent/$(normalize_role "$AGENT_NAME")/"* ]]; then
      echo "[agent-branch-start] Task ID already has a branch: $task_branch; refusing a duplicate or different agent role." >&2
      exit 1
    fi
    task_worktree=""
    entry_worktree=""
    task_locked=0
    while IFS= read -r -d '' field; do
      case "$field" in
        "worktree "*) entry_worktree="${field#worktree }" ;;
        "branch refs/heads/$task_branch") task_worktree="$entry_worktree" ;;
        locked*) [[ "$task_worktree" != "$entry_worktree" ]] || task_locked=1 ;;
      esac
    done < <(git worktree list --porcelain -z)
    if [[ -z "$task_worktree" || ! -e "$task_worktree/.git" || "$task_locked" -eq 1 ]] \
      || [[ "$(git config --get "branch.${task_branch}.guardexStartReady" || true)" != true ]] \
      || branch_published_then_remote_pruned "$repo_root" "$task_branch"; then
      echo "[agent-branch-start] Task ID has an unavailable, locked, incomplete or finished worktree; refusing reuse." >&2
      exit 1
    fi
    if [[ "$PREVIEW" -eq 1 ]]; then
      echo "[agent-branch-start] Preview: would reuse task $TASK_ID at $task_worktree (no new checkout)."
    else
      print_reused_agent_worktree "$task_branch" "$task_worktree"
    fi
    exit 0
  fi
fi
if [[ -z "$TASK_ID" && "$PREVIEW" -eq 0 && "$REUSE_EXISTING_WORKTREE" -eq 1 && "$current_branch" == agent/* ]]; then
  print_reused_agent_worktree "$current_branch" "$repo_root"
  exit $?
fi

task_slug="$(sanitize_slug "$TASK_NAME" "task")"
agent_slug="$(normalize_role "$AGENT_NAME")"
if [[ "$WORKTREE_ROOT_EXPLICIT" -eq 0 ]]; then
  WORKTREE_ROOT_REL="$(default_worktree_root_rel "$AGENT_NAME")"
fi
branch_timestamp="$(compose_branch_timestamp)"
branch_descriptor="$(compose_branch_descriptor "$task_slug" "$branch_timestamp")"
branch_name_base="agent/${agent_slug}/${branch_descriptor}"

branch_name="$branch_name_base"
if [[ "$PRINT_NAME_ONLY" -eq 1 ]]; then
  printf '%s\n' "$branch_name"
  exit 0
fi

if [[ -z "$TASK_ID" && "$PREVIEW" -eq 0 && "$REUSE_EXISTING_WORKTREE" -eq 1 ]]; then
  matching_dirty_worktree="$(find_matching_dirty_agent_worktree "$worktree_repo_root" "$WORKTREE_ROOT_REL" "$task_slug" "$agent_slug")"
  if [[ -n "$matching_dirty_worktree" ]]; then
    IFS=$'\t' read -r reused_branch reused_worktree <<<"$matching_dirty_worktree"
    echo "[agent-branch-start] Matched dirty managed worktree for requested task."
    print_reused_agent_worktree "$reused_branch" "$reused_worktree"
    exit $?
  fi
fi

if [[ "$BASE_BRANCH_EXPLICIT" -eq 0 ]]; then
  current_branch="$(git -C "$repo_root" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  protected_branches_raw="$(resolve_protected_branches "$repo_root")"
  if [[ -n "$current_branch" && "$current_branch" != "HEAD" ]] && is_protected_branch_name "$current_branch" "$protected_branches_raw"; then
    BASE_BRANCH="$current_branch"
  else
    configured_base="$(git -C "$repo_root" config --get multiagent.baseBranch || true)"
    if [[ -n "$configured_base" ]]; then
      BASE_BRANCH="$configured_base"
    elif [[ -n "$current_branch" && "$current_branch" != "HEAD" ]]; then
      BASE_BRANCH="$current_branch"
    else
      BASE_BRANCH="dev"
    fi
  fi
fi

if git show-ref --verify --quiet "refs/remotes/origin/${BASE_BRANCH}"; then
  if [[ "$PREVIEW" -eq 0 ]]; then git fetch origin "${BASE_BRANCH}" --quiet; fi
  start_ref="origin/${BASE_BRANCH}"
else
  if ! git show-ref --verify --quiet "refs/heads/${BASE_BRANCH}"; then
    echo "[agent-branch-start] Base branch not found locally or on origin: ${BASE_BRANCH}" >&2
    exit 1
  fi
  start_ref="${BASE_BRANCH}"
fi

if [[ "$WORKTREE_ROOT_REL" == /* ]]; then
  worktree_root="$WORKTREE_ROOT_REL"
else
  worktree_root="${worktree_repo_root}/${WORKTREE_ROOT_REL}"
fi
estimate_args=(worktree estimate --target "$repo_root" --ref "$start_ref" --destination "$worktree_root")
if [[ "$PREVIEW" -eq 0 ]]; then estimate_args+=(--check-quota); fi
for sparse_dir in "${SPARSE_EXCLUDES[@]}"; do
  estimate_args+=(--sparse-exclude "$sparse_dir")
done
run_guardex_cli "${estimate_args[@]}"
if [[ "$PREVIEW" -eq 1 ]]; then exit 0; fi

timestamp="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$worktree_root"
branch_suffix=2
worktree_leaf="$(resolve_worktree_leaf "$branch_name" "$agent_slug")"
# Guard against both a duplicate branch ref and a stale leftover worktree
# directory (e.g. a previous agent was killed before the ref was registered).
# Both checks share the suffix counter so a single increment resolves either
# kind of collision, keeping the timestamp format stable.
while git show-ref --verify --quiet "refs/heads/${branch_name}" \
    || [[ -e "${worktree_root}/${worktree_leaf}" ]]; do
  branch_name="${branch_name_base}-${branch_suffix}"
  branch_suffix=$((branch_suffix + 1))
  worktree_leaf="$(resolve_worktree_leaf "$branch_name" "$agent_slug")"
done

worktree_path="${worktree_root}/${worktree_leaf}"
openspec_plan_slug="$(resolve_openspec_plan_slug "$branch_name" "$agent_slug" "$task_slug")"
openspec_change_slug="$(resolve_openspec_change_slug "$branch_name" "$task_slug")"
openspec_capability_slug="$(resolve_openspec_capability_slug "$task_slug")"

auto_transfer_stash_ref=""
auto_transfer_message=""
auto_transfer_source_branch=""
auto_transfer_completed=0

# Preserve an un-appliable auto-transfer stash as a permanent ref instead of
# leaving it to pile up in the stash list forever. Stash entries are already
# commits, so we just point a ref at the same object and drop the stash entry;
# the work stays fully recoverable via `git stash apply <ref>`. Echoes the ref.
archive_auto_transfer_stash() {
  local ref="$1"
  local sha archive_ref
  sha="$(git -C "$repo_root" rev-parse --verify "$ref" 2>/dev/null)" || return 1
  archive_ref="refs/stash-archive/${auto_transfer_message:-auto-transfer}-${sha:0:8}"
  git -C "$repo_root" update-ref "$archive_ref" "$sha" 2>/dev/null || return 1
  git -C "$repo_root" stash drop "$ref" >/dev/null 2>&1 || true
  printf '%s' "$archive_ref"
}

restore_auto_transfer_stash_on_failure() {
  local exit_code="${1:-0}"
  if [[ "$exit_code" -eq 0 ]] || [[ -z "$auto_transfer_stash_ref" ]] || [[ "$auto_transfer_completed" -eq 1 ]]; then
    return 0
  fi

  local transfer_label="${auto_transfer_source_branch:-$BASE_BRANCH}"
  # GUARDEX_TEST_FAIL_RESTORE_APPLY forces the restore-apply to fail so the
  # archive path can be exercised deterministically in tests.
  if ! env_flag_truthy "${GUARDEX_TEST_FAIL_RESTORE_APPLY:-}" \
    && git -C "$repo_root" stash apply "$auto_transfer_stash_ref" >/dev/null 2>&1; then
    git -C "$repo_root" stash drop "$auto_transfer_stash_ref" >/dev/null 2>&1 || true
    auto_transfer_stash_ref=""
    echo "[agent-branch-start] Restored moved changes back to '${transfer_label}' after startup failure." >&2
  else
    local archived_ref
    if archived_ref="$(archive_auto_transfer_stash "$auto_transfer_stash_ref")"; then
      auto_transfer_stash_ref=""
      echo "[agent-branch-start] Startup failed and auto-restore also failed." >&2
      echo "[agent-branch-start] Changes archived at ${archived_ref} on ${transfer_label} (recover with: git stash apply ${archived_ref})." >&2
    else
      echo "[agent-branch-start] Startup failed and auto-restore also failed." >&2
      echo "[agent-branch-start] Changes are preserved in ${auto_transfer_stash_ref} on ${transfer_label}." >&2
    fi
  fi
}

trap 'restore_auto_transfer_stash_on_failure "$?"' EXIT

auto_transfer_enabled_lc="$(printf '%s' "$AUTO_TRANSFER_ENABLED_RAW" | tr '[:upper:]' '[:lower:]')"
case "$auto_transfer_enabled_lc" in
  0|false|no|off) AUTO_TRANSFER_ENABLED=0 ;;
  *) AUTO_TRANSFER_ENABLED=1 ;;
esac

path_matches_auto_transfer_exclude() {
  local rel_path="$1"
  [[ -n "${AUTO_TRANSFER_EXCLUDE_RAW:-}" ]] || return 1

  local -a patterns=()
  IFS=':' read -ra patterns <<< "$AUTO_TRANSFER_EXCLUDE_RAW"
  local pattern
  for pattern in "${patterns[@]}"; do
    [[ -z "$pattern" ]] && continue
    if [[ "$rel_path" == $pattern ]]; then
      return 0
    fi
  done
  return 1
}

collect_auto_transfer_paths() {
  local root="$1"
  local rel_path
  declare -A seen_paths=()

  while IFS= read -r -d '' rel_path; do
    [[ -n "$rel_path" ]] || continue
    [[ -z "${seen_paths[$rel_path]+seen}" ]] || continue
    seen_paths["$rel_path"]=1
    path_matches_auto_transfer_exclude "$rel_path" && continue
    printf '%s\0' "$rel_path"
  done < <(
    git -C "$root" diff --name-only -z
    git -C "$root" diff --cached --name-only -z
    git -C "$root" ls-files --others --exclude-standard -z
  )
}

build_auto_transfer_stash_argv() {
  # Emit NUL-separated argv: --include-untracked --message <msg> -- <changed paths...>
  # Use an explicit changed-file list instead of a root pathspec with excludes.
  # `git stash push -- :/ :(exclude,glob).omc/** ...` can create a stash but
  # still exit 1 when the repo has ignored .omc/.omx directories, which made the
  # auto-transfer path silently skip a usable stash.
  local root="$1"
  local msg="$2"
  printf '%s\0' --include-untracked --message "$msg" --
  collect_auto_transfer_paths "$root"
}

current_branch="$(git -C "$repo_root" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
protected_branches_raw="$(resolve_protected_branches "$repo_root")"
if [[ -n "$current_branch" && "$current_branch" != "HEAD" ]] && is_protected_branch_name "$current_branch" "$protected_branches_raw"; then
  if has_local_changes "$repo_root"; then
    if [[ "$AUTO_TRANSFER_ENABLED" -eq 0 ]]; then
      echo "[agent-branch-start] Detected local changes on protected branch '${current_branch}'; --no-transfer set, leaving them in place." >&2
      echo "[agent-branch-start] If you intended those changes for '${branch_name}', stash them manually and apply inside the worktree." >&2
    else
      auto_transfer_message="guardex-auto-transfer-${timestamp}-${agent_slug}-${task_slug}"
      stash_argv=()
      while IFS= read -r -d '' arg; do
        stash_argv+=("$arg")
      done < <(build_auto_transfer_stash_argv "$repo_root" "$auto_transfer_message")
      if [[ "${#stash_argv[@]}" -le 4 ]]; then
        echo "[agent-branch-start] Local changes on '${current_branch}' all match the auto-transfer exclude list; leaving them in place on '${current_branch}'." >&2
      elif git -C "$repo_root" stash push "${stash_argv[@]}" >/dev/null 2>&1; then
        auto_transfer_stash_ref="$(resolve_stash_ref_by_message "$repo_root" "$auto_transfer_message")"
        if [[ -n "$auto_transfer_stash_ref" ]]; then
          auto_transfer_source_branch="$current_branch"
          echo "[agent-branch-start] Detected local changes on protected branch '${current_branch}'. Moving them to '${branch_name}' (state-file globs excluded)..."
          if ! maybe_fail_after_auto_transfer_stash; then
            exit 1
          fi
        fi
      else
        echo "[agent-branch-start] Failed to capture local changes on protected branch '${current_branch}' for auto-transfer." >&2
        exit 1
      fi
    fi
  fi
fi

worktree_add_output=""
worktree_checkout_args=()
if [[ ${#SPARSE_EXCLUDES[@]} -gt 0 ]]; then
  worktree_checkout_args+=(--no-checkout)
fi
if ! worktree_add_output="$(git -C "$repo_root" worktree add "${worktree_checkout_args[@]}" -b "$branch_name" "$worktree_path" "$start_ref" 2>&1)"; then
  printf '%s\n' "$worktree_add_output" >&2
  exit 1
fi
# git worktree add has been observed to exit 0 while the target dir is
# missing — verify before downstream init runs against a phantom path.
if [[ ! -d "$worktree_path" || ! -e "$worktree_path/.git" ]]; then
  printf '[agent-branch-start] ERROR: git worktree add reported success but %s is not a valid worktree.\n' "$worktree_path" >&2
  printf '%s\n' "$worktree_add_output" >&2
  exit 1
fi
if [[ ${#SPARSE_EXCLUDES[@]} -gt 0 ]]; then
  # Set the sparse rules before the first checkout: never allocate the omitted
  # blobs, even temporarily. Git keeps the index/rules local to this worktree.
  {
    printf '/*\n'
    printf '!/%s/\n' "${SPARSE_EXCLUDES[@]}"
  } | git -C "$worktree_path" sparse-checkout set --no-cone --no-sparse-index --stdin
  git -C "$worktree_path" read-tree -mu HEAD
  echo "[agent-branch-start] Sparse checkout: omitted ${#SPARSE_EXCLUDES[@]} configured directories; git sparse-checkout disable restores them."
fi
git -C "$repo_root" config "branch.${branch_name}.guardexBase" "$BASE_BRANCH" >/dev/null 2>&1 || true
git -C "$repo_root" config "branch.${branch_name}.guardexWorktreeRoot" "$WORKTREE_ROOT_REL" >/dev/null 2>&1 || true
if [[ -n "$TASK_ID" ]]; then
  git -C "$repo_root" config "branch.${branch_name}.guardexTaskId" "$TASK_ID"
  git -C "$repo_root" config "branch.${branch_name}.guardexStartReady" false
fi
# Fresh agent branches should start unpublished; clear any inherited base-branch tracking.
git -C "$worktree_path" branch --unset-upstream "$branch_name" >/dev/null 2>&1 || true

if [[ -n "$auto_transfer_stash_ref" ]]; then
  if git -C "$worktree_path" stash apply "$auto_transfer_stash_ref" >/dev/null 2>&1; then
    auto_transfer_completed=1
    git -C "$repo_root" stash drop "$auto_transfer_stash_ref" >/dev/null 2>&1 || true
    auto_transfer_stash_ref=""
    transfer_label="${auto_transfer_source_branch:-$BASE_BRANCH}"
    echo "[agent-branch-start] Moved local changes from '${transfer_label}' into '${branch_name}'."
  else
    echo "[agent-branch-start] Failed to auto-apply moved changes in new worktree." >&2
    transfer_label="${auto_transfer_source_branch:-$BASE_BRANCH}"
    echo "[agent-branch-start] Changes are preserved in ${auto_transfer_stash_ref} on ${transfer_label}." >&2
    echo "[agent-branch-start] Apply manually with: git -C \"$worktree_path\" stash apply \"${auto_transfer_stash_ref}\"" >&2
    exit 1
  fi
fi

run_guardex_cli worktree provision --source "$repo_root" --target "$worktree_path" --with-defaults --mode "$PROVISION_MODE"
if ! initialize_openspec_change_workspace "$repo_root" "$worktree_path" "$openspec_change_slug" "$openspec_capability_slug"; then
  exit 1
fi
if ! initialize_openspec_plan_workspace "$repo_root" "$worktree_path" "$openspec_plan_slug"; then
  exit 1
fi

if [[ "$PROVISION_MODE" == "full" ]]; then
  # A failed setup gate leaves the newly created worktree intact for repair,
  # but never marks it ready or launches a worker into it.
  run_guardex_cli worktree hook pre-start --source "$repo_root" --worktree "$worktree_path" --branch "$branch_name"
fi

if [[ -n "$TASK_ID" ]]; then
  git -C "$repo_root" config "branch.${branch_name}.guardexStartReady" true
fi
if [[ "$REMEMBER_SPARSE" -eq 1 ]]; then
  git -C "$repo_root" config --local --unset-all multiagent.worktreeSparseExclude || [[ "$?" -eq 5 ]]
  for sparse_dir in "${SPARSE_EXCLUDES[@]}"; do
    git -C "$repo_root" config --local --add multiagent.worktreeSparseExclude "$sparse_dir"
  done
fi
echo "[agent-branch-start] Created branch: ${branch_name}"
echo "[agent-branch-start] Worktree: ${worktree_path}"
echo "[agent-branch-start] OpenSpec tier: ${OPENSPEC_TIER}"
if [[ "$OPENSPEC_AUTO_INIT" -ne 1 ]]; then
  echo "[agent-branch-start] OpenSpec change: skipped (GUARDEX_OPENSPEC_AUTO_INIT disabled)"
elif [[ "$OPENSPEC_SKIP_CHANGE" -eq 1 ]]; then
  echo "[agent-branch-start] OpenSpec change: skipped by tier ${OPENSPEC_TIER}"
else
  echo "[agent-branch-start] OpenSpec change: openspec/changes/${openspec_change_slug}"
fi
if [[ "$OPENSPEC_AUTO_INIT" -ne 1 ]]; then
  echo "[agent-branch-start] OpenSpec plan: skipped (GUARDEX_OPENSPEC_AUTO_INIT disabled)"
elif [[ "$OPENSPEC_SKIP_PLAN" -eq 1 ]]; then
  echo "[agent-branch-start] OpenSpec plan: skipped by tier ${OPENSPEC_TIER}"
else
  echo "[agent-branch-start] OpenSpec plan: openspec/plan/${openspec_plan_slug}"
fi
if [[ "$PROVISION_MODE" == "full" ]]; then
  run_guardex_cli worktree hook post-start --source "$repo_root" --worktree "$worktree_path" --branch "$branch_name" \
    || echo "[agent-branch-start] Warning: post-start hook could not be queued." >&2
fi
print_agent_next_steps "$branch_name" "$worktree_path" "implement + commit" "$BASE_BRANCH"
