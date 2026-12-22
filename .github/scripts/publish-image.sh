#!/usr/bin/env bash
# The server image's one tag (.github/workflows/docker.yml), given once and never moved.
#   publish-image.sh check <image>:<tag>                    fails when it is published, or when nobody can tell
#   publish-image.sh publish <image>:<tag> <digest>...      gives the tag to these builds and says its digest; run
#                                                           again with the same builds it only says it, with others it fails
set -euo pipefail

mode="$1" ref="$2"
shift 2
image="${ref%:*}"
fail() { echo "::error::$1" >&2; exit 1; }

# Prints the tag's index, or nothing when the tag is free. Any answer that isn't a clear "no such image" fails:
# a network or registry failure must not read as free.
published() {
  local said package
  if said="$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' 2>&1)"; then
    echo "$said"
    return
  fi
  case "$said" in *': not found'*) return ;; esac
  # Before its first image the package doesn't exist, and the registry may refuse instead of saying so. Asked only
  # before the builds, where a wrong "free" costs a build: GitHub may also say 404 for a package it won't show. When
  # publishing, the builds are already in the package, so only the registry's own answer counts.
  if [ "$mode" = check ] && grep -qE '40[13] |denied' <<< "$said"; then
    if ! package="$(gh api "users/$(cut -d/ -f2 <<< "$image")/packages/container/${image##*/}" 2>&1)"; then
      case "$package" in *'HTTP 404'*) return ;; esac
    fi
  fi
  echo "$said" >&2
  fail "Couldn't tell whether $ref is published"
}

now="$(published)"
if [ "$mode" = check ]; then
  [ -z "$now" ] || fail "$ref is already published"
  exit 0
fi

[ $# -gt 0 ] || fail 'No builds to publish'
for build in "$@"; do [[ "$build" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Not a build's digest: '$build'"; done
wanted="$(printf '%s\n' "$@" | sort)"
if [ -z "$now" ]; then
  docker buildx imagetools create --tag "$ref" "${@/#/$image@}"
  now="$(published)"
  [ -n "$now" ] || fail "$ref was published, but the registry doesn't show it yet. Run this job again"
fi
[ "$(jq -r '.manifests[].digest' <<< "$now" | sort)" = "$wanted" ] || fail "$ref is already published with other builds"
digest="$(jq -r .digest <<< "$now")"
case "$digest" in sha256:*) ;; *) fail "No digest for $ref" ;; esac
echo "$ref@$digest"
