#!/bin/bash
# Builds Claude-Call.dmg (open it, drag the app to Applications) and Claude-Call.zip from the last commit.
# Usage: scripts/build-dmg.sh OUTPUT_FOLDER
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(cd "${1:?Usage: scripts/build-dmg.sh OUTPUT_FOLDER}" && pwd)
stage=$(mktemp -d); trap 'rm -rf "$stage"' EXIT
app="$stage/dmg/Claude Call.app/Contents"
mkdir -p "$app/MacOS" "$app/Resources/Claude-Call"
git archive HEAD | tar -x -C "$app/Resources/Claude-Call"
git archive --format=zip --prefix=Claude-Call/ -o "$out/Claude-Call.zip" HEAD

cat > "$app/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Claude Call</string>
<key>CFBundleIdentifier</key><string>com.user.claude-call-installer</string>
<key>CFBundleExecutable</key><string>ClaudeCall</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>12.0</string>
</dict></plist>
EOF

cat > "$app/MacOS/ClaudeCall" <<'EOF'
#!/bin/bash
# Opens the installer in Terminal, through a fresh wrapper so macOS's download check never blocks the script itself.
dir="$(cd "$(dirname "$0")/../Resources/Claude-Call" && pwd)"
run=$(mktemp -d)/Install.command
printf '#!/bin/bash\nexec bash %q\n' "$dir/Install Claude Call.command" > "$run"
chmod +x "$run"
open -a Terminal "$run"
EOF
chmod +x "$app/MacOS/ClaudeCall"
ln -s /Applications "$stage/dmg/Applications"
codesign --force --deep --sign - "$stage/dmg/Claude Call.app" # ad-hoc: not Apple-approved, but keeps the app from reading as damaged
hdiutil create -quiet -volname "Claude Call" -srcfolder "$stage/dmg" -format UDZO -ov "$out/Claude-Call.dmg"
