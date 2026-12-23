"""Local Uzbek voices (Gapiring Large v2). JSON lines: stdin {id,text,voice,file} or {cancel:id}; stdout {id} or {id,error}."""
import json, os, queue, sys, threading, wave
import numpy as np
from gapiring import Gapiring

jobs, cancelled = queue.Queue(), set()

def read():
    for line in sys.stdin:
        m = json.loads(line)
        cancelled.add(m["cancel"]) if "cancel" in m else jobs.put(m)
    os._exit(0)

threading.Thread(target=read, daemon=True).start()
tts = Gapiring("large", threads=4)
while True:
    job = jobs.get()
    out = {"id": job["id"]}
    try:
        chunks = []
        if job["id"] not in cancelled:
            for c in tts.stream(job["text"], voice=job["voice"]):
                if job["id"] in cancelled:
                    break
                chunks.append(c)
        if job["id"] in cancelled:
            cancelled.discard(job["id"])
            continue
        if not chunks:
            raise ValueError("bo'sh ovoz")
        with wave.open(job["file"], "wb") as f:
            f.setnchannels(1); f.setsampwidth(2); f.setframerate(tts.sample_rate)
            f.writeframes((np.clip(np.concatenate(chunks), -1, 1) * 32767).astype("<i2").tobytes())
    except Exception as e:
        out["error"] = str(e)
    print(json.dumps(out), flush=True)
