#!/bin/sh
# Installs or updates PopOS:
#   curl -fsSL https://github.com/hdoria/popos/releases/latest/download/install.sh | sh
#
# On a Mac with Apple silicon: the app (signed and notarized by Apple) goes into Applications; the
# "from the internet" mark is cleared all the same. A Tucano on the same computer
# is another app: nothing here closes it or touches its files.
# On Linux: the .deb with apt (Ubuntu, Debian and their family), else the AppImage
# in ~/.local/bin with an entry in the applications menu.
#
# On Windows: install.ps1, in PowerShell (this says so).
#
# For testing a build before it is released (then the app doesn't open):
# TUCANO_ZIP (Mac), TUCANO_DEB or TUCANO_APPIMAGE (Linux; a URL or a local file)
# and TUCANO_DEST, another folder. TUCANO_APPIMAGE=1 picks the AppImage over the .deb.
set -e
REPO=hdoria/popos
LATEST="https://github.com/$REPO/releases/latest/download"

# Messages in Portuguese on a system set to Portuguese, in English otherwise.
case "${LANG:-}" in pt*) PT=1 ;; *) PT= ;; esac
say() { if [ -n "$PT" ]; then echo "$1"; else echo "$2"; fi; }
fail() { say "$1" "$2" >&2; exit 1; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
fetch() { # fetch <url or file> <to>
  case "$1" in
    http*) curl -fL --progress-bar -o "$2" "$1" ;;
    *) cp "$1" "$2" ;;
  esac
}

install_mac() {
  # uname says x86_64 in a Terminal running under Rosetta, so ask the chip.
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] ||
    fail "O PopOS precisa de um Mac com chip Apple. Neste Mac, abra o endereço do servidor no navegador." "PopOS needs a Mac with Apple silicon. On this Mac, open the server's address in the browser."
  ZIP="${TUCANO_ZIP:-$LATEST/popos-mac-arm64.zip}"
  DEST="${TUCANO_DEST:-/Applications}"
  [ -w "$DEST" ] || [ -n "$TUCANO_DEST" ] || DEST="$HOME/Applications"
  mkdir -p "$DEST"
  APP="$DEST/PopOS.app"

  say "Baixando o PopOS…" "Downloading PopOS…"
  fetch "$ZIP" "$TMP/popos.zip"
  ditto -x -k "$TMP/popos.zip" "$TMP/app"
  [ -d "$TMP/app/PopOS.app" ] || fail "O arquivo baixado não tem o PopOS.app." "The download doesn't contain PopOS.app."

  # Copying over a running app leaves it unable to quit normally: close it first.
  running() { pgrep -f "$APP/Contents/MacOS/PopOS\$" >/dev/null; }
  if running; then
    say "Fechando o app aberto…" "Closing the running app…"
    osascript -e 'with timeout of 20 seconds' -e 'tell application id "br.com.popcode.popos.desktop" to quit' -e 'end timeout' >/dev/null 2>&1 || true
    for _ in $(seq 1 30); do running || break; sleep 1; done
    running && fail "O app não fechou. Feche com ⌘Q e rode de novo." "The app didn't close. Quit it with ⌘Q and run this again."
  fi

  rm -rf "$APP"
  ditto "$TMP/app/PopOS.app" "$APP"
  xattr -r -d com.apple.quarantine "$APP" >/dev/null 2>&1 || true
  say "Instalado em $APP" "Installed in $APP"
  [ -n "$TUCANO_DEST" ] || open "$APP"
}

install_linux() {
  # The files carry each format's name for the architecture (amd64 .deb, x86_64 AppImage).
  case "$(uname -m)" in
    x86_64 | amd64) DEB=amd64 IMG=x86_64 ;;
    aarch64 | arm64) DEB=arm64 IMG=arm64 ;;
    *) fail "O PopOS roda em Linux x64 ou ARM64, não em $(uname -m)." "PopOS runs on x64 or ARM64 Linux, not on $(uname -m)." ;;
  esac

  # Replacing a running app's files leaves it broken: close it first (it quits on SIGTERM).
  # Only the app itself: a command line that starts with its path.
  running() { pgrep -f '^/opt/PopOS/popos( |$)' >/dev/null || pgrep -f '^[^ ]*/PopOS\.AppImage( |$)' >/dev/null; }
  if running && [ -z "$TUCANO_DEST" ]; then
    say "Fechando o app aberto…" "Closing the running app…"
    pkill -TERM -f '^/opt/PopOS/popos( |$)' 2>/dev/null || true
    pkill -TERM -f '^[^ ]*/PopOS\.AppImage( |$)' 2>/dev/null || true
    for _ in $(seq 1 30); do running || break; sleep 1; done
    running && fail "O app não fechou. Encerre o PopOS (ícone na bandeja › Encerrar) e rode de novo." "The app didn't close. Quit PopOS (tray icon › Quit) and run this again."
  fi

  if [ -z "${TUCANO_APPIMAGE:-}" ] && command -v apt-get >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1; then
    say "Baixando o PopOS (.deb)…" "Downloading PopOS (.deb)…"
    fetch "${TUCANO_DEB:-$LATEST/popos-linux-$DEB.deb}" "$TMP/popos.deb"
    chmod 644 "$TMP/popos.deb"
    chmod 755 "$TMP"
    SUDO=
    if [ "$(id -u)" != 0 ]; then
      command -v sudo >/dev/null 2>&1 || fail "Precisa de sudo pra instalar o .deb. Rode como root, ou use TUCANO_APPIMAGE=1." "Installing the .deb needs sudo. Run as root, or use TUCANO_APPIMAGE=1."
      SUDO=sudo
      say "Instalando (o sistema pede a sua senha)…" "Installing (the system asks for your password)…"
    fi
    $SUDO apt-get install -y "$TMP/popos.deb"
    APP=/opt/PopOS/popos
  else
    DEST="${TUCANO_DEST:-$HOME/.local/bin}"
    mkdir -p "$DEST"
    APP="$DEST/PopOS.AppImage"
    case "${TUCANO_APPIMAGE:-}" in "" | 1) SRC="$LATEST/popos-linux-$IMG.AppImage" ;; *) SRC="$TUCANO_APPIMAGE" ;; esac
    say "Baixando o PopOS (AppImage)…" "Downloading PopOS (AppImage)…"
    fetch "$SRC" "$TMP/PopOS.AppImage"
    chmod +x "$TMP/PopOS.AppImage"
    mv -f "$TMP/PopOS.AppImage" "$APP"
    if [ -z "$TUCANO_DEST" ]; then
      # In the applications menu, with its icon (the AppImage's own, by its path).
      ICON="$HOME/.local/share/icons/popos.png"
      mkdir -p "$(dirname "$ICON")" "$HOME/.local/share/applications"
      PNG=usr/share/icons/hicolor/1024x1024/apps/popos.png
      (cd "$TMP" && env -u APPIMAGE_EXTRACT_AND_RUN "$APP" --appimage-extract "$PNG" >/dev/null 2>&1 && cp "squashfs-root/$PNG" "$ICON") || ICON=popos
      cat > "$HOME/.local/share/applications/popos.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=PopOS
Comment=Your team of AI agents, on your company's server
Exec="$APP" %U
Icon=$ICON
Terminal=false
Categories=Utility;
StartupWMClass=PopOS
EOF
      command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
    fi
  fi
  say "Instalado: $APP" "Installed: $APP"
  if [ -z "$TUCANO_DEST" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    nohup "$APP" >/dev/null 2>&1 &
  fi
}

case "$(uname -s)" in
  Darwin) install_mac ;;
  Linux) install_linux ;;
  MINGW* | MSYS* | CYGWIN*) fail "No Windows, instale pelo PowerShell: irm $LATEST/install.ps1 | iex" "On Windows, install from PowerShell: irm $LATEST/install.ps1 | iex" ;;
  *) fail "O PopOS roda no macOS, no Linux e no Windows." "PopOS runs on macOS, Linux and Windows." ;;
esac
