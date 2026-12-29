"""Pack a local MLX FP16 checkpoint: whisper-quantize.py SRC DST 4|8."""
import json
import sys
from pathlib import Path
import mlx.core as mx

src, dst = map(Path, sys.argv[1:3])
bits = int(sys.argv[3])
if bits not in (4, 8):
    raise ValueError("Expected 4 or 8")
cfg = json.loads((src / "config.json").read_text())
if "quantization" in cfg:
    raise ValueError("Expected FP16 source")
weights = mx.load(str(src / "weights.safetensors"))
q = dict(group_size=64, bits=bits)
count = 0
for k, v in list(weights.items()):
    if k.endswith(".weight") and v.ndim == 2 and v.shape[-1] % 64 == 0:
        p = k.removesuffix(".weight")
        weights[k], weights[p+".scales"], weights[p+".biases"] = mx.quantize(v, **q)
        count += 1
if not count:
    raise ValueError("No quantizable layers")
dst.mkdir(exist_ok=False)
mx.save_safetensors(str(dst / "weights.safetensors"), weights)
(dst / "config.json").write_text(json.dumps({**cfg, "quantization": q}))
print(f"{count} packed layers, {bits}-bit")
