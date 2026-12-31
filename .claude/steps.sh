#!/usr/bin/env bash
id=1231-181936-gx-merge-guard-eb52 max=40
# A hook after each tool call: at the limit it asks the worker to hand over, and every 5 calls again. It never fails a call.
count=${TMPDIR:-/tmp}/fcc-cloud-steps-$id
rested() { (( $(date +%s) - $(stat -c %Y "$count.beat" 2>/dev/null || echo 0) >= 300 )); }
# A sign of life for the computer that waits: a commit without files on a branch of its own. What it has sent is kept in .sent, for
# when the branch is gone or another session's, this one's job is over or was given to that one, and it stays silent.
beat() {  # STEP
  local ref=refs/heads/fcc-cloud/$id-beat there new
  cd -- "${CLAUDE_PROJECT_DIR:?}" && exec 9>> "$count.lock" && flock -n 9 && rested && touch "$count.beat" || return
  there=$(timeout 30 git ls-remote origin "$ref") || return
  there=${there%%[[:space:]]*}
  if [[ -z $there ]]; then [[ ! -e $count.arrived ]] || return
  elif [[ -s $count.sent ]]; then grep -qxF "$there" "$count.sent" || return; fi
  new=$(GIT_AUTHOR_NAME=fcc-cloud GIT_AUTHOR_EMAIL=fcc-cloud@localhost GIT_COMMITTER_NAME=fcc-cloud GIT_COMMITTER_EMAIL=fcc-cloud@localhost \
    git commit-tree $([[ -z $there || ! -s $count.sent ]] || echo "-p $there") -m "beat $1" "$(git hash-object -w -t tree /dev/null)") || return
  echo "$new" >> "$count.sent"
  timeout 30 git push -q --no-verify --force-with-lease="$ref:$there" origin "$new:$ref" && touch "$count.arrived"
}
if [[ ${1:-} == beat ]]; then export GIT_TERMINAL_PROMPT=0; beat "$2"; exit 0; fi
cat > /dev/null 2>&1   # what the hook is told is not used
[[ ${1:-} == failed ]] || printf . >> "$count" 2>/dev/null   # a byte for each call: calls that end together do not lose one
n=$(stat -c %s "$count" 2>/dev/null)
! rested || setsid -f bash "$0" beat "${n:-0}" > /dev/null 2>&1 < /dev/null
[[ ${1:-} != failed && -n $n ]] && (( max > 0 )) 2>/dev/null || exit 0
(( n >= max && (n - max) % 5 == 0 )) || exit 0
printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"STEP LIMIT: %d tool calls are used. Unless you are done within a few more calls, finish now: commit what you have in job/, then end as the brief says, but with FCC-CLOUD %s more as the first line and a handover as the body (what is done, what is left, where things are), the USAGE line last, and push. Another session goes on from there."}}\n' "$n" "$id"
exit 0
