import fs from 'node:fs';
import { createVad, createSegmenter } from './vad.mjs';
const wav = fs.readFileSync(process.argv[2]);
const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) >> 1);
const f = Float32Array.from(pcm, v => v / 32768);
const vad = await createVad(); const events = [];
const push = createSegmenter({ onStart: () => events.push('start'), onEnd: a => events.push(a ? `end ${(a.length / 16000).toFixed(2)}s` : 'end(dropped)') });
let probs = [];
for (let i = 0; i + 512 <= f.length; i += 512) { const p = await vad.feed(f.subarray(i, i + 512)); probs.push(p); push(f.subarray(i, i + 512), p); }
// trailing silence to flush
for (let i = 0; i < 40; i++) { const z = new Float32Array(512); push(z, await vad.feed(z)); }
console.log('file', (f.length / 16000).toFixed(2) + 's', 'maxProb', Math.max(...probs).toFixed(2), 'events', events.join(', '));
