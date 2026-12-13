#!/bin/bash
# Installs the ForeverGearLab Companion on a Mac from forevergearlab.com:
#   curl -fsSL https://forevergearlab.com/downloads/companion/install-mac.sh | bash
# A file curl downloads is not marked as "from the internet", so macOS opens the app
# without the unverified-developer warning. It goes to /Applications (or ~/Applications).
set -euo pipefail
BASE="https://forevergearlab.com/api/dl"  # counted, then sent on to downloads/companion/
case "$(uname -m)" in
  arm64) DMG="ForeverGearLab-Companion-mac-arm64.dmg"; KEY="companion-mac-arm64" ;;
  *) DMG="ForeverGearLab-Companion-mac-x64.dmg"; KEY="companion-mac-x64" ;;
esac
APP="ForeverGearLab Companion.app"
TMP="$(mktemp -d)"
MOUNT="$TMP/mount"
trap 'hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
echo "Downloading $DMG…"
curl -fL --progress-bar "$BASE/$KEY" -o "$TMP/$DMG"
mkdir -p "$MOUNT"
hdiutil attach "$TMP/$DMG" -nobrowse -readonly -mountpoint "$MOUNT" -quiet
DEST="/Applications"
[ -w "$DEST" ] || DEST="$HOME/Applications"
mkdir -p "$DEST"
pkill -f "$APP/Contents/MacOS" 2>/dev/null || true
rm -rf "${DEST:?}/$APP"
cp -R "$MOUNT/$APP" "$DEST/"
xattr -dr com.apple.quarantine "$DEST/$APP" 2>/dev/null || true
echo "Installed in $DEST. Opening the ForeverGearLab Companion…"
open "$DEST/$APP"
