#!/usr/bin/env bash
set -euo pipefail

_PRUNE_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=lib/guardex-base-branch.sh
source "${_PRUNE_SCRIPT_DIR}/lib/guardex-base-branch.sh"

BASE_BRANCH="${GUARDEX_BASE_BRANCH:-}"
BASE_BRANCH_EXPLICIT=0
DRY_RUN=0
FORCE_DIRTY=0
DELETE_BRANCHES=0
DELETE_REMOTE_BRANCHES=0
ONLY_DIRTY_WORKTREES=0
# Set by another lane's post-merge sweep: a clean worktree whose branch still
# has commits not on the base is someone's in-progress lane, not leftovers.
KEEP_CLEAN_UNMERGED=0
INCLUDE_CLEAN_LINKED_WORKTREES=0
# Linked worktrees outside the managed agent dirs, but ONLY merged agent lanes
# (never clean-but-unmerged, detached or non-agent ones) — safe for the bot.
INCLUDE_MERGED_LINKED_WORKTREES=0
INCLUDE_PR_MERGED=0
PRESERVE_OPEN_PRS=0
PRUNE_STALE_LANES=0
TARGET_BRANCH=""
IDLE_MINUTES=0
MAX_BRANCHES=0
MAX_BRANCHES_EXPLICIT=0
NOW_EPOCH_RAW="${GUARDEX_PRUNE_NOW_EPOCH:-}"
IDLE_SECONDS=0
NOW_EPOCH=0
GH_BIN="${GUARDEX_GH_BIN:-gh}"
PR_MERGED_LOOKUP_DISABLED=0
PR_MERGED_LOOKUP_LOADED=0
PR_MERGED_LOOKUP_TRUNCATED=0
MERGED_PR_LOOKUP_LIMIT="${GUARDEX_MERGED_PR_LOOKUP_LIMIT:-500}"
declare -A MERGED_PR_BRANCHES=()
# Per-branch merged-PR fallback cache used when the bulk lookup was truncated.
declare -A MERGED_PR_BRANCH_FALLBACK_CACHE=()
# A truncated bulk list used to cost one `gh pr list --head` per unlisted branch
# (268 calls on a repo with 3000+ merged PRs). After a few of those, one listing
# of the whole merged history answers the rest.
MERGED_PR_PROBE_LIMIT=20
MERGED_PR_FULL_LOOKUP_LIMIT=10000
MERGED_PR_PROBES=0
MERGED_PR_FULL_LOADED=0
MERGED_PR_FULL_USABLE=0
declare -A MERGED_PR_FULL_BRANCHES=()
# `git worktree list --porcelain` was re-run for EVERY branch (104 times in one
# traced sweep) even though the answer only changes when this script itself
# removes a worktree. Same for `rev-parse --verify refs/heads/<b>`: one branch
# was resolved up to 88 times. Both are memoized, and both caches are dropped
# at the points where this script mutates the thing they describe — a stale
# "branch still has a worktree" would keep a branch that became deletable, and
# a stale tip would be used to pick a remote ref to delete.
WORKTREE_BRANCHES_LOADED=0
declare -A WORKTREE_BRANCHES=()
declare -A BRANCH_TIP_CACHE=()
OPEN_PR_LOOKUP_UNAVAILABLE=0
OPEN_PR_LOOKUP_LOADED=0
OPEN_PR_LOOKUP_TRUNCATED=0
OPEN_PR_LOOKUP_LIMIT="${GUARDEX_OPEN_PR_LOOKUP_LIMIT:-200}"
declare -A OPEN_PR_BRANCHES=()
LANE_PR_LOOKUP_LOADED=0
LANE_PR_LOOKUP_UNAVAILABLE=0
declare -A LANE_PR_STATES=()
declare -A LANE_PR_BASES=()
declare -A LANE_PR_HEAD_SHAS=()
WORKTREE_ROOT_RELS=(
  ".omx/agent-worktrees"
  ".omx/.tmp-worktrees"
  ".omc/agent-worktrees"
  ".omc/.tmp-worktrees"
)

run_lifecycle_hook() {
  local event="$1" worktree="$2" branch="$3"
  local args=(worktree hook "$event" --source "$repo_root" --worktree "$worktree")
  [[ -z "$branch" ]] || args+=(--branch "$branch")
  if [[ -n "${GUARDEX_CLI_ENTRY:-}" ]]; then
    "${GUARDEX_NODE_BIN:-node}" "$GUARDEX_CLI_ENTRY" "${args[@]}"
  elif command -v gx >/dev/null 2>&1; then
    gx "${args[@]}"
  else
    echo "[agent-worktree-prune] Lifecycle runner unavailable; preserving worktree." >&2
    return 1
  fi
}

if [[ -n "$BASE_BRANCH" ]]; then
  BASE_BRANCH_EXPLICIT=1
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      BASE_BRANCH="${2:-}"
      BASE_BRANCH_EXPLICIT=1
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --force-dirty)
      FORCE_DIRTY=1
      shift
      ;;
    --delete-branches)
      DELETE_BRANCHES=1
      shift
      ;;
    --delete-remote-branches)
      DELETE_REMOTE_BRANCHES=1
      shift
      ;;
    --only-dirty-worktrees)
      ONLY_DIRTY_WORKTREES=1
      shift
      ;;
    --keep-clean-unmerged)
      KEEP_CLEAN_UNMERGED=1
      shift
      ;;
    --include-clean-linked-worktrees)
      INCLUDE_CLEAN_LINKED_WORKTREES=1
      shift
      ;;
    --include-merged-linked-worktrees)
      INCLUDE_MERGED_LINKED_WORKTREES=1
      shift
      ;;
    --include-pr-merged)
      INCLUDE_PR_MERGED=1
      shift
      ;;
    --preserve-open-prs)
      PRESERVE_OPEN_PRS=1
      shift
      ;;
    --prune-stale-lanes)
      PRUNE_STALE_LANES=1
      shift
      ;;
    --branch)
      TARGET_BRANCH="${2:-}"
      shift 2
      ;;
    --idle-minutes)
      IDLE_MINUTES="${2:-}"
      shift 2
      ;;
    --max-branches)
      MAX_BRANCHES="${2:-}"
      MAX_BRANCHES_EXPLICIT=1
      shift 2
      ;;
    *)
      echo "[agent-worktree-prune] Unknown argument: $1" >&2
      echo "Usage: $0 [--base <branch>] [--dry-run] [--force-dirty] [--delete-branches] [--delete-remote-branches] [--only-dirty-worktrees] [--keep-clean-unmerged] [--include-clean-linked-worktrees] [--include-merged-linked-worktrees] [--include-pr-merged] [--preserve-open-prs] [--prune-stale-lanes] [--branch <agent/...>] [--idle-minutes <minutes>] [--max-branches <count>]" >&2
      exit 1
      ;;
  esac
done

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "[agent-worktree-prune] Not inside a git repository." >&2
  exit 1
fi

repo_root="$(git rev-parse --show-toplevel)"
current_pwd="${GUARDEX_PRUNE_ACTIVE_CWD:-$(pwd -P)}"
if [[ -d "$current_pwd" ]]; then
  current_pwd="$(cd "$current_pwd" && pwd -P)"
else
  current_pwd=""
fi
repo_common_dir="$(
  git -C "$repo_root" rev-parse --git-common-dir \
    | awk -v root="$repo_root" '{ if ($0 ~ /^\//) { print $0 } else { print root "/" $0 } }'
)"
repo_common_dir="$(cd "$repo_common_dir" && pwd -P)"

resolve_worktree_root_rel_for_entry() {
  local entry="$1"
  case "$entry" in
    */.omc/.tmp-worktrees/*)
      printf '%s' '.omc/.tmp-worktrees'
      ;;
    */.omc/agent-worktrees/*)
      printf '%s' '.omc/agent-worktrees'
      ;;
    */.omx/.tmp-worktrees/*)
      printf '%s' '.omx/.tmp-worktrees'
      ;;
    *)
      printf '%s' '.omx/agent-worktrees'
      ;;
  esac
}

is_managed_worktree_path() {
  local entry="$1"
  local rel root
  for rel in "${WORKTREE_ROOT_RELS[@]}"; do
    root="${repo_root}/${rel}"
    if [[ "$entry" == "${root}"/* ]]; then
      return 0
    fi
  done
  return 1
}

is_temporary_worktree_path() {
  local entry="$1"
  local name
  name="$(basename "$entry")"
  [[ "$name" == __agent_integrate-* || "$name" == __source-probe-* ]]
}

load_merged_pr_branches() {
  if [[ "$INCLUDE_PR_MERGED" -ne 1 ]]; then
    return 1
  fi
  if [[ "$PR_MERGED_LOOKUP_DISABLED" -eq 1 ]]; then
    return 1
  fi
  if [[ "$PR_MERGED_LOOKUP_LOADED" -eq 1 ]]; then
    # Loaded but truncated is still "loaded" for the bulk-lookup; callers that
    # need a definitive answer for a specific branch use the per-branch fallback
    # via branch_has_merged_pr_checked().
    return 0
  fi
  if ! command -v "$GH_BIN" >/dev/null 2>&1; then
    PR_MERGED_LOOKUP_DISABLED=1
    return 1
  fi

  # Name -> space-separated merged PR head SHAs. The SHA is what makes the
  # name match safe: a reused branch name, or commits pushed after the PR
  # merged, must not read as "merged" (see branch_has_merged_pr).
  #
  # Limit is configurable (GUARDEX_MERGED_PR_LOOKUP_LIMIT, default 500).
  # When the result count hits the limit the lookup may be incomplete, so we
  # set PR_MERGED_LOOKUP_TRUNCATED=1 and fall back to a per-branch probe in
  # branch_has_merged_pr() — fail closed: a branch not in the truncated set is
  # only treated as "not merged" after the per-branch check confirms it.
  local merged_branches=""
  merged_branches="$(
    "$GH_BIN" pr list --state merged --base "$BASE_BRANCH" \
      --limit "$MERGED_PR_LOOKUP_LIMIT" \
      --json headRefName,headRefOid \
      --jq '.[] | "\(.headRefName) \(.headRefOid)"' 2>/dev/null || true
  )"
  local row_count=0
  if [[ -n "$merged_branches" ]]; then
    local merged_branch merged_oid
    while IFS=' ' read -r merged_branch merged_oid; do
      [[ -z "$merged_branch" || -z "$merged_oid" ]] && continue
      MERGED_PR_BRANCHES["$merged_branch"]="${MERGED_PR_BRANCHES[$merged_branch]:-} ${merged_oid}"
      row_count=$((row_count + 1))
    done <<< "$merged_branches"
  fi
  if (( row_count >= MERGED_PR_LOOKUP_LIMIT )); then
    PR_MERGED_LOOKUP_TRUNCATED=1
  fi
  PR_MERGED_LOOKUP_LOADED=1
  return 0
}

# The whole merged history, once per run. Unusable when gh fails or the list is
# itself truncated; callers then keep probing branch by branch.
load_full_merged_pr_list() {
  if [[ "$MERGED_PR_FULL_LOADED" -eq 1 ]]; then
    [[ "$MERGED_PR_FULL_USABLE" -eq 1 ]]
    return
  fi
  MERGED_PR_FULL_LOADED=1
  local rows="" full_branch full_oid row_count=0
  rows="$(
    "$GH_BIN" pr list --state merged --base "$BASE_BRANCH" \
      --limit "$MERGED_PR_FULL_LOOKUP_LIMIT" \
      --json headRefName,headRefOid \
      --jq '.[] | "\(.headRefName) \(.headRefOid)"' 2>/dev/null
  )" || return 1
  while IFS=' ' read -r full_branch full_oid; do
    [[ -z "$full_branch" || -z "$full_oid" ]] && continue
    MERGED_PR_FULL_BRANCHES["$full_branch"]+=" ${full_oid}"
    row_count=$((row_count + 1))
  done <<< "$rows"
  (( row_count < MERGED_PR_FULL_LOOKUP_LIMIT )) || return 1
  MERGED_PR_FULL_USABLE=1
}

# Per-branch fallback for merged-PR detection, used when the bulk lookup was
# truncated (PR_MERGED_LOOKUP_TRUNCATED=1).  Caches each result so a branch
# is never queried twice in one run.
#
# Returns 0 when the branch has a confirmed merged PR; 1 otherwise.
# Never fail-open: a gh failure is treated as "not confirmed merged".
_load_merged_pr_branch_fallback() {
  local branch="$1"
  if [[ -n "${MERGED_PR_BRANCH_FALLBACK_CACHE[$branch]+set}" ]]; then
    [[ "${MERGED_PR_BRANCH_FALLBACK_CACHE[$branch]}" == "1" ]]
    return
  fi
  local result=""
  MERGED_PR_PROBES=$((MERGED_PR_PROBES + 1))
  if (( MERGED_PR_PROBES > MERGED_PR_PROBE_LIMIT )) && load_full_merged_pr_list; then
    # The same newest five heads the per-branch query would have returned.
    local full_oids=() full_oid
    read -ra full_oids <<< "${MERGED_PR_FULL_BRANCHES[$branch]:-}"
    for full_oid in "${full_oids[@]:0:5}"; do
      result+="${branch} ${full_oid}"$'\n'
    done
  else
    result="$(
      "$GH_BIN" pr list --state merged --head "$branch" --base "$BASE_BRANCH" \
        --limit 5 --json headRefName,headRefOid \
        --jq '.[] | "\(.headRefName) \(.headRefOid)"' 2>/dev/null || true
    )"
  fi
  if [[ -n "$result" ]]; then
    local fb_branch fb_oid
    while IFS=' ' read -r fb_branch fb_oid; do
      [[ -z "$fb_branch" || -z "$fb_oid" ]] && continue
      MERGED_PR_BRANCHES["$fb_branch"]="${MERGED_PR_BRANCHES[$fb_branch]:-} ${fb_oid}"
    done <<< "$result"
    MERGED_PR_BRANCH_FALLBACK_CACHE["$branch"]="1"
    return 0
  fi
  MERGED_PR_BRANCH_FALLBACK_CACHE["$branch"]="0"
  return 1
}

# One `gh pr list` for every open PR instead of one per branch. The merged
# lookup above has always worked this way; the open-PR probe did not, so an
# unattended cleanup paid a forge round-trip per candidate lane — ~30 s on a
# repo with a couple of dozen agent worktrees, which is time a `git pull` spent
# waiting because post-merge cleanup runs inline.
#
# The set is only trusted when it is COMPLETE. `gh pr list` silently caps at
# --limit, and a truncated set would read as "this branch has no open PR" for
# every lane past the cap — i.e. it would DELETE lanes that still have a PR.
# The per-branch probe cannot make that mistake, so on truncation (or any
# failure) the caller falls back to it and the fail-closed contract holds.
load_open_pr_lookup() {
  if [[ "$OPEN_PR_LOOKUP_LOADED" -eq 1 ]]; then
    return 0
  fi
  # A truncated or failed bulk list stays unusable for the rest of this run;
  # without this, every caller re-ran the full `gh pr list` (one per worktree).
  if [[ "$OPEN_PR_LOOKUP_TRUNCATED" -eq 1 || "${OPEN_PR_LOOKUP_FAILED:-0}" -eq 1 ]]; then
    return 1
  fi
  if ! command -v "$GH_BIN" >/dev/null 2>&1; then
    return 1
  fi
  local open_branches=""
  if ! open_branches="$(
    "$GH_BIN" pr list --state open --limit "$OPEN_PR_LOOKUP_LIMIT" --json headRefName --jq '.[].headRefName' 2>/dev/null
  )"; then
    OPEN_PR_LOOKUP_FAILED=1
    return 1
  fi
  local count=0
  if [[ -n "$open_branches" ]]; then
    while IFS= read -r open_branch; do
      [[ -z "$open_branch" ]] && continue
      OPEN_PR_BRANCHES["$open_branch"]=1
      count=$((count + 1))
    done <<< "$open_branches"
  fi
  if (( count >= OPEN_PR_LOOKUP_LIMIT )); then
    OPEN_PR_LOOKUP_TRUNCATED=1
    return 1
  fi
  OPEN_PR_LOOKUP_LOADED=1
  return 0
}

branch_has_merged_pr() {
  local branch="$1"
  if [[ "$INCLUDE_PR_MERGED" -ne 1 ]]; then
    return 1
  fi
  load_merged_pr_branches || return 1
  local merged_oids="${MERGED_PR_BRANCHES[$branch]:-}"
  # When the bulk lookup was truncated and this branch was not in the result,
  # fall back to a per-branch query rather than treating "not in truncated set"
  # as "not merged" (which would be fail-open and potentially delete live work).
  if [[ -z "$merged_oids" && "$PR_MERGED_LOOKUP_TRUNCATED" -eq 1 ]]; then
    _load_merged_pr_branch_fallback "$branch" || return 1
    merged_oids="${MERGED_PR_BRANCHES[$branch]:-}"
  fi
  [[ -n "$merged_oids" ]] || return 1
  # Merged only if every tip we can see — the local branch AND origin's —
  # IS a merged PR's head or is contained in one. Anything newer (commits
  # pushed after the merge, locally or to origin; a reused name) is unmerged
  # work — fail closed. A PR head we do not have locally cannot prove
  # containment, so only the exact-SHA match applies then.
  local tips=() ref resolved
  for ref in "refs/heads/${branch}" "refs/remotes/origin/${branch}"; do
    resolved="$(git -C "$repo_root" rev-parse --verify --quiet "${ref}^{commit}" 2>/dev/null || true)"
    [[ -n "$resolved" ]] && tips+=("$resolved")
  done
  [[ ${#tips[@]} -gt 0 ]] || return 1
  local tip oid contained
  local oids_arr=()
  read -ra oids_arr <<< "${merged_oids//$'\n'/ }"
  for tip in "${tips[@]}"; do
    contained=0
    for oid in "${oids_arr[@]}"; do
      [[ "$oid" =~ ^[0-9a-f]{40}$ ]] || continue
      if [[ "$tip" == "$oid" ]] || git -C "$repo_root" merge-base --is-ancestor "$tip" "$oid" >/dev/null 2>&1; then
        contained=1
        break
      fi
    done
    [[ "$contained" -eq 1 ]] || return 1
  done
  return 0
}

load_lane_pr_metadata() {
  if [[ "$LANE_PR_LOOKUP_LOADED" -eq 1 ]]; then
    [[ "$LANE_PR_LOOKUP_UNAVAILABLE" -eq 0 ]]
    return
  fi
  LANE_PR_LOOKUP_LOADED=1
  if ! command -v "$GH_BIN" >/dev/null 2>&1; then
    LANE_PR_LOOKUP_UNAVAILABLE=1
    return 1
  fi

  local rows=""
  if ! rows="$(
    cd "$repo_root" &&
      "$GH_BIN" api --paginate 'repos/{owner}/{repo}/pulls?state=all&per_page=100' \
        --jq '.[] | [.head.ref, .head.sha, (.head.repo.full_name // "-"), .base.ref, (if .merged_at then "MERGED" else (.state | ascii_upcase) end), .base.repo.full_name] | @tsv' 2>/dev/null
  )"; then
    LANE_PR_LOOKUP_UNAVAILABLE=1
    return 1
  fi

  local head=""
  local head_sha=""
  local head_repo=""
  local base=""
  local state=""
  local base_repo=""
  local local_tip=""
  local existing=""
  while IFS=$'\t' read -r head head_sha head_repo base state base_repo; do
    [[ "$head" == agent/* || "$head" == work/* ]] || continue
    local_tip="$(git -C "$repo_root" rev-parse --verify "refs/heads/${head}^{commit}" 2>/dev/null || true)"
    existing="${LANE_PR_STATES[$head]:-}"
    if [[ "$state" == "OPEN" ]]; then
      LANE_PR_STATES["$head"]="$state"
      LANE_PR_BASES["$head"]="$base"
      LANE_PR_HEAD_SHAS["$head"]="$head_sha"
    elif [[ -n "$local_tip" && "$head_sha" == "$local_tip" && "${head_repo,,}" == "${base_repo,,}" && -z "$existing" ]]; then
      LANE_PR_STATES["$head"]="$state"
      LANE_PR_BASES["$head"]="$base"
      LANE_PR_HEAD_SHAS["$head"]="$head_sha"
    fi
  done <<< "$rows"
  return 0
}

lane_pr_state() {
  local branch="$1"
  load_lane_pr_metadata || return 1
  printf '%s' "${LANE_PR_STATES[$branch]:-}"
}

lane_pr_base() {
  local branch="$1"
  load_lane_pr_metadata || return 1
  printf '%s' "${LANE_PR_BASES[$branch]:-}"
}

classified_merged_pr_head() {
  local branch="$1"
  load_lane_pr_metadata || return 1
  [[ "${LANE_PR_STATES[$branch]:-}" == "MERGED" ]] || return 1
  local classified_head="${LANE_PR_HEAD_SHAS[$branch]:-}"
  [[ -n "$classified_head" ]] || return 1
  printf '%s' "$classified_head"
}

closed_pr_has_remote_recovery() {
  local branch="$1"
  load_lane_pr_metadata || return 1
  [[ "${LANE_PR_STATES[$branch]:-}" == "CLOSED" ]] || return 1
  local classified_head="${LANE_PR_HEAD_SHAS[$branch]:-}"
  local remote_head=""
  [[ -n "$classified_head" ]] || return 1
  remote_head="$(git -C "$repo_root" ls-remote --heads origin "refs/heads/${branch}" 2>/dev/null | awk 'NR == 1 { print $1 }')"
  [[ "$remote_head" == "$classified_head" ]]
}

# Open-PR state for a non-agent linked worktree's branch, independent of
# --preserve-open-prs: 0 = has an open PR, 1 = none, 2 = unknown (fail closed).
# Uses the bulk list when complete, else one cached per-branch probe.
declare -A LINKED_OPEN_PR_CACHE=()
linked_branch_open_pr_state() {
  local branch="$1" cached="${LINKED_OPEN_PR_CACHE[$1]:-}" head=""
  if [[ -n "$cached" ]]; then
    return "$cached"
  fi
  local state=2
  if ! command -v "$GH_BIN" >/dev/null 2>&1; then
    state=2
  elif load_open_pr_lookup; then
    if [[ -n "${OPEN_PR_BRANCHES[$branch]:-}" ]]; then state=0; else state=1; fi
  elif head="$("$GH_BIN" pr list --state open --head "$branch" --limit 1 --json headRefName --jq '.[0].headRefName // ""' 2>/dev/null)"; then
    if [[ -n "$head" ]]; then state=0; else state=1; fi
  fi
  LINKED_OPEN_PR_CACHE["$branch"]="$state"
  return "$state"
}

should_preserve_open_pr_branch() {
  local branch="$1"
  local open_branch=""
  if [[ "$PRESERVE_OPEN_PRS" -ne 1 ]]; then
    return 1
  fi
  OPEN_PR_LOOKUP_UNAVAILABLE=0
  if [[ "$PRUNE_STALE_LANES" -eq 1 ]]; then
    if ! load_lane_pr_metadata; then
      OPEN_PR_LOOKUP_UNAVAILABLE=1
      return 0
    fi
    [[ "${LANE_PR_STATES[$branch]:-}" == "OPEN" ]]
    return
  fi
  # This flag is used by unattended cleanup. If GitHub cannot prove the lane
  # has no open PR, fail closed and preserve it; a later doctor run can retry.
  if ! command -v "$GH_BIN" >/dev/null 2>&1; then
    OPEN_PR_LOOKUP_UNAVAILABLE=1
    return 0
  fi
  # One batched list answers every lane. Only when it is unusable — gh failed,
  # or the list hit --limit and may be missing branches — do we fall through to
  # the per-branch probe below.
  if load_open_pr_lookup; then
    [[ -n "${OPEN_PR_BRANCHES[$branch]:-}" ]]
    return
  fi
  if ! open_branch="$(
    "$GH_BIN" pr list --state open --head "$branch" --limit 1 --json headRefName --jq '.[0].headRefName // ""' 2>/dev/null
  )"; then
    OPEN_PR_LOOKUP_UNAVAILABLE=1
    return 0
  fi
  [[ -n "$open_branch" ]]
}

stale_lane_removal_reason() {
  local branch="$1"
  [[ "$PRUNE_STALE_LANES" -eq 1 ]] || return 1
  load_lane_pr_metadata || return 1
  local state="${LANE_PR_STATES[$branch]:-}"
  local base="${LANE_PR_BASES[$branch]:-unknown}"
  case "$state" in
    MERGED)
      printf 'merged-pr:%s' "$base"
      ;;
    CLOSED)
      printf 'closed-pr:%s' "$base"
      ;;
    "")
      printf 'stale-no-pr-worktree'
      ;;
    *)
      return 1
      ;;
  esac
}

if [[ "$BASE_BRANCH_EXPLICIT" -eq 1 && -z "$BASE_BRANCH" ]]; then
  echo "[agent-worktree-prune] --base requires a non-empty branch name." >&2
  exit 1
fi

if [[ -n "$TARGET_BRANCH" && "$TARGET_BRANCH" != agent/* ]]; then
  echo "[agent-worktree-prune] --branch must reference an agent/* branch: ${TARGET_BRANCH}" >&2
  exit 1
fi

if [[ ! "$IDLE_MINUTES" =~ ^[0-9]+$ ]]; then
  echo "[agent-worktree-prune] --idle-minutes must be an integer >= 0." >&2
  exit 1
fi

if [[ "$MAX_BRANCHES_EXPLICIT" -eq 1 ]] && { [[ ! "$MAX_BRANCHES" =~ ^[0-9]+$ ]] || [[ "$MAX_BRANCHES" -lt 1 ]]; }; then
  echo "[agent-worktree-prune] --max-branches must be an integer >= 1." >&2
  exit 1
fi

if [[ -n "$NOW_EPOCH_RAW" && ! "$NOW_EPOCH_RAW" =~ ^[0-9]+$ ]]; then
  echo "[agent-worktree-prune] GUARDEX_PRUNE_NOW_EPOCH must be a unix timestamp integer." >&2
  exit 1
fi

if [[ "$BASE_BRANCH_EXPLICIT" -eq 0 ]]; then
  BASE_BRANCH="$(resolve_base_branch "$repo_root")"
fi

if [[ -z "$BASE_BRANCH" ]]; then
  echo "[agent-worktree-prune] Unable to infer base branch. Pass --base <branch>." >&2
  exit 1
fi

if ! git -C "$repo_root" show-ref --verify --quiet "refs/heads/${BASE_BRANCH}"; then
  # An inferred base (repo config, origin/HEAD, remote-only candidate) can name a branch with
  # no local ref. Fall back to a local main/master; an explicit --base stays strict.
  base_fallback=""
  if [[ "$BASE_BRANCH_EXPLICIT" -eq 0 ]]; then
    for base_candidate in main master; do
      if git -C "$repo_root" show-ref --verify --quiet "refs/heads/${base_candidate}"; then
        base_fallback="$base_candidate"
        break
      fi
    done
  fi
  if [[ -n "$base_fallback" ]]; then
    echo "[agent-worktree-prune] Base branch '${BASE_BRANCH}' has no local branch; using '${base_fallback}'." >&2
    BASE_BRANCH="$base_fallback"
  elif [[ "$BASE_BRANCH_EXPLICIT" -eq 0 && "${GUARDEX_PRUNE_DISCOVER:-0}" == 1 ]]; then
    # Machine-wide sweep: a repo without a local base has nothing we can judge as merged.
    echo "[agent-worktree-prune] Skipping repo: base branch '${BASE_BRANCH}' has no local branch (pass --base to clean it)."
    exit 0
  else
    echo "[agent-worktree-prune] Base branch not found: ${BASE_BRANCH}" >&2
    exit 1
  fi
fi

IDLE_SECONDS=$((IDLE_MINUTES * 60))
if [[ -n "$NOW_EPOCH_RAW" ]]; then
  NOW_EPOCH="$NOW_EPOCH_RAW"
else
  NOW_EPOCH="$(date +%s)"
fi

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[agent-worktree-prune] [dry-run] $*"
    return 0
  fi
  "$@"
}

delete_local_branch() {
  local branch="$1"
  local mode="$2"
  local expected_head="${3:-}"
  if [[ "$mode" == "force" ]]; then
    [[ -n "$expected_head" ]] || return 1
    run_cmd git -C "$repo_root" update-ref -d "refs/heads/${branch}" "$expected_head"
    return
  fi
  run_cmd git -C "$repo_root" branch -d "$branch"
}

load_worktree_branches() {
  if [[ "$WORKTREE_BRANCHES_LOADED" -eq 1 ]]; then
    return 0
  fi
  WORKTREE_BRANCHES=()
  local line=""
  while IFS= read -r line; do
    [[ "$line" == branch\ refs/heads/* ]] || continue
    WORKTREE_BRANCHES["${line#branch refs/heads/}"]=1
  done < <(git -C "$repo_root" worktree list --porcelain 2>/dev/null || true)
  WORKTREE_BRANCHES_LOADED=1
  return 0
}

invalidate_worktree_branches() {
  WORKTREE_BRANCHES_LOADED=0
}

branch_has_worktree() {
  local branch="$1"
  load_worktree_branches
  [[ -n "${WORKTREE_BRANCHES[$branch]:-}" ]]
}

# The tip of a local branch, memoized. Empty (and cached as empty) when the
# branch does not exist, which is what the callers' `|| true` already treated
# as "no tip".
branch_tip() {
  local branch="$1"
  if [[ -n "${BRANCH_TIP_CACHE[$branch]+set}" ]]; then
    printf '%s' "${BRANCH_TIP_CACHE[$branch]}"
    return 0
  fi
  local tip=""
  tip="$(git -C "$repo_root" rev-parse --verify "refs/heads/${branch}^{commit}" 2>/dev/null || true)"
  BRANCH_TIP_CACHE["$branch"]="$tip"
  printf '%s' "$tip"
  return 0
}

invalidate_branch_tip() {
  unset "BRANCH_TIP_CACHE[$1]" 2>/dev/null || true
}

# Globs treated as agent state, not real work. Worktrees whose only "dirty"
# content matches these are considered clean for prune purposes. Mirrors the
# auto-transfer + auto-resolve allowlist from PRs #546/#547 (state-file globs
# never carry authoritative content out of an agent branch).
WORKTREE_STATE_EXCLUDE_GLOBS_DEFAULT='.omc/**:.omx/state/**:.dev-ports.json:apps/logs/**:.codex/settings.local.json:.claude/settings.local.json:.codex/state/**:.claude/state/**:.claude/hooks/state/**:.codex/hooks/state/**:.codegraph/**'
WORKTREE_STATE_EXCLUDE_GLOBS_RAW="${GUARDEX_PRUNE_STATE_EXCLUDE_GLOBS-$WORKTREE_STATE_EXCLUDE_GLOBS_DEFAULT}"

build_state_exclude_pathspec_args() {
  # Emit one ':(exclude,glob)<pat>' arg per non-empty pattern.
  if [[ -z "$WORKTREE_STATE_EXCLUDE_GLOBS_RAW" ]]; then
    return 0
  fi
  local -a globs=()
  IFS=':' read -ra globs <<< "$WORKTREE_STATE_EXCLUDE_GLOBS_RAW"
  local pattern
  for pattern in "${globs[@]}"; do
    [[ -z "$pattern" ]] && continue
    printf '%s\0' ":(exclude,glob)${pattern}"
  done
}

# Capture the state-exclude pathspecs once; reused by is_clean_worktree and
# the dirt-summary logger below.
STATE_EXCLUDE_PATHSPEC_ARGS=()
while IFS= read -r -d '' arg; do
  STATE_EXCLUDE_PATHSPEC_ARGS+=("$arg")
done < <(build_state_exclude_pathspec_args)

is_clean_worktree() {
  local wt="$1"
  git -C "$wt" diff --quiet -- . "${STATE_EXCLUDE_PATHSPEC_ARGS[@]}" \
    && git -C "$wt" diff --cached --quiet -- . "${STATE_EXCLUDE_PATHSPEC_ARGS[@]}" \
    && [[ -z "$(git -C "$wt" ls-files --others --exclude-standard -- . "${STATE_EXCLUDE_PATHSPEC_ARGS[@]}")" ]]
}

# Directories / patterns whose .gitignore-excluded presence is safe to discard.
# Addable via GUARDEX_PRUNE_DISPOSABLE_IGNORED (space-separated, appended).
# Matched against the FIRST path component only: generic names (build, out,
# target, dist, ...) also name real directories that can hold secrets deeper in
# a tree (config/out/secrets.json), so they are trusted only at the top.
PRUNE_DISPOSABLE_IGNORED_DEFAULT=(
  node_modules dist dist-server build out .next .nuxt .turbo .cache
  .parcel-cache .vite coverage target .venv venv __pycache__ .pytest_cache
  .mypy_cache .codegraph .omc .omx
)
# Matched at ANY depth: names only build tools produce, so a monorepo's
# apps/web/.next or packages/x/node_modules is disposable too.
PRUNE_DISPOSABLE_IGNORED_ANY_DEPTH=(
  node_modules .next .nuxt .turbo .parcel-cache .vite dist-server
  __pycache__ .pytest_cache .mypy_cache
)
# Generic build-output names that are disposable below the top level too, but
# ONLY directly inside a directory with a tracked package.json — a workspace
# package's own build output (web/dist, packages/cli/dist). Field 2026-11-18: a
# pnpm workspace kept 35 merged worktrees forever because web/dist/ counted as
# precious, and the disk filled up. Only names that mean build output and
# nothing else: `out` and `build` are left out on purpose, because a package
# can keep exports or script results there (api/out/db-snapshot.json), and
# config/out/secrets.json stays precious either way (no package.json beside it).
PRUNE_DISPOSABLE_PACKAGE_OUTPUT=(dist coverage .cache)
# A top-level .vercel/ is disposable only while it holds nothing but what the
# Vercel CLI regenerates; anything else in it (an env file pulled with
# --filename .vercel/...) keeps the worktree.
PRUNE_VERCEL_REGENERABLE=(output project.json README.txt cache)
PRUNE_DISPOSABLE_IGNORED=("${PRUNE_DISPOSABLE_IGNORED_DEFAULT[@]}")
if [[ -n "${GUARDEX_PRUNE_DISPOSABLE_IGNORED:-}" ]]; then
  read -ra _extra_disposable <<< "$GUARDEX_PRUNE_DISPOSABLE_IGNORED"
  PRUNE_DISPOSABLE_IGNORED+=("${_extra_disposable[@]}")
fi

# Returns 0 and prints offending paths (up to 5) when the worktree has
# .gitignore-excluded files that are NOT under a disposable directory and are
# NOT matched by the existing STATE_EXCLUDE_PATHSPEC globs or *.log/.DS_Store.
# Returns 1 when all ignored content is disposable.
worktree_has_precious_ignored_files() {
  local wt="$1"
  local ignored_paths=""
  ignored_paths="$(
    git -C "$wt" ls-files --others --ignored --exclude-standard \
      --directory --no-empty-directory 2>/dev/null || true
  )"
  [[ -n "$ignored_paths" ]] || return 1

  local -a offenders=()
  local entry clean
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    # Strip trailing slash from directory entries.
    clean="${entry%/}"

    # Disposable dirs: any listed name as the first component, or a
    # build-tool-only name at any depth (apps/web/.next).
    local disposable=0
    local d part
    local -a parts=()
    IFS='/' read -ra parts <<< "$clean"
    for d in "${PRUNE_DISPOSABLE_IGNORED[@]}"; do
      if [[ "${parts[0]}" == "$d" ]]; then
        disposable=1
        break
      fi
    done
    if [[ "$disposable" -eq 0 ]]; then
      for part in "${parts[@]}"; do
        for d in "${PRUNE_DISPOSABLE_IGNORED_ANY_DEPTH[@]}"; do
          if [[ "$part" == "$d" ]]; then
            disposable=1
            break 2
          fi
        done
      done
    fi
    if [[ "$disposable" -eq 0 && "$clean" == ".vercel" && -d "${wt}/.vercel" ]]; then
      disposable=1
      local vercel_entry vercel_ok
      while IFS= read -r vercel_entry; do
        [[ -n "$vercel_entry" ]] || continue
        vercel_ok=0
        for d in "${PRUNE_VERCEL_REGENERABLE[@]}"; do
          [[ "$vercel_entry" == "$d" ]] && { vercel_ok=1; break; }
        done
        [[ "$vercel_ok" -eq 1 ]] || { disposable=0; break; }
      done < <(ls -A "${wt}/.vercel" 2>/dev/null)
    fi
    if [[ "$disposable" -eq 0 && "${#parts[@]}" -ge 2 ]]; then
      # A package's own build output: <pkg>/dist where <pkg>/package.json is tracked.
      local i parent
      for (( i = 1; i < ${#parts[@]}; i++ )); do
        for d in "${PRUNE_DISPOSABLE_PACKAGE_OUTPUT[@]}"; do
          if [[ "${parts[$i]}" == "$d" ]]; then
            parent="$(IFS=/; printf '%s' "${parts[*]:0:$i}")"
            if git -C "$wt" ls-files --error-unmatch -- "${parent}/package.json" >/dev/null 2>&1; then
              disposable=1
              break 2
            fi
          fi
        done
      done
    fi
    [[ "$disposable" -eq 1 ]] && continue

    # Check generated files: logs, .DS_Store, TypeScript build info, Next's
    # generated type stub.
    case "${clean##*/}" in
      *.log|.DS_Store|*.tsbuildinfo|next-env.d.ts) continue ;;
    esac

    # Check the existing STATE_EXCLUDE_PATHSPEC globs (simple prefix match).
    local globs_raw="${WORKTREE_STATE_EXCLUDE_GLOBS_RAW:-}"
    if [[ -n "$globs_raw" ]]; then
      local glob matched_state=0
      local -a globs_arr=()
      IFS=':' read -ra globs_arr <<< "$globs_raw"
      for glob in "${globs_arr[@]}"; do
        [[ -z "$glob" ]] && continue
        # Strip leading ** or ./ for a simple prefix match.
        local bare_glob="${glob#\*\*/}"
        bare_glob="${bare_glob#./}"
        if [[ "$clean" == $bare_glob || "$clean" == ${bare_glob%%\**}* || "$clean/" == ${bare_glob%%\**}* ]]; then
          matched_state=1
          break
        fi
      done
      [[ "$matched_state" -eq 1 ]] && continue
    fi

    offenders+=("$entry")
    [[ "${#offenders[@]}" -ge 5 ]] && break
  done <<< "$ignored_paths"

  if [[ "${#offenders[@]}" -gt 0 ]]; then
    local o
    for o in "${offenders[@]}"; do
      printf '%s\n' "$o"
    done
    return 0
  fi
  return 1
}

# --force-dirty is an explicit operator override ("Allow cleanup of dirty
# worktrees"); no automated caller passes it. It therefore applies to every
# removal reason, but the uncommitted files it is about to destroy are always
# printed first (warn_force_dirty_removal) so the loss is never silent.
# It does NOT override the precious-ignored-files guard below.
warn_force_dirty_removal() {
  local wt="$1" reason="$2"
  echo "[agent-worktree-prune] WARNING: --force-dirty removes a dirty worktree (${reason}); these uncommitted changes will be lost: ${wt}" >&2
  summarize_worktree_dirt "$wt" >&2
}

# Returns a short, human-readable summary of why a worktree is considered dirty:
# up to 3 modified-tracked paths + up to 3 untracked paths + a "(+N more)" tail.
# Used to surface actionable context next to "Skipping dirty worktree" log lines
# (previously gave no clue what was actually dirty).
summarize_worktree_dirt() {
  local wt="$1"
  local modified_paths untracked_paths
  modified_paths="$(git -C "$wt" diff --name-only --diff-filter=AMDR -- . "${STATE_EXCLUDE_PATHSPEC_ARGS[@]}" 2>/dev/null | head -3 || true)"
  local modified_count
  modified_count="$(git -C "$wt" diff --name-only --diff-filter=AMDR -- . "${STATE_EXCLUDE_PATHSPEC_ARGS[@]}" 2>/dev/null | wc -l | tr -d ' ' || true)"
  untracked_paths="$(git -C "$wt" ls-files --others --exclude-standard -- . "${STATE_EXCLUDE_PATHSPEC_ARGS[@]}" 2>/dev/null | head -3 || true)"
  local untracked_count
  untracked_count="$(git -C "$wt" ls-files --others --exclude-standard -- . "${STATE_EXCLUDE_PATHSPEC_ARGS[@]}" 2>/dev/null | wc -l | tr -d ' ' || true)"

  if [[ -n "$modified_paths" ]]; then
    while IFS= read -r p; do
      [[ -n "$p" ]] && echo "    modified: ${p}"
    done <<< "$modified_paths"
    if [[ "$modified_count" -gt 3 ]]; then
      echo "    modified: (+$((modified_count - 3)) more)"
    fi
  fi
  if [[ -n "$untracked_paths" ]]; then
    while IFS= read -r p; do
      [[ -n "$p" ]] && echo "    untracked: ${p}"
    done <<< "$untracked_paths"
    if [[ "$untracked_count" -gt 3 ]]; then
      echo "    untracked: (+$((untracked_count - 3)) more)"
    fi
  fi
}

resolve_worktree_common_dir() {
  local wt="$1"
  local common_dir=""
  common_dir="$(git -C "$wt" rev-parse --git-common-dir 2>/dev/null || true)"
  if [[ -z "$common_dir" ]]; then
    return 1
  fi
  if [[ "$common_dir" == /* ]]; then
    common_dir="$(cd "$common_dir" 2>/dev/null && pwd -P || true)"
  else
    common_dir="$(cd "$wt/$common_dir" 2>/dev/null && pwd -P || true)"
  fi
  if [[ -z "$common_dir" ]]; then
    return 1
  fi
  printf '%s' "$common_dir"
}

select_unique_worktree_path() {
  local root="$1"
  local name="$2"
  local candidate="${root}/${name}"
  local suffix=2
  while [[ -e "$candidate" ]]; do
    candidate="${root}/${name}-${suffix}"
    suffix=$((suffix + 1))
  done
  printf '%s' "$candidate"
}

read_branch_activity_epoch() {
  local branch="$1"
  local wt="${2:-}"
  local activity_epoch=""
  local reflog_selector=""

  reflog_selector="$(
    git -C "$repo_root" reflog show --date=unix --format='%gd' -n 1 "refs/heads/${branch}" 2>/dev/null \
      | head -n 1 \
      | tr -d '[:space:]'
  )"
  activity_epoch="$(printf '%s' "$reflog_selector" | sed -n -E 's/.*@\{([0-9]+)([[:space:]]?[+-][0-9]{4})?\}$/\1/p')"
  if [[ -z "$activity_epoch" ]]; then
    activity_epoch="$(
      git -C "$repo_root" log -1 --format='%ct' "$branch" 2>/dev/null \
        | head -n 1 \
        | tr -d '[:space:]'
    )"
  fi

  if [[ -n "$wt" && -d "$wt" ]]; then
    local lock_file="${wt}/.omx/state/agent-file-locks.json"
    if [[ -f "$lock_file" ]]; then
      local lock_mtime=""
      lock_mtime="$(stat -c %Y "$lock_file" 2>/dev/null || stat -f %m "$lock_file" 2>/dev/null || true)"
      if [[ "$lock_mtime" =~ ^[0-9]+$ ]]; then
        if [[ -z "$activity_epoch" || "$lock_mtime" -gt "$activity_epoch" ]]; then
          activity_epoch="$lock_mtime"
        fi
      fi
    fi

    # Extend the activity epoch with the newest mtime of any non-disposable file
    # in the worktree.  A file actively written — e.g. an IDE scratch file, a
    # spec draft, a half-finished shell script — has no git record but IS a signal
    # that someone is working in this worktree.  Using `find -printf '%T@'` (GNU)
    # gives us the whole tree in one pass; on platforms without -printf the block
    # produces nothing and we fall through to the git-only epoch (safe degradation).
    #
    # Exclude .git and the PRUNE_DISPOSABLE_IGNORED dirs (node_modules, dist, …)
    # to keep the scan cheap and avoid false-recent signals from tooling writes.
    local _prune_find_args=( \( -name '.git' )
    local _d
    for _d in "${PRUNE_DISPOSABLE_IGNORED[@]}"; do
      _prune_find_args+=( -o -name "$_d" )
    done
    _prune_find_args+=( \) -prune -o -not -type d )
    local newest_file_mtime=""
    newest_file_mtime="$(
      find "$wt" -mindepth 1 -maxdepth 6 \
        "${_prune_find_args[@]}" \
        -printf '%T@\n' 2>/dev/null \
        | sort -rn | head -1 | cut -d. -f1 || true
    )"
    if [[ "$newest_file_mtime" =~ ^[0-9]+$ ]]; then
      if [[ -z "$activity_epoch" || "$newest_file_mtime" -gt "$activity_epoch" ]]; then
        activity_epoch="$newest_file_mtime"
      fi
    fi
  fi

  printf '%s' "$activity_epoch"
}

skipped_recent=0

# Every live cwd, newline-delimited, from the last /proc scan of this run.
LIVE_CWDS_SNAPSHOT=""

# With "snapshot" as $2 the /proc scan of an earlier call is reused: one scan per
# worktree was a large part of a sweep over hundreds of them. A stale answer may
# only keep a worktree — every removal is preceded by a call without it.
has_live_process_in_worktree() {
  local wt="$1"
  local reuse="${2:-}"
  local proc_cwd=""
  # Set to 1 when the process-lease probe explicitly confirmed no live process
  # (exit status 1 = "inactive"). When 0, an empty /proc scan is inconclusive
  # and must be treated as "possibly live" (fail closed).
  local lease_authoritative=0
  # GUARDEX_PROC_DIR overrides the /proc root for the outer liveness check.
  # Used by tests to inject a fake proc tree without affecting the in-mutex
  # Python re-check (proc_has_live_process), which always reads real /proc.
  local _proc_dir="${GUARDEX_PROC_DIR:-/proc}"

  if [[ -d "${repo_common_dir}/gx-process-leases" ]]; then
    local lease_probe="${GUARDEX_CLI_ENTRY:-}"
    [[ -n "$lease_probe" ]] || return 0
    lease_probe="$(dirname "$lease_probe")/../src/agents/process-lease.js"
    [[ -f "$lease_probe" ]] || return 0
    local lease_status=0
    "${GUARDEX_NODE_BIN:-node}" "$lease_probe" "$wt" || lease_status=$?
    # Unknown probes fail closed too; only explicit inactive (1) can continue.
    [[ "$lease_status" -eq 1 ]] || return 0
    lease_authoritative=1
  fi

  [[ -d "$_proc_dir" ]] || return 1

  local nl=$'\n'
  if [[ "$reuse" != "snapshot" || -z "$LIVE_CWDS_SNAPSHOT" ]]; then
    # ONE readlink for every process, not one per process. `readlink` takes many
    # operands and prints a line each, and this check only needs the SET of live
    # cwds — which pid owns one is never used.
    #
    # The old loop spawned a readlink per /proc entry. On a workstation with ~4000
    # processes that is ~4000 forks, and an `execve` count of a full post-merge
    # sweep was 6602 processes — 4074 of them this readlink — which is where the
    # ~30 s a `git pull` spent waiting on post-merge cleanup actually went. It was
    # never the forge: the same sweep makes 5 HTTPS calls.
    #
    # Unreadable entries (other users' processes) print nothing and are skipped,
    # exactly as the per-entry version's empty result was skipped.
    #
    # Not a multi-operand `readlink`: uutils coreutils (Ubuntu 26.04's default)
    # aborts at the FIRST unreadable operand — /proc/1/cwd for a non-root user —
    # and prints nothing, so every worktree looked process-free and was pruned
    # while in use. GNU find's -printf '%l' reads each link in one process and
    # skips unreadable entries.
    local live_cwds=""
    live_cwds="$(find "$_proc_dir" -mindepth 2 -maxdepth 2 -name cwd -printf '%l\n' 2>/dev/null || true)"
    if [[ -z "$live_cwds" ]]; then
      # No GNU find (-printf unsupported): one readlink per entry.
      local proc_entry=""
      for proc_entry in "${_proc_dir}"/[0-9]*; do
        proc_cwd="$(readlink "${proc_entry}/cwd" 2>/dev/null || true)"
        [[ -n "$proc_cwd" ]] && live_cwds+="${proc_cwd}"$'\n'
      done
    fi
    LIVE_CWDS_SNAPSHOT=""
    if [[ -n "$live_cwds" ]]; then
      live_cwds="${nl}${live_cwds%"$nl"}${nl}"
      LIVE_CWDS_SNAPSHOT="${live_cwds//" (deleted)${nl}"/${nl}}"
    fi
  fi
  if [[ -z "$LIVE_CWDS_SNAPSHOT" ]]; then
    # Empty result: either no processes exist or every /proc/*/cwd belongs to
    # another UID and is unreadable by the current user (multi-user / container
    # setups). An empty scan is inconclusive — it cannot prove absence of live
    # processes. Only trust "no live process" when the lease guard explicitly
    # confirmed inactivity; otherwise fail closed (assume possibly live).
    [[ "$lease_authoritative" -eq 1 ]] && return 1 || return 0
  fi
  [[ "$LIVE_CWDS_SNAPSHOT" == *"${nl}${wt}${nl}"* || "$LIVE_CWDS_SNAPSHOT" == *"${nl}${wt}/"* ]]
}

# ── Interrupted removals ─────────────────────────────────────────────────────
# `git worktree remove` deletes the worktree's .git entry first. If the process
# is killed after that (field 2026-11-18: an OOM killer hit the removal on a
# loaded machine), a half-deleted directory stays behind that no later cycle
# can judge any more, so it is kept forever. A marker written AFTER the worktree
# passed every safety check lets the next cycle finish exactly that removal.
PENDING_REMOVALS_DIR="${repo_common_dir}/guardex-pending-removals"

pending_removal_marker() {
  local key
  if command -v sha256sum >/dev/null 2>&1; then
    key="$(printf '%s' "$1" | sha256sum | cut -c1-40)"
  else
    key="$(printf '%s' "$1" | cksum | tr -c -d '0-9')"
  fi
  printf '%s/%s' "$PENDING_REMOVALS_DIR" "$key"
}

mark_pending_removal() {
  [[ "$DRY_RUN" -eq 1 ]] && return 0
  mkdir -p "$PENDING_REMOVALS_DIR" 2>/dev/null || return 0
  printf '%s\n' "$1" > "$(pending_removal_marker "$1")" 2>/dev/null || true
}

clear_pending_removal() {
  rm -f -- "$(pending_removal_marker "$1")" 2>/dev/null || true
}

# Finish removals a previous cycle started but did not complete. Only a
# directory that has already lost its .git entry is deleted, and only while no
# file in it is newer than the marker: an intact worktree (the removal never
# began, or the path was reused) and a leftover someone has written to since
# are both left alone.
finish_interrupted_removals() {
  [[ "$DRY_RUN" -eq 1 ]] && return 0
  [[ -d "$PENDING_REMOVALS_DIR" ]] || return 0
  local marker path finished=0
  for marker in "$PENDING_REMOVALS_DIR"/*; do
    [[ -f "$marker" ]] || continue
    path="$(head -n 1 "$marker" 2>/dev/null || true)"
    if [[ "$path" == /* && "$path" != "/" && "$path" != "$repo_root" && "$repo_root" != "$path"/* \
      && -d "$path" && ! -L "$path" && ! -e "${path}/.git" ]]; then
      # Someone kept working in the leftover (or put a new directory there):
      # a file written after the removal began is not ours to delete.
      if [[ -n "$(find "$path" -type f -newer "$marker" -print -quit 2>/dev/null)" ]]; then
        echo "[agent-worktree-prune] Warning: interrupted removal NOT finished, files changed since: ${path}" >&2
        rm -f -- "$marker" 2>/dev/null || true
        continue
      fi
      echo "[agent-worktree-prune] Finishing interrupted removal: ${path}"
      if ! rm -rf -- "$path" 2>/dev/null; then
        echo "[agent-worktree-prune] Warning: could not finish interrupted removal: ${path}" >&2
        continue
      fi
      finished=1
    fi
    rm -f -- "$marker" 2>/dev/null || true
  done
  if [[ "$finished" -eq 1 ]]; then
    git -C "$repo_root" worktree prune >/dev/null 2>&1 || true
  fi
  return 0
}

report_dry_run_storage() {
  [[ "$DRY_RUN" -eq 1 ]] || return 0
  local size kib estimate="unknown"
  if size="$(du -skx "$3" 2>/dev/null)" && read -r kib _ <<< "$size" && [[ "$kib" =~ ^[0-9]+$ ]]; then
    estimate="${kib} KiB"
  fi
  printf '[agent-worktree-prune] [dry-run] storage | %s | %s | %s | %s\n' "$1" "$estimate" "$2" "$3"
}

remove_worktree_with_lock_guard() {
  local worktree="$1"
  local remove_reason="$2"
  local branch="$3"
  local lock_file="${worktree}/.omx/state/agent-file-locks.json"
  local shared_lock="${repo_common_dir}/agent-file-locks.lock"

  if ! command -v python3 >/dev/null 2>&1; then
    echo "[agent-worktree-prune] Cannot safely lock active claims without python3: ${shared_lock}" >&2
    return 10
  fi

  python3 - "$shared_lock" "$lock_file" "$repo_root" "$worktree" "$remove_reason" "$branch" "$DRY_RUN" "$BASE_BRANCH" <<'PY'
import json
import os
import subprocess
import sys
from datetime import datetime

try:
    import fcntl
except ImportError:
    print('[agent-worktree-prune] OS file locking is unavailable; prune blocked', file=sys.stderr)
    raise SystemExit(10)


def proc_has_live_process(wt_path):
    """Return True when a live process has wt_path as its cwd, or when the
    result is inconclusive (all /proc/*/cwd entries were unreadable, meaning
    agent processes may belong to a different UID). Returns False only when
    at least one /proc entry was readable and none matched the worktree.
    Fails closed so that an unreadable /proc never silently authorises removal.
    """
    if not os.path.isdir('/proc'):
        return False  # Non-Linux: skip the re-check
    real_wt = os.path.realpath(wt_path)
    any_readable = False
    try:
        for entry in os.scandir('/proc'):
            if not entry.name.isdigit():
                continue
            try:
                cwd = os.readlink(entry.path + '/cwd')
                any_readable = True
                # Strip the " (deleted)" suffix that Linux appends after an
                # unlink, mirroring the shell function's handling.
                if cwd.endswith(' (deleted)'):
                    cwd = cwd[:-len(' (deleted)')]
                if cwd == real_wt or cwd.startswith(real_wt + '/'):
                    return True
            except (OSError, PermissionError):
                continue
    except OSError:
        return True  # Cannot read /proc at all — fail closed
    if not any_readable:
        # Every /proc/*/cwd was unreadable (other UIDs in a multi-user or
        # container setup). We cannot prove absence of live processes.
        return True  # fail closed
    return False


def claimed_before_worktree(entry, wt_path):
    """git writes <worktree>/.git once, when it creates the worktree."""
    try:
        claimed_at = datetime.fromisoformat(entry['claimed_at'].replace('Z', '+00:00'))
        return claimed_at.timestamp() < os.stat(os.path.join(wt_path, '.git')).st_mtime
    except (KeyError, AttributeError, ValueError, OverflowError, OSError):
        return False


shared_lock, lock_file, repo_root, worktree, remove_reason, branch, dry_run, base_branch = sys.argv[1:]
try:
    with open(shared_lock, 'a+', encoding='utf-8') as lock_handle:
        fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX)

        # An ignored child worktree can contain active or uncommitted work
        # even when the parent appears clean. Never recursively remove it.
        registered = subprocess.run(
            ['git', '-C', repo_root, 'worktree', 'list', '--porcelain', '-z'],
            stdout=subprocess.PIPE, check=True,
        )
        parent = os.path.realpath(worktree)
        for field in registered.stdout.split(b'\0'):
            if field.startswith(b'worktree '):
                child = os.path.realpath(os.fsdecode(field[len(b'worktree '):]))
                if child != parent and os.path.commonpath([parent, child]) == parent:
                    raise SystemExit(11)

        try:
            with open(lock_file, encoding='utf-8') as handle:
                state = json.load(handle)
        except FileNotFoundError:
            state = {'locks': {}}
        except (OSError, UnicodeError, json.JSONDecodeError):
            print(
                f'[agent-worktree-prune] Cannot safely inspect active locks: {lock_file}',
                file=sys.stderr,
            )
            raise SystemExit(10)

        locks = state.get('locks') if isinstance(state, dict) else None
        if not isinstance(locks, dict):
            print(
                f'[agent-worktree-prune] Cannot safely inspect active locks: {lock_file}',
                file=sys.stderr,
            )
            raise SystemExit(10)

        # Claims the base branch has, made before this worktree existed, came with
        # the checkout: every checkout of a repository that once committed this file
        # has them. A claim made since then counts, also when it was committed here
        # and merged, and so does every claim whose origin cannot be read.
        for base_ref in (f'refs/heads/{base_branch}', f'refs/remotes/origin/{base_branch}'):
            fork = subprocess.run(
                ['git', '-C', worktree, 'merge-base', 'HEAD', base_ref],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, text=True,
            )
            if fork.returncode != 0:
                continue
            committed = subprocess.run(
                ['git', '-C', worktree, 'show', f'{fork.stdout.strip()}:.omx/state/agent-file-locks.json'],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
            )
            if committed.returncode != 0:
                continue
            try:
                inherited = json.loads(committed.stdout).get('locks', {})
                locks = {
                    name: entry for name, entry in locks.items()
                    if not isinstance(entry, dict) or inherited.get(name) != entry
                    or not claimed_before_worktree(entry, worktree)
                }
            except (AttributeError, UnicodeError, json.JSONDecodeError):
                continue

        for entry in locks.values():
            if not isinstance(entry, dict):
                print(
                    f'[agent-worktree-prune] Cannot safely inspect active locks: {lock_file}',
                    file=sys.stderr,
                )
                raise SystemExit(10)
            # Block removal only when a lock entry belongs to a *different*
            # branch. The old prefix guard (`not branch.startswith(('agent/',
            # 'work/'))`) unconditionally refused feat/* and fix/* worktrees
            # even when every lock entry was self-owned, leaving them stranded.
            if entry.get('branch') != branch:
                raise SystemExit(10)

        if locks:
            label = 'lock' if len(locks) == 1 else 'locks'
            print(
                f'[agent-worktree-prune] Releasing {len(locks)} self-owned {label} '
                f'while removing terminal worktree: {worktree}',
                flush=True,
            )

        # TOCTOU guard: re-check process liveness after acquiring the mutex.
        # A process may have entered the worktree between the shell-side check
        # and this point. git worktree remove --force deletes the working tree
        # unconditionally; removing it under a live process leaves the process
        # with an unlinked CWD and causes ENOENT on every subsequent file op.
        if dry_run != '1' and proc_has_live_process(worktree):
            raise SystemExit(10)

        print(f'[agent-worktree-prune] Removing worktree ({remove_reason}): {worktree}', flush=True)
        command = ['git', '-C', repo_root, 'worktree', 'remove', worktree, '--force']
        if dry_run == '1':
            print(f"[agent-worktree-prune] [dry-run] {' '.join(command)}")
            raise SystemExit(0)

        real_worktree = os.path.realpath(worktree)
        had_git_file = os.path.lexists(os.path.join(real_worktree, '.git'))
        result = subprocess.run(command, check=False)
        if result.returncode != 0 and had_git_file and os.path.islink(worktree):
            # The worktree was moved and a link left in its place: git empties the
            # directory, then fails to rmdir the link. rmdir refuses anything left.
            # Without .git before, git did not empty it (an unmounted disk, say).
            try:
                os.rmdir(real_worktree)
                os.unlink(worktree)
                raise SystemExit(0)
            except OSError:
                pass
        raise SystemExit(0 if result.returncode == 0 else 1)
except (OSError, subprocess.CalledProcessError):
    print(
        f'[agent-worktree-prune] Cannot safely acquire active lock guard: {shared_lock}',
        file=sys.stderr,
    )
    raise SystemExit(10)
PY
}

pressure_only="${GUARDEX_PRUNE_PRESSURE_ONLY:-0}"
pressure_grace() {
  local wt="$1" grace available
  [[ -n "$wt" && "$wt" != *$'\n'* && "${GUARDEX_PRUNE_DISCOVER:-}" == 1 ]] || return 1
  if [[ $'\n'"${GUARDEX_PRUNE_CRITICAL:-}"$'\n' == *$'\n'"$wt"$'\n'* ]]; then
    grace=60
  elif [[ $'\n'"${GUARDEX_PRUNE_LOW:-}"$'\n' == *$'\n'"$wt"$'\n'* ]]; then
    grace=900
  else
    return 1
  fi
  # The first removal may already have relieved this volume. Only relax the
  # initial classification, never shorten a grace period on a later reading.
  if (( removed_worktrees > 0 )); then
    available="$(LC_ALL=C df -B1 --output=avail -- "$wt" 2>/dev/null | awk 'NR==2 {print $1}')" || return 1
    [[ "$available" =~ ^[0-9]{1,11}$ ]] || return 1
    (( 10#$available < 30000000000 )) || return 1
    if (( 10#$available >= 10000000000 )); then grace=900; fi
  fi
  echo "$grace"
}

branch_idle_gate() {
  local branch="$1"
  local wt="$2"
  local reason="$3"
  if [[ "$IDLE_SECONDS" -le 0 ]]; then
    return 0
  fi
  if [[ -z "$branch" ]]; then
    return 0
  fi

  local last_activity_epoch=""
  last_activity_epoch="$(read_branch_activity_epoch "$branch" "$wt")"
  if [[ ! "$last_activity_epoch" =~ ^[0-9]+$ ]]; then
    # Cannot determine when the branch was last active — fail closed: treat as
    # recent and skip removal rather than allow it.  A branch with no reflog
    # and no git history is an unusual edge-case; preserving it is the safe choice.
    skipped_recent=$((skipped_recent + 1))
    echo "[agent-worktree-prune] Skipping branch with undetermined activity epoch (fail closed): ${branch} (${reason})"
    return 1
  fi

  local idle_age=$((NOW_EPOCH - last_activity_epoch))
  if [[ "$idle_age" -lt 0 ]]; then
    idle_age=0
  fi
  # Never accelerate branch-only deletion, a reused PR branch or plain ancestry.
  local required="$IDLE_SECONDS" grace=0
  if [[ "$idle_age" -lt "$required" && "$reason" =~ ^merged-agent-(pr|branch)$ ]] &&
      grace="$(pressure_grace "$wt")" && branch_is_exact_merged_pr_head "$branch"; then
    if (( grace < required )); then
      required="$grace"
      echo "[agent-worktree-prune] Disk pressure: exact merged PR, idle gate ${required}s: ${wt}"
    fi
  fi
  if [[ "$idle_age" -lt "$required" ]]; then
    skipped_recent=$((skipped_recent + 1))
    echo "[agent-worktree-prune] Skipping recent branch (${reason}): ${branch} (idle=${idle_age}s < ${required}s)"
    return 1
  fi
  return 0
}

relocated_foreign=0
skipped_foreign=0

relocate_foreign_worktree_entries() {
  local rel="" worktree_root="" entry=""
  for rel in "${WORKTREE_ROOT_RELS[@]}"; do
    worktree_root="${repo_root}/${rel}"
    [[ -d "$worktree_root" ]] || continue

    for entry in "${worktree_root}"/*; do
      [[ -d "$entry" ]] || continue
      if ! git -C "$entry" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        continue
      fi

      local entry_common_dir=""
      entry_common_dir="$(resolve_worktree_common_dir "$entry" || true)"
      [[ -n "$entry_common_dir" ]] || continue

      if [[ "$entry_common_dir" == "$repo_common_dir" ]]; then
        continue
      fi

      if [[ "$(basename "$entry_common_dir")" != ".git" ]]; then
        skipped_foreign=$((skipped_foreign + 1))
        echo "[agent-worktree-prune] Skipping foreign worktree with unsupported git common dir: ${entry}"
        continue
      fi

      local owner_repo_root
      owner_repo_root="$(dirname "$entry_common_dir")"
      local owner_worktree_root_rel owner_worktree_root
      owner_worktree_root_rel="$(resolve_worktree_root_rel_for_entry "$entry")"
      owner_worktree_root="${owner_repo_root}/${owner_worktree_root_rel}"
      local target_path
      target_path="$(select_unique_worktree_path "$owner_worktree_root" "$(basename "$entry")")"

      if [[ "$entry" == "$current_pwd" || "$current_pwd" == "${entry}"/* ]]; then
        skipped_foreign=$((skipped_foreign + 1))
        echo "[agent-worktree-prune] Skipping active foreign worktree: ${entry}"
        continue
      fi

      echo "[agent-worktree-prune] Relocating foreign worktree to owning repo: ${entry} -> ${target_path}"
      if [[ "$DRY_RUN" -eq 1 ]]; then
        relocated_foreign=$((relocated_foreign + 1))
        continue
      fi

      mkdir -p "$owner_worktree_root"
      if git -C "$owner_repo_root" worktree move "$entry" "$target_path" >/dev/null 2>&1; then
        relocated_foreign=$((relocated_foreign + 1))
      else
        skipped_foreign=$((skipped_foreign + 1))
        echo "[agent-worktree-prune] Failed to relocate foreign worktree: ${entry}" >&2
      fi
    done
  done
}

removed_worktrees=0
removed_branches=0
skipped_active=0
skipped_dirty=0
skipped_broken=0
skipped_open_pr=0
processed_branches=0
skipped_limited=0

reserve_branch_slot() {
  local branch="$1"
  [[ -z "$branch" ]] && return 0
  if [[ "$MAX_BRANCHES" -gt 0 && "$processed_branches" -ge "$MAX_BRANCHES" ]]; then
    skipped_limited=$((skipped_limited + 1))
    return 1
  fi
  processed_branches=$((processed_branches + 1))
}

if [[ "$pressure_only" != 1 ]]; then relocate_foreign_worktree_entries; fi

# Stricter than branch_has_merged_pr, for worktrees that are not agent lanes:
# the local tip, and origin's tip when there is one, must each EQUAL a merged
# PR head SHA. Fails closed when PR detection is off or gh is unavailable.
branch_is_exact_merged_pr_head() {
  local branch="$1"
  [[ "$INCLUDE_PR_MERGED" -eq 1 ]] || return 1
  load_merged_pr_branches || return 1
  local merged_oids=" ${MERGED_PR_BRANCHES[$branch]:-} "
  # Same truncation fallback as branch_has_merged_pr: if the bulk list was
  # capped and this branch was not found, probe it individually.
  if [[ -z "${merged_oids// /}" && "$PR_MERGED_LOOKUP_TRUNCATED" -eq 1 ]]; then
    _load_merged_pr_branch_fallback "$branch" || return 1
    merged_oids=" ${MERGED_PR_BRANCHES[$branch]:-} "
  fi
  [[ -n "${merged_oids// /}" ]] || return 1
  local ref resolved seen=0
  for ref in "refs/heads/${branch}" "refs/remotes/origin/${branch}"; do
    resolved="$(git -C "$repo_root" rev-parse --verify --quiet "${ref}^{commit}" 2>/dev/null || true)"
    [[ -n "$resolved" ]] || continue
    seen=1
    [[ "$merged_oids" == *" ${resolved} "* ]] || return 1
  done
  [[ "$seen" -eq 1 ]]
}

# Never reclaim a linked worktree that has the base or a long-lived branch
# checked out, whatever a forge says about a same-named PR.
is_protected_linked_branch() {
  local branch="$1"
  [[ -z "$branch" || "$branch" == "$BASE_BRANCH" ]] && return 0
  case "$branch" in
    main|master|dev|develop|trunk|release/*|hotfix/*) return 0 ;;
  esac
  return 1
}

# True when the detached HEAD of worktree $1 is contained in the base branch,
# locally or on origin (the local base is often behind: deploys check out
# origin/<base>).
# Also refuses (returns 1) while a rebase / merge / cherry-pick / revert /
# bisect is in progress there — HEAD is detached at a base commit then, but the
# operation's state lives in the worktree's git dir and would be lost — and,
# when an idle threshold is set, while the worktree was touched recently (a
# fresh `git worktree add --detach` an agent has not started using yet).
detached_head_is_merged() {
  local wt="$1" head ref marker path newest=0 mtime
  for marker in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG; do
    path="$(git -C "$wt" rev-parse --git-path "$marker" 2>/dev/null)" || return 1
    [[ "$path" == /* ]] || path="${wt}/${path}"
    if [[ -e "$path" ]]; then
      echo "[agent-worktree-prune] Keeping detached worktree with an operation in progress (${marker}): ${wt}"
      return 1
    fi
  done
  if [[ "$IDLE_SECONDS" -gt 0 ]]; then
    for marker in HEAD index; do
      path="$(git -C "$wt" rev-parse --git-path "$marker" 2>/dev/null)" || continue
      [[ "$path" == /* ]] || path="${wt}/${path}"
      mtime="$(stat -c %Y -- "$path" 2>/dev/null || stat -f %m "$path" 2>/dev/null || echo "")"
      [[ "$mtime" =~ ^[0-9]+$ && "$mtime" -gt "$newest" ]] && newest="$mtime"
    done
    mtime="$(stat -c %Y -- "$wt" 2>/dev/null || stat -f %m "$wt" 2>/dev/null || echo "")"
    [[ "$mtime" =~ ^[0-9]+$ && "$mtime" -gt "$newest" ]] && newest="$mtime"
    if [[ "$newest" -le 0 || $((NOW_EPOCH - newest)) -lt "$IDLE_SECONDS" ]]; then
      skipped_recent=$((skipped_recent + 1))
      echo "[agent-worktree-prune] Skipping recent detached worktree (merged-detached-worktree): ${wt}"
      return 1
    fi
  fi
  head="$(git -C "$wt" rev-parse --verify --quiet HEAD 2>/dev/null)" || return 1
  [[ -n "$head" ]] || return 1
  for ref in "$BASE_BRANCH" "refs/remotes/origin/${BASE_BRANCH}"; do
    git -C "$repo_root" rev-parse --verify --quiet "$ref" >/dev/null 2>&1 || continue
    if git -C "$repo_root" merge-base --is-ancestor "$head" "$ref" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

process_entry() {
  local wt="$1"
  local branch_ref="$2"
  local locked="${3:-0}"

  [[ -z "$wt" ]] && return
  [[ "$wt" == "$repo_root" ]] && return
  # A linked worktree outside the managed dirs is only considered when asked
  # for. Under --include-merged-linked-worktrees alone it may go ONLY as a
  # merged agent lane (checked after the reason is known, below).
  local linked_merged_only=0
  if ! is_managed_worktree_path "$wt"; then
    if [[ "$INCLUDE_CLEAN_LINKED_WORKTREES" -eq 1 ]]; then
      :
    elif [[ "$INCLUDE_MERGED_LINKED_WORKTREES" -eq 1 ]]; then
      linked_merged_only=1
    else
      return 0
    fi
  fi

  local branch=""
  if [[ -n "$branch_ref" ]]; then
    branch="${branch_ref#refs/heads/}"
  fi

  if [[ -n "$TARGET_BRANCH" && "$branch" != "$TARGET_BRANCH" ]]; then
    return
  fi
  if [[ "$pressure_only" == 1 ]]; then
    [[ "$branch" == agent/* ]] && pressure_grace "$wt" >/dev/null || return 0
    branch_is_exact_merged_pr_head "$branch" || return 0
  fi

  if [[ -n "$current_pwd" && ( "$wt" == "$current_pwd" || "$current_pwd" == "${wt}"/* ) ]]; then
    skipped_active=$((skipped_active + 1))
    echo "[agent-worktree-prune] Skipping active cwd worktree: ${wt}"
    return
  fi
  if has_live_process_in_worktree "$wt" snapshot; then
    skipped_active=$((skipped_active + 1))
    echo "[agent-worktree-prune] Skipping live process worktree: ${wt}"
    return
  fi
  # `git worktree lock` is the owner's explicit "keep this"; git refuses to remove it anyway.
  if [[ "$locked" -eq 1 ]]; then
    skipped_active=$((skipped_active + 1))
    echo "[agent-worktree-prune] Skipping git-locked worktree (git worktree unlock to release): ${wt}"
    report_dry_run_storage kept 'git worktree lock' "$wt"
    return
  fi
  # Apply open-PR guard to every named non-protected branch when PRESERVE_OPEN_PRS=1.
  # Previously only agent/* and work/* were checked; broadening to all named branches
  # ensures that --include-clean-linked-worktrees / --include-merged-linked-worktrees
  # cannot accidentally reclaim a feat/*, fix/*, or personal lane with an open PR.
  # (should_preserve_open_pr_branch returns false immediately when PRESERVE_OPEN_PRS=0,
  # so this change is a no-op when the flag is not set.)
  if [[ -n "$branch" ]] && ! is_protected_linked_branch "$branch" \
      && should_preserve_open_pr_branch "$branch"; then
    skipped_open_pr=$((skipped_open_pr + 1))
    if [[ "$OPEN_PR_LOOKUP_UNAVAILABLE" -eq 1 ]]; then
      echo "[agent-worktree-prune] Skipping open-PR worktree because PR state is unavailable (fail closed): ${wt}"
    else
      echo "[agent-worktree-prune] Skipping open-PR worktree: ${wt}"
    fi
    return
  fi

  # For linked-worktree reclaim modes (--include-clean-linked-worktrees or
  # --include-merged-linked-worktrees), ALWAYS check for an open PR on non-agent
  # branches — regardless of PRESERVE_OPEN_PRS. We use the bulk open-PR lookup
  # and fail closed when it is unavailable or truncated, because a false
  # "no open PR" answer would silently destroy someone's in-flight work.
  if [[ -n "$branch" ]] && ! is_managed_worktree_path "$wt" \
      && [[ "$branch" != agent/* && "$branch" != work/* ]] \
      && ! is_protected_linked_branch "$branch" \
      && [[ "$INCLUDE_CLEAN_LINKED_WORKTREES" -eq 1 || "$linked_merged_only" -eq 1 ]]; then
    local _linked_open_state=0
    linked_branch_open_pr_state "$branch" || _linked_open_state=$?
    if [[ "$_linked_open_state" -eq 0 ]]; then
      skipped_open_pr=$((skipped_open_pr + 1))
      echo "[agent-worktree-prune] Skipping linked worktree with open PR: ${wt}"
      return
    elif [[ "$_linked_open_state" -eq 2 ]]; then
      skipped_open_pr=$((skipped_open_pr + 1))
      echo "[agent-worktree-prune] Skipping linked worktree because open-PR state is unavailable (fail closed): ${wt}"
      return
    fi
  fi

  local remove_reason=""
  local branch_delete_mode="safe"
  local branch_delete_label="merged"
  local delete_remote_branch=1
  local remote_delete_head=""
  local expected_branch_head=""

  if is_temporary_worktree_path "$wt"; then
    remove_reason="temporary-worktree"
  elif [[ -z "$branch_ref" ]]; then
    remove_reason="detached-worktree"
  elif ! git -C "$repo_root" show-ref --verify --quiet "refs/heads/${branch}"; then
    remove_reason="missing-branch"
  elif [[ "$branch" == agent/* ]] || { [[ "$branch" == work/* ]] && is_managed_worktree_path "$wt"; }; then
    if [[ "$PRUNE_STALE_LANES" -eq 1 ]]; then
      load_lane_pr_metadata || true
      remove_reason="$(stale_lane_removal_reason "$branch" || true)"
      case "$remove_reason" in
        merged-pr:*)
          branch_delete_mode="force"
          branch_delete_label="merged PR"
          expected_branch_head="${LANE_PR_HEAD_SHAS[$branch]:-}"
          ;;
        closed-pr:*)
          branch_delete_mode="force"
          branch_delete_label="closed PR"
          expected_branch_head="${LANE_PR_HEAD_SHAS[$branch]:-}"
          # Force-deletion is authorized only after closed_pr_has_remote_recovery
          # verifies the exact PR head is still durable on origin.
          delete_remote_branch=0
          ;;
      esac
    elif git -C "$repo_root" merge-base --is-ancestor "$branch" "$BASE_BRANCH"; then
      if [[ "$DELETE_BRANCHES" -eq 1 ]]; then
        remove_reason="merged-agent-branch"
      fi
    elif [[ "$DELETE_BRANCHES" -eq 1 ]] && branch_has_merged_pr "$branch"; then
      remove_reason="merged-agent-pr"
      branch_delete_mode="force"
      expected_branch_head="$(branch_tip "$branch")"
    elif [[ "$ONLY_DIRTY_WORKTREES" -eq 1 ]] && is_clean_worktree "$wt"; then
      local branch_ahead_count=0
      if [[ "$KEEP_CLEAN_UNMERGED" -eq 1 ]]; then
        branch_ahead_count="$(git -C "$repo_root" rev-list --count "${BASE_BRANCH}..${branch}" 2>/dev/null || echo 1)"
      fi
      if [[ "$branch_ahead_count" -eq 0 ]]; then
        remove_reason="clean-agent-worktree"
      fi
    fi
  elif [[ "$branch" == __agent_integrate_* || "$branch" == __source-probe-* ]]; then
    remove_reason="temporary-worktree"
  elif [[ "$INCLUDE_CLEAN_LINKED_WORKTREES" -eq 1 ]] && is_clean_worktree "$wt"; then
    # Only reclaim if the branch has no commits ahead of BASE_BRANCH, OR the
    # branch already passes the merged-PR check (the worktree is truly done).
    # A clean linked worktree that is ahead of base holds unmerged, potentially
    # unpushed work — reclaiming it would silently discard that work.
    # Detached worktrees have no branch ref: keep the existing reclaim behavior.
    if [[ -z "$branch" ]]; then
      remove_reason="clean-linked-worktree"
    elif branch_is_exact_merged_pr_head "$branch" || branch_has_merged_pr "$branch"; then
      remove_reason="clean-linked-worktree"
    else
      local ahead_count=0
      ahead_count="$(git -C "$repo_root" rev-list --count "${BASE_BRANCH}..${branch}" 2>/dev/null || echo 1)"
      if [[ "$ahead_count" -eq 0 ]]; then
        remove_reason="clean-linked-worktree"
      else
        echo "[agent-worktree-prune] Keeping linked worktree with unmerged commits (${ahead_count} ahead of ${BASE_BRANCH}): ${wt}"
      fi
    fi
  elif [[ "$linked_merged_only" -eq 1 && "$branch" != work/* ]] \
    && ! is_protected_linked_branch "$branch" && branch_is_exact_merged_pr_head "$branch"; then
    # A non-agent worktree (feat/*, fix/*, a person's own lane) goes ONLY on
    # forge evidence: its tip IS a merged PR's head. Containment is not
    # enough here — a branch name re-created off the base (no commits yet)
    # is an ancestor of the old PR's head, and of the base too. The branch
    # itself is kept.
    remove_reason="merged-linked-pr"
  fi

  # A detached linked worktree (e.g. checked out at origin/main to build a deploy
  # after its PR merged) holds no branch and nothing to lose when its HEAD is
  # already in the base branch: it goes as a merged lane too. A detached HEAD
  # with commits the base does not have stays (no branch points at them). The
  # dirty check below still protects uncommitted changes.
  if [[ "$linked_merged_only" -eq 1 && "$remove_reason" == "detached-worktree" ]] \
    && detached_head_is_merged "$wt"; then
    remove_reason="merged-detached-worktree"
  fi

  if [[ "$linked_merged_only" -eq 1 ]]; then
    case "$remove_reason" in
      merged-agent-branch|merged-agent-pr|merged-pr:*|merged-linked-pr|merged-detached-worktree) ;;
      *)
        if [[ -z "$remove_reason" && -n "$branch" && "$branch" != agent/* ]] \
          && git -C "$repo_root" show-ref --verify --quiet "refs/heads/${branch}"; then
          echo "[agent-worktree-prune] Keeping non-agent linked worktree (tip is not a merged PR head for ${branch}): ${wt}"
        fi
        return 0
        ;;
    esac
  fi

  if [[ -z "$remove_reason" ]]; then
    return
  fi

  # A removal candidate: look at the processes again, now.
  if has_live_process_in_worktree "$wt"; then
    skipped_active=$((skipped_active + 1))
    echo "[agent-worktree-prune] Skipping live process worktree: ${wt}"
    return
  fi

  if ! branch_idle_gate "$branch" "$wt" "$remove_reason"; then
    return
  fi

  # A registered worktree whose directory is no longer a git checkout (its .git
  # file is gone — an interrupted removal). Every git command in it fails, and
  # `git diff` there even exits 129, which used to abort the WHOLE prune cycle
  # under `set -e` (field 2026-11-18: two such leftovers kept 400+ worktrees
  # from ever being cleaned). Its content cannot be judged, so leave it alone
  # and carry on with the rest.
  # Test the worktree's own .git entry: `git rev-parse` would succeed for a
  # worktree nested inside the main checkout by resolving to the parent repo.
  if [[ ! -e "${wt}/.git" ]]; then
    skipped_broken=$((skipped_broken + 1))
    echo "[agent-worktree-prune] Skipping broken worktree (${remove_reason}; not a git checkout, .git is missing): ${wt}"
    return
  fi

  if [[ "$DRY_RUN" -ne 1 && "$remove_reason" == "temporary-worktree" ]]; then
    git -C "$wt" rebase --abort >/dev/null 2>&1 || true
    git -C "$wt" merge --abort >/dev/null 2>&1 || true
  fi

  if ! is_clean_worktree "$wt"; then
    if [[ "$FORCE_DIRTY" -eq 1 ]]; then
      warn_force_dirty_removal "$wt" "$remove_reason"
    else
      skipped_dirty=$((skipped_dirty + 1))
      echo "[agent-worktree-prune] Skipping dirty worktree (${remove_reason}): ${wt}"
      summarize_worktree_dirt "$wt"
      report_dry_run_storage kept 'uncommitted changes' "$wt"
      return
    fi
  fi

  if [[ "$remove_reason" == closed-pr:* ]] && ! closed_pr_has_remote_recovery "$branch"; then
    echo "[agent-worktree-prune] Skipping closed PR worktree without matching remote recovery branch: ${wt}" >&2
    return
  fi

  if ! reserve_branch_slot "$branch"; then
    echo "[agent-worktree-prune] Skipping branch limit worktree: ${branch} (${wt})"
    return
  fi

  local remove_status=0
  if [[ "$DRY_RUN" -ne 1 && "$remove_reason" != "temporary-worktree" ]]; then
    local before_hook_head after_hook_head
    before_hook_head="$(git -C "$wt" rev-parse HEAD)" || return
    if ! run_lifecycle_hook pre-remove "$wt" "$branch"; then
      echo "[agent-worktree-prune] pre-remove vetoed removal: ${wt}" >&2
      return
    fi
    after_hook_head="$(git -C "$wt" rev-parse HEAD)" || return
    # Hooks run outside the claims mutex to avoid deadlocking GX commands.
    # Re-check mutable eligibility before the mutex-protected removal.
    if [[ "$before_hook_head" != "$after_hook_head" ]] || has_live_process_in_worktree "$wt"; then
      echo "[agent-worktree-prune] Worktree changed or became active during pre-remove: ${wt}" >&2
      return
    fi
    if ! is_clean_worktree "$wt"; then
      if [[ "$FORCE_DIRTY" -ne 1 ]]; then
        echo "[agent-worktree-prune] pre-remove left changes; preserving: ${wt}" >&2
        return
      fi
      warn_force_dirty_removal "$wt" "${remove_reason} after pre-remove hook"
    fi
  fi
  # Refused for non-temporary worktrees that contain precious ignored files
  # (gitignored content NOT under a disposable directory such as node_modules,
  # dist, .next, .venv, etc.).  `git worktree remove --force` deletes the
  # working tree unconditionally; .env, local certs, and similar secrets-or-
  # state files would be gone forever.  --force-dirty does NOT override this
  # check — an ignored file is never covered by is_clean_worktree(), so the
  # caller never saw it as "dirty" and explicitly chose to override it.
  if [[ "$remove_reason" != "temporary-worktree" ]]; then
    local _precious_ignored=""
    _precious_ignored="$(worktree_has_precious_ignored_files "$wt" 2>/dev/null || true)"
    if [[ -n "$_precious_ignored" ]]; then
      skipped_dirty=$((skipped_dirty + 1))
      echo "[agent-worktree-prune] Skipping worktree with precious ignored files (${remove_reason}): ${wt}"
      report_dry_run_storage kept 'protected ignored files' "$wt"
      while IFS= read -r _pi_path; do
        [[ -n "$_pi_path" ]] && echo "[agent-worktree-prune]   ignored: ${_pi_path}"
      done <<< "$_precious_ignored"
      return
    fi
  else
    # gx's own scratch worktrees (integration / source probes) stay disposable,
    # but never lose ignored files silently.
    local _tmp_ignored=""
    _tmp_ignored="$(worktree_has_precious_ignored_files "$wt" 2>/dev/null || true)"
    if [[ -n "$_tmp_ignored" ]]; then
      echo "[agent-worktree-prune] WARNING: removing temporary worktree with ignored files: ${wt}" >&2
      while IFS= read -r _pi_path; do
        [[ -n "$_pi_path" ]] && echo "[agent-worktree-prune]   ignored: ${_pi_path}" >&2
      done <<< "$_tmp_ignored"
    fi
  fi

  mark_pending_removal "$wt"
  if remove_worktree_with_lock_guard "$wt" "$remove_reason" "$branch"; then
    report_dry_run_storage candidate "$remove_reason" "$wt"
    clear_pending_removal "$wt"
    # The worktree list just changed; branch_has_worktree must re-read it.
    invalidate_worktree_branches
    removed_worktrees=$((removed_worktrees + 1))
    if [[ "$DRY_RUN" -ne 1 && "$remove_reason" != "temporary-worktree" ]]; then
      run_lifecycle_hook post-remove "$wt" "$branch" \
        || echo "[agent-worktree-prune] Warning: post-remove hook could not be queued." >&2
    fi
  else
    remove_status=$?
    # Refused or failed before anything was deleted: nothing to finish later.
    [[ -e "${wt}/.git" ]] && clear_pending_removal "$wt"
    if [[ "$remove_status" -eq 11 ]]; then
      skipped_active=$((skipped_active + 1))
      echo "[agent-worktree-prune] Skipping worktree with registered descendants: ${wt}"
      report_dry_run_storage kept 'registered descendants' "$wt"
      return
    fi
    if [[ "$remove_status" -ne 10 ]]; then
      exit "$remove_status"
    fi
    skipped_active=$((skipped_active + 1))
    echo "[agent-worktree-prune] Skipping actively locked worktree: ${wt}"
    report_dry_run_storage kept 'active claims or lock guard' "$wt"
    return
  fi

  if [[ -z "$branch" ]]; then
    return
  fi

  if git -C "$repo_root" show-ref --verify --quiet "refs/heads/${branch}" && ! branch_has_worktree "$branch"; then
    if [[ ( "$branch" == agent/* || "$branch" == work/* ) && "$DELETE_BRANCHES" -eq 1 && "$remove_reason" != "stale-no-pr-worktree" ]]; then
      local deleted_label="$branch_delete_label"
      if [[ "$DELETE_REMOTE_BRANCHES" -eq 1 && "$delete_remote_branch" -eq 1 ]]; then
        remote_delete_head="$(classified_merged_pr_head "$branch" || branch_tip "$branch")"
      fi
      if delete_local_branch "$branch" "$branch_delete_mode" "$expected_branch_head" >/dev/null 2>&1; then
        removed_branches=$((removed_branches + 1))
        echo "[agent-worktree-prune] Deleted ${deleted_label} branch: ${branch}"
        if [[ -n "$remote_delete_head" ]]; then
          if run_cmd git -C "$repo_root" push --force-with-lease="refs/heads/${branch}:${remote_delete_head}" origin --delete "$branch" >/dev/null 2>&1; then
            echo "[agent-worktree-prune] Deleted ${deleted_label} remote branch: ${branch}"
          else
            echo "[agent-worktree-prune] Preserved advanced remote branch: ${branch}" >&2
          fi
        fi
      elif [[ "$branch_delete_mode" == "force" ]]; then
        echo "[agent-worktree-prune] Preserved advanced local branch: ${branch}" >&2
      fi
    elif [[ "$branch" == __agent_integrate_* || "$branch" == __source-probe-* ]]; then
      run_cmd git -C "$repo_root" branch -D "$branch" >/dev/null 2>&1 || true
      invalidate_branch_tip "$branch"
      removed_branches=$((removed_branches + 1))
      echo "[agent-worktree-prune] Deleted temporary branch: ${branch}"
    fi
  fi
}

# Before listing worktrees: finish what a killed cycle left half-done.
if [[ "$pressure_only" != 1 ]]; then finish_interrupted_removals; fi

current_wt=""
current_branch_ref=""
current_locked=0

while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ -z "$line" ]]; then
    process_entry "$current_wt" "$current_branch_ref" "$current_locked"
    current_wt=""
    current_branch_ref=""
    current_locked=0
    continue
  fi

  case "$line" in
    worktree\ *)
      current_wt="${line#worktree }"
      ;;
    branch\ *)
      current_branch_ref="${line#branch }"
      ;;
    locked|locked\ *)
      current_locked=1
      ;;
  esac
  done < <(git -C "$repo_root" worktree list --porcelain)

process_entry "$current_wt" "$current_branch_ref" "$current_locked"

if [[ "$pressure_only" != 1 && "$DELETE_BRANCHES" -eq 1 ]]; then
  while IFS= read -r branch; do
    [[ -z "$branch" ]] && continue
    if [[ -n "$TARGET_BRANCH" && "$branch" != "$TARGET_BRANCH" ]]; then
      continue
    fi
    if branch_has_worktree "$branch"; then
      continue
    fi
    if [[ "$branch" == __agent_integrate_* || "$branch" == __source-probe-* ]]; then
      if ! branch_idle_gate "$branch" "" "temporary-worktree"; then
        continue
      fi
      invalidate_branch_tip "$branch"
      if run_cmd git -C "$repo_root" branch -D "$branch" >/dev/null 2>&1; then
        removed_branches=$((removed_branches + 1))
        echo "[agent-worktree-prune] Deleted stale temporary branch: ${branch}"
      fi
      continue
    fi
    if [[ "$branch" != agent/* && "$branch" != work/* ]]; then
      continue
    fi
    if [[ "$branch" == agent/* || "$branch" == work/* ]] && should_preserve_open_pr_branch "$branch"; then
      skipped_open_pr=$((skipped_open_pr + 1))
      if [[ "$OPEN_PR_LOOKUP_UNAVAILABLE" -eq 1 ]]; then
        echo "[agent-worktree-prune] Skipping open-PR branch because PR state is unavailable (fail closed): ${branch}"
      else
        echo "[agent-worktree-prune] Skipping open-PR branch: ${branch}"
      fi
      continue
    fi
    if ! branch_idle_gate "$branch" "" "stale-merged-branch"; then
      continue
    fi
    merged_by_ancestor=0
    merged_by_pr=0
    closed_by_pr=0
    pr_base=""
    remote_delete_head=""
    expected_branch_head=""
    if [[ "$PRUNE_STALE_LANES" -eq 1 ]]; then
      load_lane_pr_metadata || true
      pr_state="${LANE_PR_STATES[$branch]:-}"
      pr_base="${LANE_PR_BASES[$branch]:-}"
      if [[ "$pr_state" == "MERGED" ]]; then
        merged_by_pr=1
        expected_branch_head="${LANE_PR_HEAD_SHAS[$branch]:-}"
      elif [[ "$pr_state" == "CLOSED" ]]; then
        closed_by_pr=1
        expected_branch_head="${LANE_PR_HEAD_SHAS[$branch]:-}"
      fi
    fi
    if git -C "$repo_root" merge-base --is-ancestor "$branch" "$BASE_BRANCH"; then
      merged_by_ancestor=1
    elif [[ "$PRUNE_STALE_LANES" -ne 1 ]] && branch_has_merged_pr "$branch"; then
      merged_by_pr=1
      expected_branch_head="$(branch_tip "$branch")"
    fi
    if [[ "$merged_by_ancestor" -eq 1 || "$merged_by_pr" -eq 1 || "$closed_by_pr" -eq 1 ]]; then
      if ! reserve_branch_slot "$branch"; then
        echo "[agent-worktree-prune] Skipping branch limit: ${branch}"
        continue
      fi
      branch_delete_mode="safe"
      deleted_label="merged"
      delete_remote_branch=1
      if [[ "$closed_by_pr" -eq 1 ]]; then
        branch_delete_mode="force"
        deleted_label="closed PR${pr_base:+ to ${pr_base}}"
        # Match attached-worktree cleanup: force-delete only after verifying
        # the exact remote PR head remains available for recovery.
        delete_remote_branch=0
      elif [[ "$merged_by_pr" -eq 1 && "$merged_by_ancestor" -eq 0 ]]; then
        branch_delete_mode="force"
        deleted_label="merged PR${pr_base:+ to ${pr_base}}"
      fi
      if [[ "$closed_by_pr" -eq 1 ]] && ! closed_pr_has_remote_recovery "$branch"; then
        echo "[agent-worktree-prune] Skipping closed PR branch without matching remote recovery branch: ${branch}" >&2
        continue
      fi
      if [[ "$DELETE_REMOTE_BRANCHES" -eq 1 && "$delete_remote_branch" -eq 1 ]]; then
        remote_delete_head="$(classified_merged_pr_head "$branch" || branch_tip "$branch")"
      fi
      if delete_local_branch "$branch" "$branch_delete_mode" "$expected_branch_head" >/dev/null 2>&1; then
        removed_branches=$((removed_branches + 1))
        echo "[agent-worktree-prune] Deleted stale ${deleted_label} branch: ${branch}"
        if [[ -n "$remote_delete_head" ]]; then
          if run_cmd git -C "$repo_root" push --force-with-lease="refs/heads/${branch}:${remote_delete_head}" origin --delete "$branch" >/dev/null 2>&1; then
            echo "[agent-worktree-prune] Deleted stale ${deleted_label} remote branch: ${branch}"
          else
            echo "[agent-worktree-prune] Preserved advanced remote branch: ${branch}" >&2
          fi
        fi
      elif [[ "$branch_delete_mode" == "force" ]]; then
        echo "[agent-worktree-prune] Preserved advanced local branch: ${branch}" >&2
      fi
    fi
  done < <(git -C "$repo_root" for-each-ref --format='%(refname:short)' refs/heads)
fi

# ── Remote merged-PR branch cleanup ──────────────────────────────────────────
# Deletes remote branches whose merged-PR headRefOid exactly matches the
# current remote sha — for ANY branch name, not just agent/* or work/*.
# Examples that were previously missed: perf/*, feat/*, fix/*, chore/*.
# Active when --delete-remote-branches is set (the default; --keep-remote in
# `gx cleanup` omits that flag).
#
# Safety contract (fail closed):
# - gh must be reachable; skip the whole pass if unavailable or if the open-PR
#   list is truncated (we cannot safely distinguish open from non-existent).
# - Protected names are never deleted: main, master, trunk, dev, develop,
#   staging, stage, production, prod, stable, gh-pages, release(s)/*, and the
#   current base branch.
# - A branch checked out in any local worktree or used by an open PR is kept.
# - Only delete when a same-repo merged PR's head matches the current remote sha;
#   if origin advanced after the merge the branch is preserved.
# - Respects --dry-run, --max-branches, and --branch.
# - Local agent/* and work/* are handled above. A remote-only lane can remain
#   after local-only cleanup (e.g. discover mode) or a merge by another clone.
# Merged-PR detection is opt-out (--no-include-pr-merged): without it the pass
# has nothing to judge by, so it does not run.
remote_pr_direct_ssh() {
  local host="$1" config status key value actual_host='' actual_user='' actual_port=''
  [[ ! ${GIT_SSH+x} && ! ${GIT_SSH_COMMAND+x} && ${GIT_SSH_VARIANT:-ssh} == ssh ]] || return 1
  # Git cannot be allowed to use a different SSH program than the one we inspect.
  git -C "$repo_root" config --get core.sshCommand >/dev/null 2>&1 && return 1
  status=$?
  [[ "$status" -eq 1 ]] || return 1
  if config="$(git -C "$repo_root" config --get ssh.variant 2>/dev/null)"; then
    [[ "$config" == ssh ]] || return 1
  else
    [[ "$?" -eq 1 ]] || return 1
  fi
  config="$(cd "$repo_root" && ssh -G -l git -- "$host" 2>/dev/null)" || return 1
  while IFS=' ' read -r key value; do
    case "$key" in
      hostname) actual_host="$value" ;;
      user) actual_user="$value" ;;
      port) actual_port="$value" ;;
      canonicalizehostname) [[ "$value" == false || "$value" == no ]] || return 1 ;;
      proxycommand|proxyjump|controlpath|hostkeyalias) [[ "$value" == none ]] || return 1 ;;
    esac
  done <<< "$config"
  [[ "${actual_host,,}" == "${host,,}" && "$actual_user" == git && "$actual_port" == 22 ]]
}

remote_pr_repo() {
  local url="$1" host repo
  local https='^https://([^/@?#[:space:]]+@)?([a-zA-Z0-9.-]+)(:443)?/([a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+)/?$'
  local ssh='^(ssh://git@([a-zA-Z0-9.-]+)(:22)?/|git@([a-zA-Z0-9.-]+):)([a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+)/?$'
  if [[ "$url" =~ $https ]]; then
    host="${BASH_REMATCH[2]}"
    repo="${BASH_REMATCH[4]}"
  elif [[ "$url" =~ $ssh ]]; then
    host="${BASH_REMATCH[2]:-${BASH_REMATCH[4]}}"
    repo="${BASH_REMATCH[5]}"
    # A GitHub-shaped SSH URL is not sufficient: OpenSSH can route it elsewhere.
    remote_pr_direct_ssh "$host" || return 1
  else
    return 1
  fi
  repo="${repo%.git}"
  if [[ "${repo##*/}" == '' || "${repo##*/}" == '.' || "${repo##*/}" == '..' ]]; then
    return 1
  fi
  # Do not expose HTTPS credentials to gh arguments.
  printf '%s/%s\n' "${host,,}" "${repo,,}"
}

remote_pr_unowned() {
  local repo_root="$1" branch="$2" tree_refs local_refs local_ref common head
  # Re-read the worktree registry after the network requests since an
  # earlier snapshot cannot establish current worktree ownership.
  if ! tree_refs="$(git -C "$repo_root" worktree list --porcelain 2>/dev/null)"; then
    return 1
  fi
  if [[ $'\n'$tree_refs$'\n' == *$'\n'"branch refs/heads/${branch}"$'\n'* ]]; then
    return 1
  fi
  # Both rebase backends detach HEAD while retaining ownership of the branch.
  common="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir)" || return 1
  for head in "$common"/{,worktrees/*/}rebase-{merge,apply}/head-name; do
    [[ -e "$head" ]] || continue
    local_ref="$(< "$head")" || return 1
    [[ "$local_ref" != "refs/heads/$branch" ]] || return 1
  done
  # git bisect also detaches HEAD; BISECT_START names the branch it returns to.
  for head in "$common"/{,worktrees/*/}BISECT_START; do
    [[ -e "$head" ]] || continue
    local_ref="$(< "$head")" || return 1
    [[ "$local_ref" != "$branch" && "$local_ref" != "refs/heads/$branch" ]] || return 1
  done
  # A surviving local agent branch may have been kept by an idle, lock,
  # or dirty-worktree guard. Preserve it even if the lookup itself fails.
  if [[ "$branch" == agent/* || "$branch" == work/* ]]; then
    # for-each-ref can silently omit a dangling symbolic branch ref.
    if git -C "$repo_root" symbolic-ref --quiet --no-recurse "refs/heads/${branch}" >/dev/null 2>&1; then
      return 1
    elif [[ "$?" -ne 1 ]]; then
      return 1
    fi
    if ! local_refs="$(git -C "$repo_root" for-each-ref --format='%(refname)' "refs/heads/${branch}" 2>&1)"; then
      return 1
    fi
    # Git may report a broken ref on stderr and still return success.
    # A diagnostic is not evidence that the branch has no local copy.
    while IFS= read -r local_ref; do
      case "$local_ref" in
        "refs/heads/${branch}") return 1 ;;
        ""|"refs/heads/${branch}/"*) ;;
        *) return 1 ;;
      esac
    done <<< "$local_refs"
  fi
  return 0
}

# Use the URLs already checked, not the mutable origin alias. Git config
# environment entries can carry HTTPS credentials without putting them in argv.
remote_pr_git() (
  local n="${GIT_CONFIG_COUNT:-0}" remote_urls name url fetch_count=0 push_count=0
  local setting hook hook_dir hook_path
  [[ "$n" =~ ^(0|[1-9][0-9]{0,5})$ ]] || return 1
  # Git applies one longest-prefix URL rewrite. Private, per-run aliases
  # keep a new rewrite of the real URL from changing an in-flight operation.
  export "GIT_CONFIG_KEY_$n=remote.${_rmp_remote}.url" "GIT_CONFIG_VALUE_$n=${_rmp_remote}-fetch"
  n=$((n + 1))
  export "GIT_CONFIG_KEY_$n=remote.${_rmp_remote}.pushurl" "GIT_CONFIG_VALUE_$n=${_rmp_remote}-push"
  n=$((n + 1))
  export "GIT_CONFIG_KEY_$n=url.${_rmp_fetch_url}.insteadOf" "GIT_CONFIG_VALUE_$n=${_rmp_remote}-fetch"
  n=$((n + 1))
  export "GIT_CONFIG_KEY_$n=url.${_rmp_push_url}.insteadOf" "GIT_CONFIG_VALUE_$n=${_rmp_remote}-push"
  for setting in proxy proxyAuthMethod; do
    if [[ "${_rmp_origin_http[$setting]+x}" ]]; then
      n=$((n + 1))
      export "GIT_CONFIG_KEY_$n=remote.${_rmp_remote}.$setting" "GIT_CONFIG_VALUE_$n=${_rmp_origin_http[$setting]}"
    fi
  done
  for url in "$_rmp_fetch_url" "$_rmp_push_url"; do
    [[ "$url" == https://* ]] || continue
    n=$((n + 1))
    export "GIT_CONFIG_KEY_$n=http.${url%/}.followRedirects" "GIT_CONFIG_VALUE_$n=false"
  done
  if [[ "$1" == push ]]; then
    hook="$(git -C "$repo_root" rev-parse --path-format=absolute --git-path hooks/pre-push 2>/dev/null)" || return 1
    # Retain policies that key off the configured remote name. Git still
    # supplies the pinned destination and the exact push's ref list/stdin.
    hook_dir="$(mktemp -d "${TMPDIR:-/tmp}/guardex-prune-hook.XXXXXXXX")" || return 1
    trap 'rm -f -- "$hook_dir/pre-push"; rmdir -- "$hook_dir"' EXIT
    hook_path="$(cd "$hook_dir" && pwd -P)" || return 1
    hook_dir="$hook_path"
    cat > "$hook_dir/pre-push" <<'HOOK' || return 1
#!/usr/bin/env bash
[ "$#" -ne 1 ] || { [ "$1" = --guardex-exec-check ]; exit; }
# Restore the original Git configuration for the hook and its child commands.
if [[ ${GUARDEX_ORIGIN_CONFIG_PARAMETERS+x} ]]; then
  export GIT_CONFIG_PARAMETERS="$GUARDEX_ORIGIN_CONFIG_PARAMETERS"
else
  unset GIT_CONFIG_PARAMETERS
fi
if [ "${GUARDEX_ORIGIN_CONFIG_COUNT+x}" ]; then
  GIT_CONFIG_COUNT=$GUARDEX_ORIGIN_CONFIG_COUNT
  export GIT_CONFIG_COUNT
else
  unset GIT_CONFIG_COUNT
fi
if [ "${GUARDEX_ORIGIN_PINNED_SSH:-}" = 1 ]; then
  unset GIT_SSH_COMMAND
  if [ "${GUARDEX_ORIGIN_SSH_VARIANT+x}" ]; then
    GIT_SSH_VARIANT=$GUARDEX_ORIGIN_SSH_VARIANT
    export GIT_SSH_VARIANT
  else
    unset GIT_SSH_VARIANT
  fi
fi
if [[ -n "$GUARDEX_ORIGIN_PRE_PUSH" ]]; then
  "$GUARDEX_ORIGIN_PRE_PUSH" origin "$2" || exit $?
fi
HOOK
    # Recheck after negotiation and any original hook, with ownership last.
    declare -f remote_pr_has_no_open_pr remote_pr_unowned >> "$hook_dir/pre-push" || return 1
    cat >> "$hook_dir/pre-push" <<'HOOK' || return 1
repo_root="$GUARDEX_PRUNE_ROOT"
_rmp_origin="$GUARDEX_PRUNE_ORIGIN"
_rmp_upstreams="$GUARDEX_PRUNE_UPSTREAMS"
remote_pr_has_no_open_pr "$GUARDEX_PRUNE_BRANCH" || exit 1
remote_pr_unowned "$repo_root" "$GUARDEX_PRUNE_BRANCH"
HOOK
    export GUARDEX_PRUNE_ROOT="$repo_root" GUARDEX_PRUNE_BRANCH="$_rmp_b"
    export GUARDEX_PRUNE_ORIGIN="$_rmp_origin" GH_BIN
    export GUARDEX_PRUNE_UPSTREAMS="$_rmp_upstreams"
    chmod u+x -- "$hook_dir/pre-push" || return 1
    # chmod alone succeeds even on a noexec mount. Do not let Git silently
    # ignore this wrapper and thereby skip the original policy.
    "$hook_dir/pre-push" --guardex-exec-check || return 1
    [[ -x "$hook" ]] || hook=''
    export GUARDEX_ORIGIN_PRE_PUSH="$hook"
    export GUARDEX_ORIGIN_PINNED_SSH="$_rmp_ssh"
    if [[ ${GIT_CONFIG_COUNT+x} ]]; then
      export GUARDEX_ORIGIN_CONFIG_COUNT="$GIT_CONFIG_COUNT"
    else
      unset GUARDEX_ORIGIN_CONFIG_COUNT
    fi
    if [[ ${GIT_SSH_VARIANT+x} ]]; then
      export GUARDEX_ORIGIN_SSH_VARIANT="$GIT_SSH_VARIANT"
    else
      unset GUARDEX_ORIGIN_SSH_VARIANT
    fi
    if [[ ${GIT_CONFIG_PARAMETERS+x} ]]; then
      export GUARDEX_ORIGIN_CONFIG_PARAMETERS="$GIT_CONFIG_PARAMETERS"
    else
      unset GUARDEX_ORIGIN_CONFIG_PARAMETERS
    fi
    # A final -c takes precedence over inherited command-line settings.
    _rmp_git+=(-c "core.hooksPath=$hook_dir")
  fi
  export GIT_CONFIG_COUNT=$((n + 1))
  # If conflicting config changes the alias expansion, stop.
  # remote -v includes command-scoped remotes; remote get-url requires a
  # persistently configured remote.
  remote_urls="$(git -C "$repo_root" remote -v 2>/dev/null)" || return 1
  while IFS=$'\t' read -r name url; do
    [[ "$name" == "$_rmp_remote" ]] || continue
    case "$url" in
      "$_rmp_fetch_url (fetch)") fetch_count=$((fetch_count + 1)) ;;
      "$_rmp_push_url (push)")   push_count=$((push_count + 1)) ;;
      *) return 1 ;;
    esac
  done <<< "$remote_urls"
  [[ "$fetch_count" -eq 1 && "$push_count" -eq 1 ]] || return 1
  "${_rmp_git[@]}" "$@"
)

remote_pr_tracking_ref_unambiguous() {
  local source="$1" ref="$2" spec from dest prefix suffix middle all_fetch key
  all_fetch="$(git -C "$repo_root" config --get-regexp '^remote\..*\.fetch$' 2>/dev/null)" || return 1
  [[ "$all_fetch" == "$_rmp_all_fetch" ]] || return 1
  # A separate remote may populate the same tracking namespace. Don't
  # delete a ref if any non-origin mapping could have written it.
  while IFS=' ' read -r key spec; do
    [[ "$key" != remote.origin.fetch && "$spec" != ^* && "$spec" == *:* ]] || continue
    dest="${spec#*:}"
    [[ "$dest" != remotes/* ]] || dest="refs/$dest"
    if [[ "$dest" == *\** ]]; then
      [[ "$ref" != "${dest%%\**}"*"${dest#*\*}" ]] || return 1
    else
      [[ "$ref" != "$dest" ]] || return 1
    fi
  done <<< "$all_fetch"
  while IFS= read -r spec; do
    [[ "$spec" != ^* && "$spec" == *:* ]] || continue
    from="${spec%%:*}"
    from="${from#+}"
    dest="${spec#*:}"
    [[ "$dest" != remotes/* ]] || dest="refs/$dest"
    if [[ "$dest" == *\** ]]; then
      prefix="${dest%%\**}"
      suffix="${dest#*\*}"
      [[ "$ref" == "$prefix"*"$suffix" && "$from" == *\** ]] || continue
      middle="${ref#"$prefix"}"
      middle="${middle%"$suffix"}"
      from="${from%%\**}$middle${from#*\*}"
    else
      [[ "$ref" == "$dest" ]] || continue
    fi
    [[ "$from" == "$source" ]] || return 1
  done <<< "$_rmp_fetch_refs"
  return 0
}

remote_pr_prune_tracking_refs() {
  local source="refs/heads/$1" spec from ref prefix suffix middle sha
  local retry="${2:-}" pending
  # Match Git's usual tracking-ref cleanup, without attributing another
  # origin's tracking ref (or a custom fetch mapping) to the pinned remote.
  [[ "$(git -C "$repo_root" remote get-url --all origin 2>/dev/null)" == "$_rmp_fetch_url" &&
     "$(git -C "$repo_root" remote get-url --push --all origin 2>/dev/null)" == "$_rmp_push_url" &&
     "$(git -C "$repo_root" config --get-all remote.origin.fetch 2>/dev/null)" == "$_rmp_fetch_refs" ]] || return 0
  # Never alter a destination for an excluded source.
  while IFS= read -r spec; do
    [[ "$spec" == ^* ]] || continue
    from="${spec#^}"
    if [[ "$from" == *\** ]]; then
      [[ "$source" == "${from%%\**}"*"${from#*\*}" ]] && return 0
    else
      [[ "$source" == "$from" ]] && return 0
    fi
  done <<< "$_rmp_fetch_refs"
  while IFS= read -r spec; do
    [[ "$spec" != ^* && "$spec" == *:* ]] || continue
    from="${spec%%:*}"
    from="${from#+}"
    ref="${spec#*:}"
    [[ "$ref" != remotes/* ]] || ref="refs/$ref"
    if [[ "$from" == *\** ]]; then
      prefix="${from%%\**}"
      suffix="${from#*\*}"
      [[ "$source" == "$prefix"*"$suffix" && "$ref" == *\** ]] || continue
      middle="${source#"$prefix"}"
      middle="${middle%"$suffix"}"
      ref="${ref%%\**}$middle${ref#*\*}"
    else
      [[ "$from" == "$source" ]] || continue
    fi
    # Custom tracking namespaces under refs/remotes are safe. Do not write
    # to local branch/tag namespaces through a fetch mapping.
    [[ "$ref" == refs/remotes/* ]] || continue
    [[ -z "$retry" || "$ref" == "$retry" ]] || continue
    sha="${_rmp_tracking_shas[$ref]:-}"
    [[ -n "$sha" ]] || continue
    remote_pr_tracking_ref_unambiguous "$source" "$ref" || continue
    if git -C "$repo_root" symbolic-ref --quiet --no-recurse "$ref" >/dev/null 2>&1; then
      continue
    elif [[ "$?" -ne 1 ]]; then
      continue
    fi
    if ! git -C "$repo_root" update-ref --no-deref -d "$ref" "$sha" >/dev/null 2>&1; then
      echo "[agent-worktree-prune] Retained changed or locked tracking ref: ${ref}" >&2
      if [[ -z "$retry" ]]; then
        pending="$(mktemp "$repo_common_dir/gx-prune-tracking.XXXXXXXX")" &&
          printf '%s\t%s\t%s\t%s\n' "$_rmp_origin" "$1" "$ref" "$sha" > "$pending" ||
          echo "[agent-worktree-prune] Could not record tracking retry: $ref" >&2
      fi
    fi
  done <<< "$_rmp_fetch_refs"
}

remote_pr_retry_tracking_refs() {
  local pending origin branch ref sha
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  for pending in "$repo_common_dir"/gx-prune-tracking.*; do
    [[ -f "$pending" && ! -L "$pending" ]] || continue
    IFS=$'\t' read -r origin branch ref sha < "$pending" || continue
    [[ "$origin" == "$_rmp_origin" && -n "$branch" && "$ref" == refs/remotes/* &&
       "$sha" =~ ^[0-9a-f]{40}$ && ( -z "$TARGET_BRANCH" || "$branch" == "$TARGET_BRANCH" ) ]] || continue
    # Retry only the original mapping and value after a successful remote listing.
    if [[ -z "${_rmp_remote_shas[$branch]:-}" && "${_rmp_tracking_shas[$ref]:-}" == "$sha" ]]; then
      remote_pr_prune_tracking_refs "$branch" "$ref"
      git -C "$repo_root" show-ref --verify --quiet "$ref" && continue
    fi
    rm -f -- "$pending" || true
  done
}

remote_pr_has_no_open_pr() {
  local branch="$1" filter found upstream
  for filter in --head --base; do
    found="$(cd "$repo_root" && "$GH_BIN" pr list --repo "$_rmp_origin" --state open \
      "$filter" "$branch" --limit 1 --json number --jq '.[].number' 2>/dev/null)" || return 1
    [[ -z "$found" ]] || return 1
  done
  while IFS= read -r upstream; do
    [[ -n "$upstream" ]] || continue
    found="$(cd "$repo_root" && "$GH_BIN" pr list --repo "$upstream" --state open \
      --head "$branch" --limit 1 --json number --jq '.[].number' 2>/dev/null)" || return 1
    [[ -z "$found" ]] || return 1
  done <<< "$_rmp_upstreams"
}

if [[ "$DELETE_REMOTE_BRANCHES" -eq 1 && "$INCLUDE_PR_MERGED" -eq 1 ]]; then
  _rmp_pass_ok=0
  _rmp_fetch_url="$(git -C "$repo_root" remote get-url --all origin 2>/dev/null || true)"
  _rmp_push_url="$(git -C "$repo_root" remote get-url --push --all origin 2>/dev/null || true)"
  _rmp_remote="guardex-prune-${BASHPID}-${RANDOM}"
  declare -A _rmp_origin_http=()
  for _rmp_setting in proxy proxyAuthMethod; do
    if _rmp_value="$(git -C "$repo_root" config --get "remote.origin.$_rmp_setting" 2>/dev/null)"; then
      _rmp_origin_http["$_rmp_setting"]="$_rmp_value"
    fi
  done
  _rmp_git=(git -C "$repo_root")
  _rmp_ssh=0
  if [[ "$_rmp_fetch_url" != https://* || "$_rmp_push_url" != https://* ]]; then
    _rmp_ssh=1
  fi
  _rmp_same_origin=0
  _rmp_standard_pack=1
  # A custom remote helper command can route the validated URL to any
  # repository on the server, so automated deletion cannot trust it.
  for _rmp_setting in uploadpack receivepack vcs; do
    if _rmp_value="$(git -C "$repo_root" config --get "remote.origin.$_rmp_setting" 2>/dev/null)"; then
      case "$_rmp_setting:$_rmp_value" in
        uploadpack:git-upload-pack|receivepack:git-receive-pack) ;;
        *) _rmp_standard_pack=0 ;;
      esac
    elif [[ "$?" -ne 1 ]]; then
      _rmp_standard_pack=0
    fi
  done
  if [[ "$_rmp_standard_pack" -eq 1 ]] &&
     _rmp_origin="$(remote_pr_repo "$_rmp_fetch_url")" &&
     _rmp_push_origin="$(remote_pr_repo "$_rmp_push_url")" &&
     [[ "$_rmp_origin" == "$_rmp_push_origin" ]]; then
    _rmp_same_origin=1
    if [[ "$_rmp_ssh" -eq 1 ]]; then
      # Use the verified destination for both Git commands even if an SSH
      # Match block changes settings for the upload/receive-pack commands.
      _rmp_host="${_rmp_origin%%/*}"
      _rmp_git=(env GIT_SSH_VARIANT=ssh
        "GIT_SSH_COMMAND=ssh -o HostName=$_rmp_host -o User=git -o Port=22 -o CanonicalizeHostname=no -o ProxyCommand=none -o ProxyJump=none -o ControlPath=none -o HostKeyAlias=$_rmp_host -o StrictHostKeyChecking=yes"
        git -C "$repo_root")
    fi
  fi
  declare -A _rmp_open_pr_set=()
  declare -A _rmp_tracking_shas=()
  _rmp_fork_network=0
  if [[ "$_rmp_same_origin" -ne 1 ]]; then
    echo "[agent-worktree-prune] Remote merged-PR pass: origin fetch and push targets do not match, skipping." >&2
  elif ! command -v "$GH_BIN" >/dev/null 2>&1; then
    echo "[agent-worktree-prune] Remote merged-PR pass: gh unavailable, skipping." >&2
  else
    # Snapshot ordinary tracking refs before the network queries. Use these
    # exact old values as CAS guards; they may predate the final remote tip.
    _rmp_fetch_refs="$(git -C "$repo_root" config --get-all remote.origin.fetch 2>/dev/null || true)"
    if _rmp_all_fetch="$(git -C "$repo_root" config --get-regexp '^remote\..*\.fetch$' 2>/dev/null)" &&
       _rmp_tracking_raw="$(git -C "$repo_root" for-each-ref \
      --format='%(objectname) %(refname) %(symref)' refs/remotes 2>/dev/null)"; then
      while IFS=' ' read -r _rmp_sha _rmp_tracking_ref _rmp_symref; do
        if [[ "$_rmp_sha" =~ ^[0-9a-f]{40}$ && "$_rmp_tracking_ref" == refs/remotes/* && -z "$_rmp_symref" ]]; then
          _rmp_tracking_shas["$_rmp_tracking_ref"]="$_rmp_sha"
        fi
      done <<< "$_rmp_tracking_raw"
    fi
    _rmp_open_raw=""
    # Fork heads can also have open PRs against the parent or network root.
    if _rmp_network="$("$GH_BIN" api --hostname "${_rmp_origin%%/*}" "repos/${_rmp_origin#*/}" \
      --jq 'if .fork == false then (if (.forks_count // 0) > 0 then "has-forks" else "standalone" end) elif .fork and .parent.full_name and .source.full_name then [.parent.full_name,.source.full_name] | unique[] else error("unknown fork network") end' 2>/dev/null)" &&
       _rmp_upstreams="$(
         while IFS= read -r _rmp_name; do
           [[ "$_rmp_name" != standalone && "$_rmp_name" != has-forks ]] || continue
           [[ "$_rmp_name" =~ ^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ ]] || exit 1
           echo "${_rmp_origin%%/*}/$_rmp_name"
         done <<< "$_rmp_network"
       )" && _rmp_open_raw="$(
      cd "$repo_root" || exit 1
      "$GH_BIN" pr list --repo "$_rmp_origin" --state open --limit "$OPEN_PR_LOOKUP_LIMIT" \
        --json headRefName,baseRefName --jq '.[] | "\(.headRefName) \(.baseRefName)"' 2>/dev/null || exit 1
      while IFS= read -r _rmp_upstream; do
        [[ -n "$_rmp_upstream" ]] || continue
        "$GH_BIN" pr list --repo "$_rmp_upstream" --state open --limit "$OPEN_PR_LOOKUP_LIMIT" \
          --json headRefName --jq '.[].headRefName' 2>/dev/null || exit 1
      done <<< "$_rmp_upstreams"
    )"; then
      # Sibling forks can hold open PRs from these heads that no listed
      # repository shows, so remote-only agent/work refs stay in fork networks.
      [[ "$_rmp_network" == standalone ]] || _rmp_fork_network=1
      _rmp_open_count=0
      if [[ -n "$_rmp_open_raw" ]]; then
        while IFS=' ' read -r _rmp_ob _rmp_open_base; do
          [[ -z "$_rmp_ob" ]] && continue
          _rmp_open_pr_set["$_rmp_ob"]=1
          if [[ -n "$_rmp_open_base" ]]; then
            _rmp_open_pr_set["$_rmp_open_base"]=1
          fi
          _rmp_open_count=$((_rmp_open_count + 1))
        done <<< "$_rmp_open_raw"
      fi
      if (( _rmp_open_count >= OPEN_PR_LOOKUP_LIMIT )); then
        echo "[agent-worktree-prune] Remote merged-PR pass: open-PR list may be truncated, skipping pass." >&2
      else
        _rmp_pass_ok=1
      fi
    else
      echo "[agent-worktree-prune] Remote merged-PR pass: open-PR lookup failed, skipping." >&2
    fi
  fi

  if [[ "$_rmp_pass_ok" -eq 1 ]]; then
    # One merged-PR query. With --branch, look up even older merges directly
    # instead of searching only the most recent batch.
    declare -A _rmp_merged_shas=()
    _rmp_head_args=()
    if [[ -n "$TARGET_BRANCH" ]]; then
      _rmp_head_args=(--head "$TARGET_BRANCH")
    fi
    _rmp_merged_raw=""
    if _rmp_merged_raw="$(
      cd "$repo_root" && "$GH_BIN" pr list --repo "$_rmp_origin" --state merged \
        "${_rmp_head_args[@]}" \
        --limit "$MERGED_PR_LOOKUP_LIMIT" \
        --json headRefName,headRefOid,isCrossRepository \
        --jq '.[] | select(.isCrossRepository == false) | "\(.headRefName) \(.headRefOid)"' 2>/dev/null
    )"; then
      if [[ -n "$_rmp_merged_raw" ]]; then
        while IFS=' ' read -r _rmp_mb _rmp_moid; do
          [[ -z "$_rmp_mb" || -z "$_rmp_moid" ]] && continue
          # Build a space-separated list with boundary spaces so membership
          # checks work safely: " sha1 sha2 ".
          _rmp_merged_shas["$_rmp_mb"]="${_rmp_merged_shas[$_rmp_mb]:-} ${_rmp_moid} "
        done <<< "$_rmp_merged_raw"
      fi
    fi

    # Batch fetch: current remote branch SHAs from one ls-remote call.
    declare -A _rmp_remote_shas=()
    if _rmp_heads="$(remote_pr_git ls-remote --heads "$_rmp_remote" 2>/dev/null)"; then
      while IFS=$'\t' read -r _rmp_sha _rmp_ref; do
        [[ "$_rmp_ref" == refs/heads/* && "$_rmp_sha" =~ ^[0-9a-f]{40}$ ]] || continue
        _rmp_rb="${_rmp_ref#refs/heads/}"
        [[ -n "$_rmp_rb" ]] && _rmp_remote_shas["$_rmp_rb"]="$_rmp_sha"
      done <<< "$_rmp_heads"
      remote_pr_retry_tracking_refs
    else
      echo "[agent-worktree-prune] Remote merged-PR pass: failed to enumerate branches, skipping." >&2
    fi

    _rmp_protected_raw="${GUARDEX_PROTECTED_BRANCHES:-$(git -C "$repo_root" config --get multiagent.protectedBranches 2>/dev/null || true)}"

    # Process each remote branch.
    for _rmp_b in "${!_rmp_remote_shas[@]}"; do
      [[ -z "$_rmp_b" ]] && continue
      # Respect --branch filter (agent/* only due to existing validation, but
      # applied here so a targeted run is consistent across all passes).
      if [[ -n "$TARGET_BRANCH" && "$_rmp_b" != "$TARGET_BRANCH" ]]; then
        continue
      fi
      # Protected names: never delete.
      case "$_rmp_b" in
        main|master|trunk|dev|develop|staging|stage|production|prod|stable|gh-pages|release/*|releases/*) continue ;;
      esac
      [[ "$_rmp_b" == "$BASE_BRANCH" ]] && continue
      # Repo-configured protected branches (what `gx protect add` writes).
      _rmp_is_prot=0
      for _rmp_prot in ${_rmp_protected_raw//,/ }; do
        [[ "$_rmp_b" == "$_rmp_prot" ]] && { _rmp_is_prot=1; break; }
      done
      [[ "$_rmp_is_prot" -eq 1 ]] && continue
      if [[ "$_rmp_fork_network" -eq 1 && ( "$_rmp_b" == agent/* || "$_rmp_b" == work/* ) ]]; then
        echo "[agent-worktree-prune] Preserved remote branch: fork network, open PRs in other forks cannot be ruled out: ${_rmp_b}" >&2
        continue
      fi
      # Branch checked out in a local worktree → preserve.
      if branch_has_worktree "$_rmp_b"; then
        continue
      fi
      # Open PR → preserve (skipped_open_pr already counts agent/* skips above;
      # count non-agent ones here too).
      if [[ -n "${_rmp_open_pr_set[$_rmp_b]:-}" ]]; then
        skipped_open_pr=$((skipped_open_pr + 1))
        echo "[agent-worktree-prune] Skipping open-PR remote branch: ${_rmp_b}"
        continue
      fi
      # Only delete when merged-PR headRefOid exactly equals the remote sha.
      # A branch that received new commits after the PR merged is preserved.
      _rmp_remote_sha="${_rmp_remote_shas[$_rmp_b]}"
      [[ -n "$_rmp_remote_sha" ]] || continue
      _rmp_oids="${_rmp_merged_shas[$_rmp_b]:-}"
      [[ -n "${_rmp_oids// /}" ]] || continue
      _rmp_found=0
      for _rmp_oid in ${_rmp_oids}; do
        [[ "$_rmp_oid" =~ ^[0-9a-f]{40}$ ]] || continue
        if [[ "$_rmp_remote_sha" == "$_rmp_oid" ]]; then
          _rmp_found=1
          break
        fi
      done
      if [[ "$_rmp_found" -ne 1 ]]; then
        # Remote sha advanced past the merged PR head → preserve.
        continue
      fi
      # Out of capacity: skip before the per-branch API rechecks.
      if [[ "$MAX_BRANCHES" -gt 0 && "$processed_branches" -ge "$MAX_BRANCHES" ]]; then
        skipped_limited=$((skipped_limited + 1))
        echo "[agent-worktree-prune] Skipping branch limit: ${_rmp_b}"
        continue
      fi
      # Cut the gap between the batch open-PR snapshot and deletion. The
      # lease protects branch changes; GitHub's PR state is not part of it.
      if ! remote_pr_has_no_open_pr "$_rmp_b"; then
        echo "[agent-worktree-prune] Preserved remote branch: open PR or PR recheck unavailable: ${_rmp_b}" >&2
        continue
      fi
      remote_pr_unowned "$repo_root" "$_rmp_b" || continue
      # Respect --max-branches.
      if ! reserve_branch_slot "$_rmp_b"; then
        echo "[agent-worktree-prune] Skipping branch limit: ${_rmp_b}"
        continue
      fi
      # Dry-run: report without acting.
      if [[ "$DRY_RUN" -eq 1 ]]; then
        echo "[agent-worktree-prune] [dry-run] Would delete remote merged-PR branch: ${_rmp_b}"
        continue
      fi
      # Delete remote with force-with-lease so a concurrent push since the
      # merge is detected and the branch is preserved rather than deleted.
      if remote_pr_git push \
          --force-with-lease="refs/heads/${_rmp_b}:${_rmp_remote_sha}" \
          "$_rmp_remote" ":refs/heads/${_rmp_b}" --no-follow-tags --recurse-submodules=no >/dev/null 2>&1; then
        removed_branches=$((removed_branches + 1))
        echo "[agent-worktree-prune] Deleted remote merged-PR branch: ${_rmp_b}"
        remote_pr_prune_tracking_refs "$_rmp_b"
        # Local branches are left to the ownership-aware local pass.
      else
        echo "[agent-worktree-prune] Preserved advanced remote branch: ${_rmp_b}" >&2
      fi
    done
  fi
fi

if [[ "$pressure_only" != 1 ]]; then run_cmd git -C "$repo_root" worktree prune; fi

# ── Dependency snapshot retention ────────────────────────────────────────────
# <git-common-dir>/gx-dependency-snapshots holds full copies of node_modules &
# co., one per lockfile/content key. They are a cache (consumers copy out of
# them, nothing links in), but nothing ever deleted one: field 2026-11-18,
# 4 x 1.6 GB in a single repo. Keep the newest KEEP and any used within
# MAX_AGE_DAYS; mirrors pruneSnapshots() in src/scaffold/dependency-store.js.
prune_dependency_snapshots() {
  local store="${repo_common_dir}/gx-dependency-snapshots"
  [[ -d "$store" && ! -L "$store" ]] || return 0
  local keep="${GUARDEX_DEPENDENCY_SNAPSHOT_KEEP:-2}"
  local max_age_days="${GUARDEX_DEPENDENCY_SNAPSHOT_MAX_AGE_DAYS:-14}"
  [[ "$keep" =~ ^[0-9]+$ ]] || keep=2
  [[ "$max_age_days" =~ ^[0-9]+$ ]] || max_age_days=14
  local now cutoff index=0 mtime name dir
  now="$(date +%s)"
  cutoff=$((now - max_age_days * 86400))
  while IFS=$'\t' read -r mtime name; do
    [[ "$name" =~ ^[0-9a-f]{64}-[0-9a-f]{64}$ ]] || continue
    index=$((index + 1))
    [[ "$index" -le "$keep" ]] && continue
    [[ "${mtime%.*}" -ge "$cutoff" ]] && continue
    dir="${store}/${name}"
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    # A provision that reused it since the listing has touched it: still in use.
    [[ "$(stat -c %Y -- "$dir" 2>/dev/null || echo "$now")" -lt "$cutoff" ]] || continue
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[agent-worktree-prune] [dry-run] Would remove unused dependency snapshot: ${dir}"
      report_dry_run_storage candidate 'unused dependency snapshot' "$dir"
      continue
    fi
    # Sealed read-only on creation.
    chmod -R u+w -- "$dir" 2>/dev/null || true
    if rm -rf -- "$dir" 2>/dev/null; then
      removed_snapshots=$((removed_snapshots + 1))
      echo "[agent-worktree-prune] Removed unused dependency snapshot: ${dir}"
    else
      echo "[agent-worktree-prune] Warning: could not remove dependency snapshot: ${dir}" >&2
    fi
  done < <(find "$store" -mindepth 1 -maxdepth 1 -type d -printf '%T@\t%f\n' 2>/dev/null | sort -rn || true)

  # Staging directories of provisions that died (a live one is seconds old).
  if [[ "$DRY_RUN" -ne 1 ]]; then
    while IFS= read -r -d '' dir; do
      [[ -d "$dir" && ! -L "$dir" ]] || continue
      chmod -R u+w -- "$dir" 2>/dev/null || true
      rm -rf -- "$dir" 2>/dev/null || true
    done < <(find "$store" -mindepth 1 -maxdepth 1 -type d -name '.snapshot-*' -mmin +1440 -print0 2>/dev/null || true)
  fi
  return 0
}
removed_snapshots=0
if [[ "$pressure_only" != 1 ]]; then prune_dependency_snapshots; fi

echo "[agent-worktree-prune] Summary: base=${BASE_BRANCH}, idle_minutes=${IDLE_MINUTES}, removed_worktrees=${removed_worktrees}, removed_branches=${removed_branches}, skipped_active=${skipped_active}, skipped_dirty=${skipped_dirty}, skipped_open_pr=${skipped_open_pr}, skipped_recent=${skipped_recent}, skipped_limited=${skipped_limited}, skipped_broken=${skipped_broken}, removed_snapshots=${removed_snapshots}"
if [[ "$relocated_foreign" -gt 0 || "$skipped_foreign" -gt 0 ]]; then
  echo "[agent-worktree-prune] Foreign routing: relocated=${relocated_foreign}, skipped=${skipped_foreign}"
fi
if [[ "$skipped_active" -gt 0 ]]; then
  echo "[agent-worktree-prune] Tip: leave active agent worktree directories, then run this command again for full cleanup." >&2
fi
if [[ "$skipped_broken" -gt 0 ]]; then
  echo "[agent-worktree-prune] Tip: broken worktrees (no .git) were left alone. Check their content, delete the directory, then run 'git worktree prune'." >&2
fi
if [[ "$skipped_dirty" -gt 0 ]]; then
  echo "[agent-worktree-prune] Tip: dirty worktrees were preserved. Clean/finish them first, or pass --force-dirty to remove anyway." >&2
fi
if [[ "$IDLE_SECONDS" -gt 0 && "$skipped_recent" -gt 0 ]]; then
  echo "[agent-worktree-prune] Tip: recent branches were preserved by --idle-minutes=${IDLE_MINUTES}. Re-run later or lower the threshold." >&2
fi
