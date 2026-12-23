import ort from 'onnxruntime-node';
export const MODEL = process.env.SILERO_VAD || new URL('./models/silero_vad.onnx', import.meta.url).pathname;
const FRAME = 512, CTX = 64;

/** Silero VAD v5, 16 kHz. feed(Float32Array(512)) -> speech probability. */
export async function createVad() {
  const session = await ort.InferenceSession.create(MODEL);
  let state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
  let ctx = new Float32Array(CTX);
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  return {
    FRAME,
    reset() { state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]); ctx = new Float32Array(CTX); },
    async feed(frame) {
      const input = new Float32Array(CTX + FRAME); input.set(ctx); input.set(frame, CTX);
      const out = await session.run({ input: new ort.Tensor('float32', input, [1, CTX + FRAME]), state, sr });
      state = out.stateN; ctx = input.subarray(FRAME);
      return out.output.data[0];
    },
  };
}

/** Utterance segmenter: calls onStart/onEnd(Float32Array) based on VAD probabilities. */
export function createSegmenter({ onStart, onEnd, onSpeechFrames, startProb = 0.5, endProb = 0.35, startFrames = 3, silenceMs = 700, preRollFrames = 10, minSpeechMs = 300 } = {}) {
  const ms = f => f * FRAME / 16;
  let pre = [], buf = [], speaking = false, run = 0, silent = 0, speechFrames = 0;
  return function push(frame, prob) {
    if (!speaking) {
      pre.push(frame); if (pre.length > preRollFrames) pre.shift();
      run = prob >= startProb ? run + 1 : 0;
      onSpeechFrames?.(run);
      if (run >= startFrames) { speaking = true; buf = [...pre]; silent = 0; speechFrames = run; onStart?.(); }
    } else {
      buf.push(frame);
      if (prob >= endProb) { silent = 0; speechFrames++; } else silent++;
      if (ms(silent) >= silenceMs) {
        speaking = false; run = 0; pre = [];
        const all = new Float32Array(buf.length * FRAME); buf.forEach((f, i) => all.set(f, i * FRAME)); buf = [];
        if (ms(speechFrames) >= minSpeechMs) onEnd?.(all); else onEnd?.(null);
      }
    }
  };
}
