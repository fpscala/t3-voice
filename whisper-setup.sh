#!/bin/bash
# Installs the more accurate speech recognition (Uzbek with English terms, Apple Silicon only): adds mlx-whisper to .venv,
# downloads the model (3.2 GB) and converts it to stt-model/ (1.5 GB). Without it the app uses the tinyasr server.
set -euo pipefail
cd "$(dirname "$0")"
REV=37e87e9c63c353f6ebd7cbd72029ee5381d7127a
uv venv -q --allow-existing --python 3.12 .venv
uv pip install -q --python .venv/bin/python --only-binary :all: -r requirements.txt -r requirements-whisper.txt
if [ ! -s stt-model/weights.safetensors ]; then
  SRC=$(mktemp -d); trap 'rm -rf "$SRC"' EXIT
  HF_HUB_DISABLE_TELEMETRY=1 .venv/bin/hf download OrifjonKenjayev/whisper-turbo-uzbek-cs config.json model.safetensors --revision "$REV" --local-dir "$SRC"
  .venv/bin/python whisper-convert.py "$SRC" stt-model
fi
echo "ready: $PWD/stt-model"
