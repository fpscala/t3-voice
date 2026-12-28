"""Local speech recognition: Uzbek with English terms (Whisper turbo on the Apple GPU).
JSON lines: stdin {id,pcm:<base64 s16le 16 kHz mono>}; stdout {ready:true} once, then {id,text} or {id,error}."""
import base64, json, os, queue, sys, threading
import numpy as np
import mlx_whisper

from pathlib import Path
from mlx_whisper.tokenizer import get_tokenizer

MODEL = os.getenv("T3V_MODEL", "stt-model")
# The model spells these the way it sees them here; without the list "AirPods" becomes "Airports".
TERMS = ("Commit, push, merge, branch, develop, staging, deploy, pull request, review, AirPods, Siri, shortcut, backend, frontend, "
         "button, bug, log, server, memory usage, Docker container, restart, database migration, API endpoint, timeout, feature, task.")
jobs = queue.Queue()
tokenizer = get_tokenizer(True, language="uz", task="transcribe", num_languages=100)


def prompt():
    terms = TERMS.rstrip(".").split(", ")
    seen = {term.casefold() for term in terms}
    try:
        with Path("stt-dictionary.txt").open(encoding="utf-8-sig") as f:
            lines = f.read(16384).splitlines()
    except (OSError, UnicodeError):
        return TERMS
    for line in lines:
        word = " ".join(line.split())
        if not word or word.startswith("#") or word.casefold() in seen:
            continue
        candidate = ", ".join([*terms, word]) + "."
        try:
            if len(tokenizer.encode(" " + candidate)) > 223:
                continue
        except ValueError:
            continue
        terms.append(word)
        seen.add(word.casefold())
    return ", ".join(terms) + "."


def read():
    for line in sys.stdin:
        jobs.put(json.loads(line))
    os._exit(0)

def recognise(audio, **options):
    r = mlx_whisper.transcribe(audio, path_or_hf_repo=MODEL, language="uz", initial_prompt=prompt(), temperature=0, condition_on_previous_text=False, **options)
    if any(s["compression_ratio"] > 2.4 for s in r["segments"]):   # on noise the model repeats one word endlessly
        raise ValueError("takroriy matn")
    return " ".join(r["text"].split())

if __name__ == "__main__":
    threading.Thread(target=read, daemon=True).start()
    try:
        recognise(np.zeros(16000, np.float32), sample_len=8)           # loads the model before the first sentence
    except ValueError:
        pass
    print(json.dumps({"ready": True}), flush=True)
    while True:
        job = jobs.get()
        out = {"id": job["id"]}
        try:
            out["text"] = recognise(np.frombuffer(base64.b64decode(job["pcm"]), "<i2").astype(np.float32) / 32768)
        except Exception as e:
            out["error"] = str(e)
        print(json.dumps(out), flush=True)
