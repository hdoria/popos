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
  # Before its first image the package doesn't exist, and the registry may refuse instead of saying so.
  if ! package="$(gh api "users/$(cut -d/ -f2 <<< "$image")/packages/container/${image##*/}" 2>&1)"; then
    case "$package" in *'HTTP 404'*) return ;; esac
  fi
  echo "$said" >&2
  fail "Couldn't tell whether $ref is published"
}

now="$(published)"
if [ "$mode" = check ]; then
  [ -z "$now" ] || fail "$ref is already published"
  exit 0
fi

wanted="$(printf '%s\n' "$@" | sort)"
if [ -z "$now" ]; then
  docker buildx imagetools create --tag "$ref" "${@/#/$image@}"
  now="$(published)"
fi
[ "$(jq -r '.manifests[].digest' <<< "$now" | sort)" = "$wanted" ] || fail "$ref is already published with other builds"
digest="$(jq -r .digest <<< "$now")"
case "$digest" in sha256:*) ;; *) fail "No digest for $ref" ;; esac
echo "$ref@$digest"
