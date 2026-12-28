"""Run separately per model with identical mono 16 kHz WAV files."""
import os
import sys
import time
import resource
import statistics
import json
import wave
from pathlib import Path
import mlx.core as mx
import numpy as np
os.environ["HF_HUB_OFFLINE"] = "1"
import stt

weights = Path(stt.MODEL) / "weights.safetensors"
if not weights.is_file():
    raise FileNotFoundError(weights)
clips = []
for path in sys.argv[1:]:
    with wave.open(path) as f:
        if (f.getframerate(), f.getnchannels(), f.getsampwidth()) != (16000, 1, 2):
            raise ValueError(path)
        clips.append(np.frombuffer(f.readframes(f.getnframes()), "<i2").astype(np.float32)/32768)
if not clips or any(not len(a) for a in clips):
    raise ValueError("Supply nonempty 16 kHz mono PCM16 WAV clips")
start = time.perf_counter()
stt.recognise(clips[0])
mx.synchronize()
cold = time.perf_counter()-start
load_peak = mx.get_peak_memory()
mx.reset_peak_memory()
times = []
cpu = time.process_time()
for _ in range(3):
    start = time.perf_counter()
    texts = [stt.recognise(a) for a in clips]
    mx.synchronize()
    times.append(time.perf_counter()-start)
seconds = sum(map(len, clips))/16000
print(json.dumps(dict(model=str(stt.MODEL), bytes=weights.stat().st_size,
    cold_s=cold, median_s=statistics.median(times), rtf=statistics.median(times)/seconds,
    cpu_s_per_run=(time.process_time()-cpu)/3,
    mlx_load_peak=load_peak, mlx_warm_peak=mx.get_peak_memory(),
    mac_peak_rss_bytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
    texts=texts if os.getenv("T3V_LOG_TEXT") == "1" else None), ensure_ascii=False))
