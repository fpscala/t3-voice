import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixTerms, toSpeakable, splitSentences } from './text.mjs';

const execFileAsync = promisify(execFile);

const BIND_HOST = process.env.T3V_MOBILE_HOST || '100.93.86.38';
const PORT = Number(process.env.T3V_MOBILE_PORT || 8181);
const STT_URL = process.env.T3V_STT_URL || 'http://127.0.0.1:8178';
const TTS_URL = process.env.T3V_TTS_URL || 'http://127.0.0.1:8177';
const MAX_BODY_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 3000;

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function wavEnvelopeAndDuration(buf, stepMs = 40) {
  try {
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
      return { envelope: [], durationMs: 0 };
    }
    const rate = buf.readUInt32LE(24) || 24000;
    const channels = buf.readUInt16LE(22) || 1;
    let off = 12;
    let dataSize = buf.length - 44;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data') {
        off += 8;
        dataSize = Math.min(size, buf.length - off);
        break;
      }
      off += 8 + size + (size & 1);
    }
    const totalSamples = Math.floor(dataSize / (channels * 2));
    const durationMs = Math.round((totalSamples / rate) * 1000);
    const stride = Math.max(1, Math.floor((rate * stepMs) / 1000)) * channels * 2;
    const endLimit = off + dataSize;
    const raw = [];
    for (let p = off; p < endLimit; p += stride) {
      const end = Math.min(endLimit, p + stride);
      let sum = 0;
      let n = 0;
      for (let i = p; i + 1 < end; i += 2) {
        const s = buf.readInt16LE(i) / 32768;
        sum += s * s;
        n++;
      }
      raw.push(n ? Math.sqrt(sum / n) : 0);
    }
    const sorted = [...raw].sort((a, b) => a - b);
    const ref = Math.max(0.05, sorted[Math.floor(sorted.length * 0.92)] || 0.12);
    const envelope = raw.map((rms) => {
      if (rms < 0.005) return 0;
      return Math.min(100, Math.round(Math.min(1, Math.pow((rms - 0.005) / ref, 0.62)) * 100));
    });
    return { envelope, durationMs };
  } catch {
    return { envelope: [], durationMs: 0 };
  }
}

async function toWav16kMono(inputBuf, ext) {
  const id = crypto.randomBytes(6).toString('hex');
  const safeExt = /^[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : 'm4a';
  const inPath = path.join(os.tmpdir(), `t3m-in-${id}.${safeExt}`);
  const outPath = path.join(os.tmpdir(), `t3m-out-${id}.wav`);
  try {
    await fs.promises.writeFile(inPath, inputBuf);
    await execFileAsync('/usr/bin/afconvert', [
      '-f', 'WAVE',
      '-d', 'LEI16@16000',
      '-c', '1',
      inPath,
      outPath,
    ], { timeout: 15000 });
    return await fs.promises.readFile(outPath);
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

async function handleHealth(res) {
  const [sttOk, ttsOk] = await Promise.all([
    fetch(`${STT_URL}/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false),
    fetch(`${TTS_URL}/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false),
  ]);
  sendJson(res, 200, {
    ok: sttOk && ttsOk,
    stt: sttOk,
    tts: ttsOk,
    voices: ['m1', 'f1'],
  });
}

async function handleStt(req, res) {
  const bodyBuf = await readBody(req);
  if (!bodyBuf.length) {
    sendJson(res, 400, { ok: false, error: 'Empty audio body' });
    return;
  }
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  let raw = bodyBuf;
  let ext = String(req.headers['x-audio-ext'] || '').replace(/[^a-z0-9]/gi, '');
  if (ct.includes('application/json')) {
    const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}');
    if (!parsed.audioBase64 || typeof parsed.audioBase64 !== 'string') {
      sendJson(res, 400, { ok: false, error: 'Missing audioBase64' });
      return;
    }
    raw = Buffer.from(parsed.audioBase64, 'base64');
    ext = String(parsed.ext || 'm4a').replace(/[^a-z0-9]/gi, '');
  } else if (!ext) {
    if (ct.includes('wav')) ext = 'wav';
    else if (ct.includes('caf')) ext = 'caf';
    else ext = 'm4a';
  }
  const is16kMonoWav =
    ext === 'wav' &&
    raw.length >= 44 &&
    raw.toString('ascii', 0, 4) === 'RIFF' &&
    raw.readUInt16LE(20) === 1 &&
    raw.readUInt16LE(22) === 1 &&
    raw.readUInt32LE(24) === 16000 &&
    raw.readUInt16LE(34) === 16;
  const wavBuf = is16kMonoWav ? raw : await toWav16kMono(raw, ext);

  const fd = new FormData();
  fd.append('file', new Blob([wavBuf], { type: 'audio/wav' }), 'speech.wav');
  fd.append('model', 'tinyasr-uz');
  fd.append('language', 'uz-Latn');
  fd.append('response_format', 'json');

  const r = await fetch(`${STT_URL}/v1/audio/transcriptions`, {
    method: 'POST',
    body: fd,
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    sendJson(res, 502, { ok: false, error: `STT HTTP ${r.status}: ${detail.slice(0, 160)}` });
    return;
  }
  const data = await r.json();
  const text = fixTerms(String(data.text || '').trim());
  sendJson(res, 200, { ok: true, text });
}

async function handlePrepare(req, res) {
  const raw = await readBody(req, 512 * 1024);
  const body = JSON.parse(raw.toString('utf8') || '{}');
  const maxChars = Math.max(200, Math.min(8000, Number(body.maxChars) || DEFAULT_MAX_CHARS));
  let clean = toSpeakable(String(body.text || ''));
  if (!clean) {
    sendJson(res, 200, { ok: true, chunks: [] });
    return;
  }
  let truncated = false;
  if (clean.length > maxChars) {
    const cut = clean.slice(0, maxChars);
    const lastStop = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'));
    clean = (lastStop > maxChars * 0.5 ? cut.slice(0, lastStop + 1) : cut).trim();
    truncated = true;
  }
  const chunks = splitSentences(clean, { min: 20, max: 360 });
  if (truncated) chunks.push('Qolgani ekranda.');
  sendJson(res, 200, { ok: true, chunks });
}

async function handleTts(req, res) {
  const raw = await readBody(req, 256 * 1024);
  const body = JSON.parse(raw.toString('utf8') || '{}');
  const voice = body.voice === 'f1' ? 'f1' : 'm1';
  const text = body.raw ? String(body.text || '').trim() : toSpeakable(String(body.text || ''));
  if (!text) {
    sendJson(res, 400, { ok: false, error: 'Empty text' });
    return;
  }
  const r = await fetch(`${TTS_URL}/synth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      voice,
      role: 'assistant',
      manner: 'calm',
      ...(body.pace ? { pace: body.pace } : {}),
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    sendJson(res, 502, { ok: false, error: `TTS HTTP ${r.status}: ${detail.slice(0, 160)}` });
    return;
  }
  const wav = Buffer.from(await r.arrayBuffer());
  const { envelope, durationMs } = wavEnvelopeAndDuration(wav, 40);
  if (body.format === 'json') {
    sendJson(res, 200, {
      ok: true,
      wavBase64: wav.toString('base64'),
      envelope,
      durationMs,
    });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'audio/wav',
    'Content-Length': wav.length,
    'Cache-Control': 'no-store',
    'X-Voice-Duration-Ms': String(durationMs),
    'X-Voice-Envelope': envelope.join(','),
  });
  res.end(wav);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/health') {
      await handleHealth(res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/stt') {
      await handleStt(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/prepare') {
      await handlePrepare(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/tts') {
      await handleTts(req, res);
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('[mobile-gateway]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`[t3-voice-mobile-gateway] listening on http://${BIND_HOST}:${PORT}`);
});
