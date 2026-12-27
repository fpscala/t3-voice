#!/bin/bash
# Installs the local Uzbek voices: a Python environment in .venv and the model (about 350 MB) in the Hugging Face cache.
set -euo pipefail
cd "$(dirname "$0")"
uv venv -q --allow-existing --python 3.12 .venv
uv pip install -q --python .venv/bin/python --only-binary :all: -r requirements.txt
HF_HUB_DISABLE_TELEMETRY=1 .venv/bin/python -c 'from gapiring import Gapiring; print("voices:", *Gapiring("large").voices)'
if [ ! -f models/en_uz.tsv ]; then
  mkdir -p models
  curl -fsSL https://huggingface.co/islomov/gapi-uz-gapiring-nano-v1/resolve/main/lexicon/en_uz.tsv -o models/en_uz.tsv
fi
