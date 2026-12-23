"""Local speech recognition: Uzbek with English terms (Whisper turbo on the Apple GPU).
JSON lines: stdin {id,pcm:<base64 s16le 16 kHz mono>}; stdout {ready:true} once, then {id,text} or {id,error}."""
import base64, json, os, queue, sys, threading
import numpy as np
import mlx_whisper

MODEL = "stt-model"
# The model spells these the way it sees them here; without the list "AirPods" becomes "Airports".
TERMS = ("Commit, push, merge, branch, develop, staging, deploy, pull request, review, AirPods, Siri, shortcut, backend, frontend, "
         "button, bug, log, server, memory usage, Docker container, restart, database migration, API endpoint, timeout, feature, task.")
jobs = queue.Queue()

def read():
    for line in sys.stdin:
        jobs.put(json.loads(line))
    os._exit(0)

def recognise(audio, **options):
    r = mlx_whisper.transcribe(audio, path_or_hf_repo=MODEL, language="uz", initial_prompt=TERMS, temperature=0, condition_on_previous_text=False, **options)
    if any(s["compression_ratio"] > 2.4 for s in r["segments"]):   # on noise the model repeats one word endlessly
        raise ValueError("takroriy matn")
    return " ".join(r["text"].split())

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
