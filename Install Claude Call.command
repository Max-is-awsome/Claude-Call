#!/bin/bash
# Double-click to install Claude Call. Safe to run again to repair or update.
set -euo pipefail
cd "$(dirname "$0")"

# The background service runs from this folder, and downloads get tidied away or blocked by macOS privacy rules.
case "$PWD/" in
  "$HOME/Downloads/"*|"$HOME/Desktop/"*|/Volumes/*|*.app/*|/var/folders/*|/private/var/folders/*)
    dest="$HOME/Claude-Call"
    if [ -e "$dest/.git" ] || { [ -n "$(ls -A "$dest" 2>/dev/null)" ] && ! grep -qs '"name": "claude-call"' "$dest/package.json"; }; then
      echo "$dest already holds a git checkout or other files, so nothing was copied."
      echo "If that is Claude Call, update it and run the installer inside it."
      exit 1
    fi
    echo "Copying Claude Call to $dest"
    mkdir -p "$dest"
    rsync -a --exclude .git --exclude .env --exclude data --exclude logs --exclude node_modules --exclude dist --exclude .tools ./ "$dest/"
    if [ -f .env ] && [ ! -f "$dest/.env" ]; then cp -p .env "$dest/.env"; fi
    exec "$dest/Install Claude Call.command"
    ;;
esac

tools="$PWD/.tools"
export PATH="$tools/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if ! command -v npm >/dev/null || ! node -e 'process.exit(parseInt(process.versions.node) >= 22 ? 0 : 1)' 2>/dev/null; then
  echo "Downloading Node.js..."
  arch=arm64; [ "$(uname -m)" = x86_64 ] && arch=x64
  base=https://nodejs.org/dist/latest-v24.x
  line=$(curl -fsSL "$base/SHASUMS256.txt" | grep "darwin-$arch\.tar\.gz\$")
  file=${line##* }
  curl -fL --progress-bar "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && shasum -a 256 -c - <<<"$line")
  mkdir -p "$tools"
  tar -xzf "$tmp/$file" -C "$tools" --strip-components=1
fi

if ! command -v ngrok >/dev/null; then
  echo "Downloading ngrok..."
  arch=arm64; [ "$(uname -m)" = x86_64 ] && arch=amd64
  curl -fL --progress-bar "https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-darwin-$arch.zip" -o "$tmp/ngrok.zip"
  mkdir -p "$tools/bin"
  unzip -oq "$tmp/ngrok.zip" ngrok -d "$tools/bin"
  codesign --verify "$tools/bin/ngrok"
fi

echo "Building Claude Call..."
npm ci --no-fund --no-audit
npm run build
node scripts/install.mjs
