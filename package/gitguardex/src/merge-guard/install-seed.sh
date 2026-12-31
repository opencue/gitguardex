#!/usr/bin/env bash
# Puts scripts/gh-guard.sh in place of ~/.local/bin/gh; the real one stays beside it as gh-real. docs/merge-guard.md
#
#   scripts/install-gh-guard.sh            install, or bring up to date; can be run again at any time, also after an update of gh
#   scripts/install-gh-guard.sh --check    is it active? 0 yes, 1 no
#   scripts/install-gh-guard.sh --remove   everything back as it was
set -euo pipefail
from=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
bin=$HOME/.local/bin share=$HOME/.local/share/gx-merge-guard
gh=$bin/gh real=$bin/gh-real
is_guard() { [ -f "$1" ] && head -n 2 "$1" 2>/dev/null | grep -aq '^# gx-merge-guard:'; }
say() { echo "gh-guard: $1"; }

case ${1:-} in
  --check)
    if ! is_guard "$gh"; then
      if [ -e "$real" ]; then say "NOT active: an update of gh has replaced it. Run scripts/install-gh-guard.sh again."; else say 'NOT active: not installed.'; fi
      exit 1
    fi
    [ -x "$real" ] && [ -f "$share/merge-guard.mjs" ] || { say 'NOT complete: run scripts/install-gh-guard.sh again.'; exit 1; }
    first=$(command -v gh || true)
    [ "$first" = "$gh" ] || { say "NOT active here: PATH finds ${first:-no gh} before $gh."; exit 1; }
    say "active, before $("$real" --version | head -n 1)"
    cmp -s "$from/gh-guard.sh" "$gh" && cmp -s "$from/merge-guard.mjs" "$share/merge-guard.mjs" || say 'it is another version than the one in this folder; scripts/install-gh-guard.sh brings it up to date.'
    ;;
  --remove)
    if is_guard "$gh"; then
      [ -e "$real" ] || [ -L "$real" ] || { say "the real gh ($real) is missing: nothing changed."; exit 1; }
      mv -f "$real" "$gh"
    else
      # An update has already put a newer gh there, so the one kept is the older one.
      [ ! -e "$gh" ] || rm -f "$real"
    fi
    rm -rf "$share"
    say 'removed: gh is the real one again.'
    ;;
  '')
    command -v node > /dev/null || { say 'node is missing: nothing changed.'; exit 1; }
    mkdir -p "$share"
    if is_guard "$gh"; then
      [ -x "$real" ] || { say "the real gh ($real) is missing. Put it back there first."; exit 1; }
    else
      [ -x "$gh" ] || { say "there is no $gh: nothing changed."; exit 1; }
      [ ! -e "$real" ] || say 'gh has been updated since: the new one is kept as gh-real.'
      cp -P --preserve=all "$gh" "$real.$$"; mv -f "$real.$$" "$real"
    fi
    cp "$from/merge-guard.mjs" "$share/merge-guard.mjs.$$"; mv -f "$share/merge-guard.mjs.$$" "$share/merge-guard.mjs"
    # Where commits are read when the guard refuses outside a clone.
    git -C "$from" rev-parse --path-format=absolute --git-common-dir > "$share/clone" 2>/dev/null || rm -f "$share/clone"
    # Last, and as one step: there is a working gh at every moment.
    cp "$from/gh-guard.sh" "$gh.$$"; chmod 755 "$gh.$$"; mv -f "$gh.$$" "$gh"
    say "installed: $gh is guarded, the real one is $real."
    ;;
  *) sed -n '2,6p' "$0"; exit 2 ;;
esac
