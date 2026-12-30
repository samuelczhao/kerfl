#!/usr/bin/env bash
# Builds KerfL.app and installs it in ~/Applications (or $KERFL_APP_DIR). Run it with `bun run app`.
set -euo pipefail
cd "$(dirname "$0")/.."

build=dist
app="$build/KerfL.app"
dest="${KERFL_APP_DIR:-$HOME/Applications}/KerfL.app"
label=app.kerfl.engine

. scripts/signing.sh
choose_identity

rm -rf "$app" "$build/KerfL.iconset"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

echo "Compiling the engine"
bun build --compile --minify src/server/index.ts --outfile "$app/Contents/Resources/kerfl-engine" >/dev/null

echo "Compiling the window app"
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" -o "$app/Contents/MacOS/KerfL" mac/main.swift mac/notice.swift

echo "Drawing the icon"
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" -o "$build/make-icon" mac/make-icon.swift
"$build/make-icon" "$build/KerfL.iconset"
iconutil -c icns -o "$app/Contents/Resources/KerfL.icns" "$build/KerfL.iconset"

# KerfL Screen keeps its own signature from build to build: macOS ties its Screen Recording and
# Accessibility permissions to that signature, so it is rebuilt only when its source or its signer changes.
helper_hash=$(cat mac/screen-helper.swift mac/screen-tree.swift mac/ScreenInfo.plist | shasum -a 256 | cut -c1-16)
if [ "$sign_identity" != "-" ]; then helper_hash="$helper_hash-${sign_identity:0:8}"; fi
helper="$build/screen/$helper_hash/KerfL Screen.app"
if [ ! -d "$helper" ]; then
  echo "Compiling KerfL Screen"
  # It is kept only once it is signed, or a signature that was refused would leave an unsigned one for later builds.
  fresh="$build/screen-unsigned/KerfL Screen.app"
  rm -rf "$build/screen-unsigned"
  mkdir -p "$fresh/Contents/MacOS" "$fresh/Contents/Resources"
  swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos14.0" -o "$fresh/Contents/MacOS/kerfl-screen" mac/screen-helper.swift mac/screen-tree.swift
  cp mac/ScreenInfo.plist "$fresh/Contents/Info.plist"
  cp "$app/Contents/Resources/KerfL.icns" "$fresh/Contents/Resources/KerfL.icns"
  sign --identifier app.kerfl.screen "$fresh"
  rm -rf "$build/screen"
  mkdir -p "$(dirname "$helper")"
  mv "$fresh" "$helper"
fi
# How it is signed, for the engine, which starts only a KerfL Screen that fits. KerfL.app's signature covers this file.
screen_requirement=$(codesign -d -r- "$helper" 2>/dev/null | sed -nE 's/^(# )?designated => //p' || true)
if [ -z "$screen_requirement" ]; then echo "codesign does not say how KerfL Screen is signed." >&2; exit 1; fi
echo "$screen_requirement" > "$app/Contents/Resources/kerfl-screen.requirement"

version="0.1.$(git rev-list --count HEAD)"
sed "s/__VERSION__/$version/g" mac/Info.plist > "$app/Contents/Info.plist"
sign --identifier "$label" "$app/Contents/Resources/kerfl-engine"
sign "$app"

# KerfL Screen goes outside KerfL.app. For Screen Recording macOS goes by the outermost app around a program, whatever that
# program is signed as, and for Accessibility by the program's own app. Inside KerfL.app the user would have to switch on
# KerfL for the one and KerfL Screen for the other. A build for another folder keeps it there, beside its KerfL.app.
screen_dest="${KERFL_APP_DIR:-$HOME/Library/Application Support/KerfL}/KerfL Screen.app"
if ! diff -rq "$helper" "$screen_dest" >/dev/null 2>&1; then
  # Copied beside it first, so that a copy that fails halfway leaves the old one as it was.
  mkdir -p "$(dirname "$screen_dest")"
  rm -rf "$screen_dest.new"
  ditto "$helper" "$screen_dest.new"
  rm -rf "$screen_dest"
  mv "$screen_dest.new" "$screen_dest"
fi
if ! codesign --verify "-R=$screen_requirement" "$screen_dest"; then
  echo "KerfL Screen in \"$screen_dest\" is not as it was built. Remove it and build again." >&2
  exit 1
fi

mkdir -p "$(dirname "$dest")"
rm -rf "$dest"
ditto "$app" "$dest"
echo "Installed $dest ($version)"
if [ "$sign_identity" = "-" ]; then
  echo "This build is signed ad hoc, so macOS will ask again for everything you allowed KerfL. To be asked once, see \"Keep what you allowed\" in README.md."
fi

if launchctl print "gui/$(id -u)/$label" 2>/dev/null | grep -q "state = running"; then
  echo "The engine is still running the previous build. Use KerfL → Restart Engine when no session is working."
fi
