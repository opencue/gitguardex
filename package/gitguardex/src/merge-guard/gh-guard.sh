#!/usr/bin/env bash
# gx-merge-guard: stands before gh, so that nothing is merged into owner/repo without a green gate on that commit.
# docs/merge-guard.md. Everything else goes to the real gh unchanged. scripts/install-gh-guard.sh puts it in place.
self=${BASH_SOURCE[0]}
[ ! -L "$self" ] || self=$(readlink -f -- "$self")
case $self in /*) ;; */*) self=$PWD/$self ;; *) self=$(type -P -- "$self") ;; esac
here=${self%/*}
real=$here/gh-real
[ -x "$real" ] || real=/usr/bin/gh
[ -x "$real" ] || { echo "[gh-guard] the real gh is missing ($here/gh-real)" >&2; exit 127; }
# What gh starts (extensions, the sign-in of git) finds gh by this name: it must be the guard, and still exist when that is taken off.
export GH_PATH=$self

# Could it be a merge? Only words, no other program: this runs before every gh command. An alias of gh can hide one too.
config=${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}/config.yml
words="$*"; [ ! -r "$config" ] || words+=$(< "$config")
shopt -s nocasematch
[[ $words == *merge* || $words == *graphql* || " $* " == *" api "*%* ]] || exec "$real" "$@"
shopt -u nocasematch

helper=$here/../share/gx-merge-guard/merge-guard.mjs
[ -f "$helper" ] || helper=$here/merge-guard.mjs
folder='' code=3 # no helper or no folder: the guard did not run
if [ -f "$helper" ] && folder=$(mktemp -d); then
  NODE_OPTIONS='' node "$helper" guard "$real" "$folder" "$@"
  code=$?
fi
if [ "$code" = 0 ] && [ -f "$folder/args" ]; then
  mapfile -d '' -t args < "$folder/args"
  if [ -f "$folder/stdin" ]; then
    exec 3< "$folder/stdin"; rm -rf "${folder:?}"
    exec "$real" "${args[@]}" <&3 3<&-
  fi
  rm -rf "${folder:?}"
  exec "$real" "${args[@]}"
fi
[ -z "$folder" ] || rm -rf "$folder"
[ "$code" != 1 ] || exit 1
# The guard itself did not run (no node, a full disk). What cannot be a merge goes on; what may be one does not.
shopt -s nocasematch
case " $* " in *" merge "* | *" api "* ) ;; *) [[ -r $config && $(< "$config") == *merge* ]] || exec "$real" "$@" ;; esac
echo "[gh-guard] NOT DONE: this may be a merge, and the guard could not run (node or merge-guard.mjs missing, or no space for a temporary file)." >&2
echo "[gh-guard] Repair it with scripts/install-gh-guard.sh, or the owner merges on github.com." >&2
exit 1
