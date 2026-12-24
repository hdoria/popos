#!/bin/sh
# Installs the built app in /Applications. Copying over a running app leaves
# it unable to quit normally, so it is closed first (after its replies end).
# A Tucano on the same Mac is another app, and stays as it is.
# The app is replaced whole: copying over it would keep files a newer build
# no longer has, and macOS then rejects the app's signature.
set -e
APP=/Applications/PopOS.app
BUILT="$HOME/Library/Caches/popos/dist/mac-arm64/PopOS.app"
running() { pgrep -f "$APP/Contents/MacOS/PopOS\$" >/dev/null; }
if running; then
  echo "Closing the running app…"
  osascript -e 'with timeout of 20 seconds' -e 'tell application id "br.com.popcode.popos.desktop" to quit' -e 'end timeout' >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do running || break; sleep 1; done
  if running; then echo "The app did not close. Quit it with ⌘Q and run this again." >&2; exit 1; fi
fi
STAGED="$APP.installing"
rm -rf "$STAGED"
ditto "$BUILT" "$STAGED"
rm -rf "$APP"
mv "$STAGED" "$APP"
echo "Installed in $APP"
