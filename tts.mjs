// Text to an audio file. Local Gapiring voices when tts-setup.sh has been run, otherwise Microsoft Edge voices (text leaves the machine).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { synthesize } from './edge-tts.mjs';

const HERE = import.meta.dirname, PYTHON = path.join(HERE, '.venv/bin/python');
const EDGE = { f1: 'uz-UZ-MadinaNeural', m1: 'uz-UZ-SardorNeural' };
export const VOICES = Object.keys(EDGE);                       // f1 = woman, m1 = man
export const isLocal = fs.existsSync(PYTHON);

let proc = null, seq = 0;
const jobs = new Map();
export function warmUp() {
  if (!isLocal || proc) return;
  const p = proc = spawn(PYTHON, ['tts.py'], { cwd: HERE, env: { ...process.env, HF_HUB_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  const gone = why => {
    if (proc === p) proc = null;
    for (const [id, j] of jobs) if (j.p === p) { jobs.delete(id); j.reject(new Error(`ovoz xizmati to‘xtadi: ${why}`)); }
  };
  p.stdin.on('error', () => {});
  p.stderr.on('data', d => { err = (err + d).slice(-500); });
  p.on('error', e => gone(e.message));
  p.on('close', () => gone(err.trim().split('\n').pop()));
  readline.createInterface({ input: p.stdout }).on('line', l => {
    let m; try { m = JSON.parse(l); } catch { return; }
    const j = jobs.get(m.id); jobs.delete(m.id);
    if (j) m.error ? j.reject(new Error(m.error)) : j.resolve(j.file);
  });
}
export function coolDown() { proc?.kill(); proc = null; }        // frees the model's memory between conversations

/** Returns the path of the audio file. */
export async function speak(text, { voice, dir, signal, timeoutMs = 45000 }) {
  signal?.throwIfAborted();
  const id = ++seq;
  if (!isLocal) {
    const { audio } = await synthesize(text, { voice: EDGE[voice], signal });
    const file = path.join(dir, `${id}.mp3`); fs.writeFileSync(file, audio); return file;
  }
  warmUp(); const p = proc, file = path.join(dir, `${id}.wav`);
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (!jobs.delete(id)) return;
      p.stdin.write(JSON.stringify({ cancel: id }) + '\n');
      finish(reject)(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      if (!jobs.delete(id)) return;
      if (proc === p) proc = null;
      p.kill('SIGKILL'); // a wedged worker cannot process its cancel queue
      finish(reject)(new Error('tts.py javob bermadi'));
    }, timeoutMs);
    const finish = fn => value => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      fn(value);
    };
    jobs.set(id, { p, file, resolve: finish(resolve), reject: finish(reject) });
    signal?.addEventListener('abort', cancel, { once: true });
    p.stdin.write(JSON.stringify({ id, text, voice, file }) + '\n');
  });
}
