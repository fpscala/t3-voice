#!/bin/bash
# Builds "T3 Voice.app" next to this script. usage: ./build.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; APP="$HERE/build/T3 Voice.app"
NODE_DIR="$(dirname "$(command -v node)")"; T3_DIR="$(dirname "$(command -v t3)")"
rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS"
swiftc -O -swift-version 5 "$HERE/main.swift" -o "$APP/Contents/MacOS/T3Voice"
cat > "$APP/Contents/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.t3voice.app</string>
<key>CFBundleName</key><string>T3 Voice</string>
<key>CFBundleExecutable</key><string>T3Voice</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSMicrophoneUsageDescription</key><string>T3 Voice gapingizni matnga aylantirib, T3’da ochiq turgan chatga yuboradi.</string>
<key>T3VDir</key><string>$(dirname "$HERE")</string>
<key>T3VPath</key><string>$NODE_DIR:$T3_DIR</string>
</dict></plist>
P
codesign --force --sign - "$APP"
echo "built $APP"
