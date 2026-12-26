#!/bin/bash
# Checks the types of the whole app (the Store and the screens, with the Core), for the simulator.
# Needs no simulator, no signing and no .xcodeproj. The CI runs it after the Core's `swift test`.
# Usage: scripts/typecheck.sh
set -eo pipefail
cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"

if ! SDK="$(xcrun --sdk iphonesimulator --show-sdk-path 2>/dev/null)"; then
  echo "error: no iOS simulator SDK in $DEVELOPER_DIR. Install Xcode, or point DEVELOPER_DIR at one that has it." >&2
  exit 1
fi
IOS="$(sed -n 's/^ *iOS: *"\([0-9.]*\)".*/\1/p' project.yml)"
if [ -z "$IOS" ]; then
  echo "error: no options.deploymentTarget.iOS in mobile/ios/project.yml" >&2
  exit 1
fi

OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
export TMPDIR="$OUT" # the compiler leaves files of its own there when it finds an error

echo "$(xcrun swiftc --version 2>/dev/null | head -1), $(basename "$SDK"), iOS $IOS and later"

# DEBUG as in a development build, which has code a Release one doesn't.
check() {
  xcrun swiftc -sdk "$SDK" -target "$(uname -m)-apple-ios$IOS-simulator" \
    -swift-version 6 -strict-concurrency=complete -D DEBUG -wmo "$@"
}

# `swift test` builds the Core for the Mac, and a module for one platform doesn't load in another.
check -emit-module -module-name TucanoCore -emit-module-path "$OUT/TucanoCore.swiftmodule" \
  Core/Sources/TucanoCore/*.swift

# -emit-sil and not -typecheck: a value sent across actors and a missing return only show up there.
check -emit-sil -o /dev/null -module-name Tucano -I "$OUT" Tucano/*.swift
echo "Types OK"
