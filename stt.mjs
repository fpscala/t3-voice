// Speech to text with the local Whisper model (stt.py). Only there when whisper-setup.sh has been run; backend.mjs falls back to tinyasr.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const HERE = import.meta.dirname, PYTHON = path.join(HERE, '.venv/bin/python');
export const hasWhisper = fs.existsSync(PYTHON) && fs.existsSync(path.resolve(HERE, process.env.T3V_MODEL || 'stt-model', 'weights.safetensors'));

export const UNCLEAR = 'takroriy matn';                     // the error stt.py gives when the sound is not speech it can make out
let proc = null, ready = null, seq = 0;
const jobs = new Map();
export function warmUpStt() {
  if (!hasWhisper || proc) return;
  const p = proc = spawn(PYTHON, ['stt.py'], { cwd: HERE, env: { ...process.env, HF_HUB_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', loaded; ready = new Promise(r => { loaded = r; });
  const gone = why => {
    if (proc === p) proc = null;
    loaded(false);
    for (const [id, j] of jobs) if (j.p === p) { jobs.delete(id); j.reject(new Error(`stt.py to‘xtadi: ${why}`)); }
  };
  p.stdin.on('error', () => {});
  p.stderr.on('data', d => { err = (err + d).slice(-500); });
  p.on('error', e => gone(e.message));
  p.on('close', () => gone(err.trim().split('\n').pop()));
  readline.createInterface({ input: p.stdout }).on('line', l => {
    let m; try { m = JSON.parse(l); } catch { return; }
    if (m.ready) return loaded(true);
    const j = jobs.get(m.id); jobs.delete(m.id);
    if (j) m.error ? j.reject(new Error(m.error)) : j.resolve(m.text);
  });
}
export function coolDownStt() { proc?.kill(); proc = null; }     // frees the model's memory (about 2 GB) between conversations

/** pcm: Buffer of s16le 16 kHz mono. Rejects while the model is still loading after loadMs, so the caller can use the other recogniser. */
export async function whisper(pcm, { loadMs = 6000, timeoutMs = 15000 } = {}) {
  warmUpStt(); const p = proc, id = ++seq;
  let timer;
  const up = await Promise.race([ready, new Promise(r => { timer = setTimeout(r, loadMs); })]);
  clearTimeout(timer);
  if (!up) throw new Error('model hali yuklanmadi');
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { if (jobs.delete(id)) {
      if (proc === p) proc = null;
      p.kill('SIGKILL');
      reject(new Error('stt.py javob bermadi'));
    } }, timeoutMs);
    const end = f => v => { clearTimeout(t); f(v); };
    jobs.set(id, { p, resolve: end(resolve), reject: end(reject) });
    p.stdin.write(JSON.stringify({ id, pcm: pcm.toString('base64') }) + '\n');
  });
}
