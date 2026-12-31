#!/usr/bin/env bash
# gx-merge-guard: @STAMP@
# Stands before gh, so that nothing is merged into a chosen repository without a green status on that commit. Everything
# else goes to the real gh unchanged. `gx merge-guard install` puts it in place, `gx merge-guard remove` takes it away.
self=${BASH_SOURCE[0]}
[ ! -L "$self" ] || self=$(readlink -f -- "$self")
case $self in /*) ;; */*) self=$PWD/$self ;; *) self=$(type -P -- "$self") ;; esac
here=${self%/*}
real=$here/gh-real
[ -x "$real" ] || [ /usr/bin/gh -ef "$self" ] || real=/usr/bin/gh
[ -x "$real" ] || { echo "[gh-guard] the real gh is missing ($here/gh-real)" >&2; exit 127; }
# What gh starts (extensions, the sign-in of git) finds gh by this name: it must be the guard, and still exist when that is taken off.
export GH_PATH=$self
# Under its own name: a version manager puts one program in place of many and looks at the name.
real() { exec -a gh "$real" "$@"; }

# Could it be a merge? Only words, no other program: this runs before every gh command. An alias of gh can hide one too.
config=${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}/config.yml
aliases=''; [ ! -r "$config" ] || aliases=$(< "$config")
words="$* $aliases"
shopt -s nocasematch
[[ $words == *merge* || $words == *graphql* || ( $words == *api* && $* == *%* ) ]] || real "$@"
shopt -u nocasematch

home=$here/.gx-merge-guard/@STAMP@
# The node of the installation first: the one in PATH may belong to a version manager that is not active here.
node=$here/.gx-merge-guard/node
[ -x "$node" ] || node=$(type -P node)
folder='' code=3 # no node or no helper: the guard did not run
if [ -n "$node" ] && [ -f "$home/merge-guard/decide.js" ]; then
  folder=$(mktemp -d 2> /dev/null) || folder=''
  NODE_OPTIONS='' "$node" "$home/merge-guard/decide.js" "$real" "$folder" "$@"
  code=$?
fi
if [ "$code" = 0 ]; then
  if [ -n "$folder" ] && [ -f "$folder/args" ]; then
    args=()
    while IFS= read -r -d '' arg; do args+=("$arg"); done < "$folder/args"
    if [ -f "$folder/stdin" ]; then
      exec 3< "$folder/stdin"; rm -rf "${folder:?}"
      real "${args[@]}" <&3 3<&-
    fi
    set -- "${args[@]}"
  fi
  [ -z "$folder" ] || rm -rf "$folder"
  real "$@"
fi
[ -z "$folder" ] || rm -rf "$folder"
[ "$code" != 10 ] || exit 1
# The guard itself did not decide (no node, a full disk). What cannot be a merge goes on; what may be one does not.
shopt -s nocasematch
maybe=''
for arg; do case $arg in merge | api) maybe=1 ;; esac; done
[[ -n $maybe || $aliases == *merge* || $aliases == *api* ]] || real "$@"
echo "[gh-guard] NOT DONE: this may be a merge, and the guard could not run (node or its helper missing, or no space for a temporary file)." >&2
echo "[gh-guard] Repair it with: gx merge-guard install. Or the owner merges on github.com. Going around this guard is not allowed." >&2
exit 1
