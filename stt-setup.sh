#!/bin/bash
# Installs the local Uzbek speech recognition server (stt-server/, GPL-3.0-or-later): downloads the library and model (about 35 MB),
# builds the server and starts it as a login service on localhost:8178. With --no-service it only downloads and builds.
set -euo pipefail
cd "$(dirname "$0")/stt-server"
REV=fcb04d3b46fde69a6f73461a75567f94d613f0f9
LABEL=local.tinyasr.stt   # backend.mjs restarts the service by this name

if [ "$(git -C tinyasr rev-parse HEAD 2>/dev/null)" != "$REV" ] || [ ! -s tinyasr/models/uz.tzf.gz ]; then
  # The whole repository is 2 GB (models for 75 languages): take only the library and the Uzbek model.
  rm -rf tinyasr
  git clone -q --filter=blob:none --no-checkout https://github.com/dkaraush/tinyasr tinyasr
  git -C tinyasr sparse-checkout set --no-cone /src/ /Cargo.toml /LICENSE /README.md /models/uz.tzf.gz /models/silero_vad.onnx.gz
  git -C tinyasr checkout -q "$REV"
fi
for m in uz.tzf silero_vad.onnx; do gunzip -c "tinyasr/models/$m.gz" > "tinyasr/models/$m"; done
cargo build --release --locked
echo "built $PWD/target/release/tinyasr-stt"
[ "${1:-}" = --no-service ] && exit 0

PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
if [ -e "$PLIST" ]; then echo "$PLIST already exists, service left unchanged"; exit 0; fi
if curl -s -m 2 -o /dev/null localhost:8178; then echo "port 8178 is already in use, service not installed"; exit 1; fi
mkdir -p "$HOME/Library/LaunchAgents"
TMP=$(mktemp)
plutil -create xml1 "$TMP"
plutil -insert Label -string "$LABEL" "$TMP"
plutil -insert ProgramArguments -array "$TMP"
for a in "$PWD/target/release/tinyasr-stt" --models "$PWD/tinyasr/models" --port 8178 --lang uz-Latn --threads 4; do
  plutil -insert ProgramArguments -string "$a" -append "$TMP"
done
plutil -insert RunAtLoad -bool true "$TMP"
plutil -insert KeepAlive -bool true "$TMP"
plutil -insert StandardErrorPath -string "$HOME/Library/Logs/tinyasr-stt.log" "$TMP"
mv "$TMP" "$PLIST"; chmod 644 "$PLIST"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
curl -fsS --retry 10 --retry-delay 1 --retry-connrefused localhost:8178; echo
