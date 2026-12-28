// Voice backend for the T3 Voice app. Speaks JSON lines with the Swift front end:
//   stdin : {t:'start'|'stop'|'interrupt'} {t:'audio',d:<base64 s16le 16 kHz mono>} {t:'played',id} {t:'echoSafe',v} {t:'voice',v:'f1'|'m1'} {t:'pause',v} {t:'mic',v}
//   stdout: {t:'ready'|'state'|'target'|'user'|'agent'|'play'|'stopPlay'|'error'|'ended', ...}
import { spawn } from 'node:child_process';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeInput, pcmFrames } from './audio-input.mjs';
import { WebSocketServer } from 'ws';
import { createVad, createSegmenter } from './vad.mjs';
import { VOICES, speak, warmUp, coolDown } from './tts.mjs';
import { UNCLEAR, hasWhisper, whisper, warmUpStt, coolDownStt } from './stt.mjs';
import { speechCursor, fixTerms, splitSentences, toSpeakable } from './text.mjs';

const STT = 'http://localhost:8178';
const USE_WHISPER = process.env.T3V_STT === 'whisper' && hasWhisper;
const WS_PORT = Number(process.env.T3V_WS_PORT ?? 8179);
const FIXED_THREAD = process.env.T3V_THREAD;                 // tests only: thread id, or a file holding it, instead of the open chat
const IDLE_END_MS = Number(process.env.T3V_IDLE_MS || 180000); // close the mic if nobody talks
const MAX_SPOKEN = 3000;                                     // characters read aloud per agent message in live voice chat
const MAX_READ_ALOUD = 8000;                                 // characters read aloud when user clicks Read Aloud on a response
const HINT = "\n\n[Ovozli suhbat: javobing ovozlanib o'qiladi. Qisqa, sodda o'zbekcha (lotin) javob ber; jadval, kod va fayl yo'llarini o'qima, kerak bo'lsa \"ekranda yozdim\" de. Matn nutqdan tanilgan, xato so'zlar bo'lishi mumkin: inglizcha texnik atamalar ko'pincha o'zbekcha so'zga o'xshab yoziladi (masalan \"sammit kush\" = commit push), ma'nosiga qarab tikla; amal xavfli yoki noaniq bo'lsa, qayta so'ra.]";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 't3voice-'));
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
let lastProblem = '', lastSaid = '', lastReply = '', isReady = false;
const fail = text => { lastProblem = text; send({ t: 'error', text }); pushSnapshot(); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- T3: open chat, messages, runs (read-only) ----------
const db = new DatabaseSync(path.join(os.homedir(), '.t3/userdata/statev2.sqlite'), { readOnly: true, timeout: 2000 });
const qOpen = db.prepare(`select thread_id id, title,
    max(coalesce(json_extract(payload_json,'$.opens.openedAt'),0),
        coalesce(cast(strftime('%s', json_extract(payload_json,'$.lastVisitedAt')) as integer)*1000,0)) seen
  from orchestration_v2_projection_threads where deleted_at is null and archived_at is null order by seen desc limit 1`);
const qThread = db.prepare('select thread_id id, title from orchestration_v2_projection_threads where thread_id=?');
const qRun = db.prepare('select status from orchestration_v2_projection_runs where run_id=?');
const qReplies = db.prepare(`select message_id id, streaming, json_extract(payload_json,'$.text') text from orchestration_v2_projection_messages
  where thread_id=? and run_id=? and role='assistant' and created_at>=? order by created_at`);
const wsClients = new Set();
const hasFrontend = () => wsClients.size > 0;
let frontendTarget = null, frontendThinking = false;
const openChat = () => {
  if (hasFrontend() && frontendTarget?.id) return frontendTarget;
  return FIXED_THREAD ? qThread.get(FIXED_THREAD.startsWith('/') ? fs.readFileSync(FIXED_THREAD, 'utf8').trim() : FIXED_THREAD) : qOpen.get();
};

let shown = '', openId = null, currentTarget = null;
function refreshTarget() {
  try {
    const c = openChat();
    currentTarget = c ? { id: c.id, title: c.title ?? null } : null;
    if ((c?.id ?? null) !== openId) { openId = c?.id ?? null; spokenByTurn.clear(); if (on) hush(); }   // another chat opened: the old one goes quiet
    const key = c ? c.id + c.title : '-';
    if (key !== shown) { shown = key; send({ t: 'target', id: c?.id ?? null, title: c?.title ?? null }); pushSnapshot(); }
    return c;
  } catch (e) { fail(`T3 bazasi o‘qilmadi: ${e.message}`); }
}

// ---------- state ----------
let frontendUntil = 0, interruptedFrontend = false, thinkingTurn = null;
let lifetime = new AbortController(), starting = false, pressure = false;
let lastRequest = 0, lastSpeech = 0, speechEpoch = 0;
const metric = (stage, start) => {
  if (start && process.env.T3V_METRICS === '1') send({ t:'metric', stage, ms:Math.round(performance.now()-start) });
};
let on = false, session = 0, hearing = false, transcribing = 0, pending = 0, echoSafe = false;
let lastActivity = 0, lastPlayEnd = 0, prevState = '';
let ui = { active: false, micOff: false, paused: false, airpods: false, needsMicSettings: false, swiftProblem: '' };
function snapshot() {
  return {
    t: 'snapshot',
    ready: isReady,
    active: on || ui.active,
    state: prevState || 'idle',
    micOff,
    paused,
    voice,
    airpods: ui.airpods,
    echoSafe,
    problem: ui.swiftProblem || lastProblem,
    needsMicSettings: ui.needsMicSettings,
    said: lastSaid,
    reply: lastReply,
    readingId,
    target: currentTarget,
  };
}
function broadcast(msg) {
  if (!wsClients.size) return;
  const s = JSON.stringify(msg);
  for (const ws of wsClients) if (ws.readyState === 1) try { ws.send(s); } catch {}
}
function pushSnapshot() { broadcast(snapshot()); }
function pushState() {
  const s = !on
    ? (speaking || readingId ? 'speaking' : 'idle')
    : hearing ? 'hearing' : transcribing ? 'transcribing' : speaking ? 'speaking' : (pending || frontendThinking) ? 'thinking' : 'listening';
  if (s !== prevState) { prevState = s; send({ t: 'state', s }); pushSnapshot(); }
}

// ---------- speech to text ----------
function wav16(f32) {
  const b = Buffer.alloc(44 + f32.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + f32.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(f32.length * 2, 40);
  for (let i = 0; i < f32.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(f32[i] * 32768))), 44 + i * 2);
  return b;
}
/** Text of the speech, or null when the sound could not be made out. */
async function transcribe(f32, signal, preview = false) {
  const wav = wav16(f32);
  if (!preview && USE_WHISPER && !pressure) try { return fixTerms(await whisper(wav.subarray(44))); }
  catch (e) { if (e.message === UNCLEAR) return null; console.error(`whisper: ${e.message}, tinyasr ishlatildi`); }
  signal.throwIfAborted();
  const fd = new FormData();
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  fd.append('model', 'tinyasr-uz'); fd.append('language', 'uz-Latn'); fd.append('response_format', 'json');
  const r = await fetch(`${STT}/v1/audio/transcriptions`, { method: 'POST', body: fd, signal: AbortSignal.any([signal, AbortSignal.timeout(preview ? 1800 : 30000)]) });
  if (!r.ok) throw new Error(`STT HTTP ${r.status}`);
  return fixTerms(((await r.json()).text || '').trim());
}
let previewReady = false;
async function sttUp() {
  try {
    const r = await fetch(`${STT}/health`, {signal:AbortSignal.timeout(1500)});
    if (!r.ok) return false;
    previewReady = (await r.json().catch(() => null))?.preview === true;
    return true;
  } catch { return false; }
}
async function ensureStt() {
  if (await sttUp()) return true;
  spawn('launchctl', ['kickstart', `gui/${process.getuid()}/local.tinyasr.stt`], { stdio: 'ignore' }).on('error', () => {});
  for (let i = 0; i < 10; i++) { await sleep(700); if (await sttUp()) return true; }
  return false;
}

// ---------- speaking: one queue shared by all replies ----------
let voice = VOICES.includes(process.env.T3V_VOICE) ? process.env.T3V_VOICE : 'm1';
let queue = [], speaking = false, playSeq = 0, playing = null, playMeter = null, abort = new AbortController();
let readingId = null, coolDownTimer = null;

function wavEnvelope(file, stepMs = 40) {
  try {
    const buf = fs.readFileSync(file);
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
    const rate = buf.readUInt32LE(24) || 24000;
    const channels = buf.readUInt16LE(22) || 1;
    let off = 12;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data') { off += 8; break; }
      off += 8 + size + (size & 1);
    }
    const stride = Math.max(1, Math.floor((rate * stepMs) / 1000)) * channels * 2;
    const raw = [];
    for (let p = off; p < buf.length; p += stride) {
      const end = Math.min(buf.length, p + stride);
      let sum = 0, n = 0;
      for (let i = p; i + 1 < end; i += 2) {
        const s = buf.readInt16LE(i) / 32768;
        sum += s * s; n++;
      }
      raw.push(n ? Math.sqrt(sum / n) : 0);
    }
    const sorted = [...raw].sort((a, b) => a - b);
    const ref = Math.max(0.05, sorted[Math.floor(sorted.length * 0.92)] || 0.12);
    return raw.map(rms => {
      if (rms < 0.005) return 0;
      return Number(Math.min(1, Math.pow((rms - 0.005) / ref, 0.62)).toFixed(3));
    });
  } catch {
    return null;
  }
}
function stopPlayMeter() {
  if (playMeter) { clearInterval(playMeter); playMeter = null; }
  if (hasFrontend()) broadcast({ t: 'level', v: 0 });
}
function startPlayMeter(file) {
  stopPlayMeter();
  if (!hasFrontend()) return;
  const env = wavEnvelope(file, 40);
  if (!env?.length) return;
  const startedAt = Date.now();
  playMeter = setInterval(() => {
    if (!playing || !hasFrontend()) { stopPlayMeter(); return; }
    const idx = Math.floor((Date.now() - startedAt) / 40);
    if (idx >= env.length) { stopPlayMeter(); return; }
    broadcast({ t: 'level', v: env[idx] });
  }, 40);
  playMeter.unref();
}
const spokenByTurn = new Map();
function cancelCoolDown() { if (coolDownTimer) { clearTimeout(coolDownTimer); coolDownTimer = null; } }
function scheduleCoolDown() {
  cancelCoolDown();
  if (on) return;
  coolDownTimer = setTimeout(() => { coolDownTimer = null; if (!on && !speaking && !readingId) coolDown(); }, 60000);
  coolDownTimer.unref();
}
function say(text) {
  let s = toSpeakable(text).trim();
  if (s.length > MAX_SPOKEN) s = s.slice(0, MAX_SPOKEN).replace(/[^.!?…]*$/, '') + ' Qolgani ekranda.';
  if (paused) return;                                        // paused: the reply stays on screen only
  for (const text of splitSentences(s)) queue.push({ text });
  pump();
}
function readAloud(id, text) {
  hush();
  let s = toSpeakable(text).trim();
  if (!s) return;
  if (s.length > MAX_READ_ALOUD) s = s.slice(0, MAX_READ_ALOUD).replace(/[^.!?…]*$/, '') + ' Qolgani ekranda.';
  const chunks = splitSentences(s, { min: 15 });
  if (!chunks.length) return;
  cancelCoolDown();
  warmUp();
  readingId = String(id);
  lastProblem = '';
  for (const chunk of chunks) queue.push({ text: chunk });
  pushState(); pushSnapshot();
  pump();
}
function sayStreamChunk(turnId, rawText) {
  if (!on || paused) return;
  const key = String(turnId || 'default');
  let entry = spokenByTurn.get(key);
  if (!entry) {
    entry = { chars: 0, capped: false };
    spokenByTurn.set(key, entry);
    if (spokenByTurn.size > 24) spokenByTurn.delete(spokenByTurn.keys().next().value);
  }
  if (entry.capped) return;
  let s = toSpeakable(rawText).trim();
  if (!s) return;
  const remaining = MAX_SPOKEN - entry.chars;
  if (s.length > remaining) {
    s = s.slice(0, Math.max(0, remaining)).replace(/[^.!?…]*$/, '').trim();
    s = (s ? s + ' ' : '') + 'Qolgani ekranda.';
    entry.capped = true;
  }
  entry.chars += s.length;
  lastReply = lastReply ? `${lastReply} ${s}`.slice(-500) : s;
  send({ t: 'agent', text: lastReply });
  pushSnapshot();
  for (const chunk of splitSentences(s, { min: 10 })) queue.push({ text: chunk });
  pump();
}
function prefetch() {
  for (const it of queue.slice(0, pressure ? 1 : 2)) if (!it.audio) {
    const started = performance.now();
    it.audio = speak(it.text, { voice, dir: TMP, signal: abort.signal });
    it.audio.then(() => metric('tts', started), () => {});
  }
}
async function pump() {
  if (speaking) return;
  speaking = true;
  while ((on || readingId) && queue.length) {
    prefetch();
    const it = queue[0], mine = abort, job = it.audio;
    try {
      const file = await job;
      while (on && hearing && !mine.signal.aborted) await sleep(100);   // never talk over the user
      if (mine.signal.aborted || it.audio !== job) continue;
      queue.shift(); prefetch();
      const id = ++playSeq; pushState();
      await new Promise(done => {
        const timer = setTimeout(() => { send({ t: 'stopPlay' }); done(); }, 60000);
        playing = { id, done: () => { clearTimeout(timer); done(); } };
        startPlayMeter(file);
        send({ t: 'play', id, file, text: it.text });
      });
      stopPlayMeter();
      playing = null; fs.rmSync(file, { force: true });
    } catch (e) {
      if (mine.signal.aborted || job !== it.audio) continue;
      queue.shift(); fail(`Ovozlab bo‘lmadi: ${e.message}`);
    }
  }
  speaking = false;
  if (pressure) coolDown();
  if (readingId && !queue.length) { readingId = null; scheduleCoolDown(); }
  lastPlayEnd = lastActivity = Date.now(); pushState(); pushSnapshot();
}
function discardAudio(it) {
  it.audio?.then(file => fs.rm(file, { force:true }, () => {}), () => {});
  it.audio = null;
}
function setVoice(v) {
  if (!VOICES.includes(v) || v === voice) return;
  voice = v; for (const it of queue) discardAudio(it); if (on || readingId) prefetch();   // sentences not started yet use the new voice
  pushSnapshot();
}
let paused = false, micOff = false;                          // mic off: the app stops PCM, replies are still read aloud
function pause(v) {
  paused = v; if (!on) { pushSnapshot(); return; }
  if (v) hush();
  newSegmenter(); lastActivity = Date.now(); pushState(); pushSnapshot();   // forget the half-heard sentence
}
function hush() {
  queue.forEach(discardAudio);
  queue = []; abort.abort(); abort = new AbortController();
  const wasReading = readingId !== null;
  readingId = null;
  stopPlayMeter();
  if (playing) { send({ t: 'stopPlay' }); playing.done(); }
  if (wasReading) { scheduleCoolDown(); pushState(); pushSnapshot(); }
}

// ---------- one turn ----------
const hinted = new Set(), DONE = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back', 'error']);
function t3Send(id, text, signal) {
  return new Promise((resolve, reject) => {
    const p = spawn('t3', ['thread', 'send', '--json', id, '-'], { stdio: ['pipe', 'pipe', 'pipe'], signal, timeout: 30000, killSignal: 'SIGKILL' });
    p.stdin.on('error', reject);
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d); p.on('error', reject);
    p.on('close', code => { try { if (code) throw 0; resolve(JSON.parse(out)); } catch { reject(new Error(`T3 xabarni olmadi: ${(err || out).trim().slice(0, 200)}`)); } });
    p.stdin.end(text);
  });
}
let askedAgain = 0;
function askAgain() {
  const text = 'Tushunmadim, qayta ayting.';
  console.error('tanib bo‘lmadi, yuborilmadi'); fail(text);
  if (speaking || Date.now() - askedAgain < 20000) return;    // steady background noise must not make it repeat itself
  askedAgain = Date.now(); say(text);
}
// Serialize through T3 acceptance, not the entire time the agent is thinking.
let submissions = Promise.resolve();
function enqueueTurn(audio, target) {
  const version = session;
  submissions = submissions.then(async () => {
    if (version !== session || !on) return;
    const accepted = Promise.withResolvers();
    turn(audio, target, accepted.resolve).catch(e => fail(e.message)).finally(accepted.resolve);
    await accepted.promise;
  });
}
async function turn(f32, chat, accepted) {
  const mine = session, signal = lifetime.signal, started = performance.now(); let text;
  transcribing++; pushState();
  try { text = await transcribe(f32, signal); } catch (e) { if (!signal.aborted) fail(`Nutq matnga aylanmadi: ${e.message}`); return; }
  finally { metric("stt", started); transcribing--; if (pressure && !transcribing) coolDownStt(); pushState(); }
  if (mine !== session || !on) return;
  if (text === null) return askAgain();
  if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 3) return;
  lastActivity = Date.now();
  interruptedFrontend = false;
  mutedTurns.delete("default"); spokenByTurn.delete("default");
  lastRequest = performance.now();
  lastSaid = text; lastReply = ''; lastProblem = '';
  send({ t: 'user', text, chat: chat.title });
  pushSnapshot();
  if (hasFrontend()) {
    const needsHint = !hinted.has(chat.id);
    hinted.add(chat.id);
    broadcast({ t: 'transcript', threadId: chat.id, text, hint: HINT, needsHint });
    return;
  }
  pending++; pushState();
  try {
    const request = lastRequest, epoch = speechEpoch;
    const since = new Date(Date.now() - 1000).toISOString();
    const { runId } = await t3Send(chat.id, hinted.has(chat.id) ? text : text + HINT, signal);
    hinted.add(chat.id);
    accepted();
    const cursors = new Map();
    let asked = false, delay = 150, first = true;
    const deadline = Date.now() + 300000;
    while (on && mine === session) {
      if (Date.now() >= deadline) throw new Error('T3 javobini kutish vaqti tugadi');
      let progress = false;
      const status = qRun.get(runId)?.status ?? 'queued';     // read before messages, so none is missed at the end
      for (const m of qReplies.all(chat.id, runId, since)) {
        if (!m.text?.trim()) continue;
        if (!cursors.has(m.id)) cursors.set(m.id, speechCursor());
        const chunk = cursors.get(m.id)(m.text, !m.streaming || status === 'completed');
        if (!chunk || chat.id !== openId || epoch !== speechEpoch) continue;
        if (first) { metric('t3', request); first = false; }
        progress = true;
        sayStreamChunk(runId, chunk);
      }
      if (DONE.has(status)) { if (status !== 'completed') fail(`Agent ishi tugamadi (${status})`); break; }
      if (/wait/.test(status) && !asked) { asked = true; if (chat.id === openId) say('Agent sizdan javob kutyapti, ekranga qarang.'); }
      delay = progress ? 150 : Math.min(1200, delay * 1.5);
      await sleep(delay);
    }
  } catch (e) { if (!signal.aborted) fail(e.message); }
  finally { pending--; lastActivity = Date.now(); pushState(); }
}

// ---------- microphone frames ----------
const vad = await createVad();
let chat = null, segment, recent = [], loud = 0;
let previewJob, previewTarget, capture = 0;
function endPreview() {
  previewJob?.abort(); previewJob = null;
  if (previewTarget) {
    send({ t:'partial', text:'', confirmed:lastSaid });
    broadcast({ t:'partial', threadId:previewTarget, text:'' });
    previewTarget = null;
  }
}
async function preview(audio) {
  if (!previewReady || micOff || paused || previewJob || !hearing || !chat || chat.id !== openId) return;
  const job = previewJob = new AbortController();
  try {
    const text = await transcribe(audio, job.signal, true);
    if (!job.signal.aborted && text && chat?.id === openId) {
      previewTarget = chat.id;
      send({ t:'partial', text });
      broadcast({ t:'partial', threadId:chat.id, text });
    }
  } catch { /* previews are optional; only a final can initiate a turn */ }
  finally { if (previewJob === job) previewJob = null; }
}
function newSegmenter(resetInput = true) {
  if (resetInput) { capture++; pcm.reset(); }
  endPreview();
  hearing = false; recent = []; loud = 0;
  segment = createSegmenter({
    silenceMs: 800, adaptive: true,
    onPartial: process.env.T3V_PREVIEW === '0' ? null : preview,
    onStart: () => { hearing = true; chat = refreshTarget(); pushState(); },
    onEnd: a => { endPreview(); metric('vadTail', lastSpeech); hearing = false; if (a && chat) enqueueTurn(a, chat); else if (a) fail('T3’da ochiq chat topilmadi'); pushState(); },
  });
}
async function onFrame(frame, version) {
  if (!on || version !== capture) return;
  const p = await vad.feed(frame);
  if (!on || version !== capture) return;
  if (p >= 0.35) lastSpeech = performance.now();
  if (playing) {
    if (!echoSafe) return;                                   // own voice would come back through the speaker
    recent.push([frame, p]); if (recent.length > 25) recent.shift();
    loud = recent.filter(([, q]) => q > 0.8).length;
    if (loud >= 14 || (recent.length >= 10 && recent.slice(-10).every(([,q]) => q > 0.95))) { interrupt(); broadcast({ t: 'bargeIn' }); lastPlayEnd = 0; const r = recent; recent = []; for (const [f, q] of r) segment(f, q); }  // ~450 ms of real speech interrupts
    return;
  }
  recent = [];
  if (!echoSafe && Date.now() - lastPlayEnd < 400) return;
  segment(frame, p);
}
const pcm = pcmFrames(frame => {
  const version = capture;
  chain = chain.then(() => onFrame(frame, version)).catch(e => fail(`Ovoz tahlili: ${e.message}`));
});
let chain = Promise.resolve(), lastLevelAt = 0, smoothMicLevel = 0;
let micFloor = 0.004, micCeil = 0.045;
function onAudio(buf) {
  if (!on || micOff || paused) return;
  if (on && hasFrontend() && !playing) {
    let sum = 0, n = 0;
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const s = buf.readInt16LE(i) / 32768;
      sum += s * s; n++;
    }
    const rms = n ? Math.sqrt(sum / n) : 0;
    if (rms < micFloor * 1.4) micFloor = Math.max(0.001, Math.min(0.014, micFloor * 0.96 + rms * 0.04));
    else if (!hearing && rms < 0.015) micFloor = Math.min(0.014, micFloor * 0.992 + rms * 0.008);
    if (rms > micCeil) micCeil = Math.min(0.25, micCeil * 0.8 + rms * 0.2);
    else micCeil = Math.max(0.032, micCeil * 0.996);
    const gate = micFloor * 1.65 + 0.0015;
    const norm = rms <= gate ? 0 : Math.min(1, (rms - gate) / Math.max(0.02, micCeil - gate));
    const curved = norm <= 0 ? 0 : Math.pow(norm, 0.56);
    smoothMicLevel = curved > smoothMicLevel ? curved : smoothMicLevel * 0.78 + curved * 0.22;
    const now = Date.now();
    if (now - lastLevelAt >= 35) {
      lastLevelAt = now;
      broadcast({ t: 'level', v: Number(smoothMicLevel.toFixed(3)) });
      smoothMicLevel *= 0.88;
    }
  }
  pcm(buf);
}

// ---------- session ----------
async function start() {
  if (on || starting) return;
  starting = true;
  const version = session;
  previewReady = false;
  const server = ensureStt();
  if (USE_WHISPER && !pressure) { warmUpStt(); server.catch(() => {}); }
  else if (!(await server)) {
    if (version !== session) return;
    starting = false; fail('Nutqni tanish serveri ishlamayapti (localhost:8178)'); send({ t:'ended', reason:'stt' }); return;
  }
  if (version !== session) return;
  starting = false;
  lifetime = new AbortController();
  cancelCoolDown(); hush();
  submissions = Promise.resolve();
  mutedTurns.clear(); lastRequest = 0; interruptedFrontend = false; thinkingTurn = null;
  session++; on = true; lastProblem = ''; lastSaid = ''; lastReply = ''; spokenByTurn.clear(); frontendThinking = false;
  if (!pressure) warmUp();
  lastActivity = Date.now(); vad.reset(); newSegmenter(); refreshTarget(); pushState(); pushSnapshot();
}
function stop(reason) {
  if (starting) { session++; starting = false; }
  if (!on) return;
  lifetime.abort(); endPreview();
  on = false; session++; frontendThinking = false; spokenByTurn.clear(); hush(); coolDown(); coolDownStt(); hearing = false; pushState();
  send({ t: 'ended', reason }); pushSnapshot();
}
let nextTarget = 0;
setInterval(() => {
  if (on || Date.now() >= nextTarget) { refreshTarget(); nextTarget = Date.now() + 5000; }
  if (frontendThinking && Date.now() >= frontendUntil) {
    frontendThinking = false; fail('T3 javobini kutish vaqti tugadi'); pushState();
  }
  if (hearing || pending || frontendThinking || speaking) lastActivity = Date.now();
  if (on && Date.now() - lastActivity > IDLE_END_MS * (paused || micOff ? 10 : 1)) stop('idle');   // nothing can be overheard while off
}, 700);

// ---------- local WebSocket bridge for T3 Code Custom Frontend ----------
function allowedOrigin(origin) {
  if (!origin || origin === 'null') return true;
  return /^(https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?|t3code:\/\/|app:\/\/|t3:\/\/|file:\/\/)/i.test(origin);
}
let httpServer = null, wss = null;
function startBridge() {
  if (!WS_PORT || WS_PORT <= 0) return;
  httpServer = http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigin(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, clients: wsClients.size, active: on, state: prevState || 'idle' }));
      return;
    }
    res.writeHead(404); res.end();
  });
  wss = new WebSocketServer({
    server: httpServer,
    verifyClient: ({ origin }) => allowedOrigin(origin),
  });
  wss.on('connection', ws => {
    const wasConnected = wsClients.size > 0;
    wsClients.add(ws);
    if (!wasConnected) send({ t: 'frontend', connected: true });
    ws.send(JSON.stringify(snapshot()));
    ws.on('message', raw => {
      let m; try { m = JSON.parse(String(raw)); } catch { return; }
      if (m.t === 'target') {
        frontendTarget = m.id ? { id: String(m.id), title: m.title ? String(m.title) : '' } : null;
        refreshTarget();
      } else if (m.t === 'cmd' && typeof m.action === 'string') {
        if (m.action === 'interrupt') interrupt();
        else if (m.action === 'setVoice' && typeof m.v === 'string') { setVoice(m.v); send({ t: 'cmd', action: 'setVoice', v: m.v }); }
        else send({ t: 'cmd', action: m.action });
      } else if (m.t === 'voice' && typeof m.v === 'string') {
        setVoice(m.v); send({ t: 'cmd', action: 'setVoice', v: m.v });
      } else if (m.t === 'speak' && typeof m.text === 'string') {
        lastActivity = Date.now();
        if (lastRequest) { metric('t3', lastRequest); lastRequest = 0; }
        if (interruptedFrontend) {
          if (m.turnId && mutedTurns.size < 24) mutedTurns.add(String(m.turnId));
          return;
        }
        if (!mutedTurns.has(String(m.turnId || 'default'))) sayStreamChunk(m.turnId, m.text);
      } else if (m.t === 'thinking') {
        if (m.v && !frontendThinking) {
          frontendUntil = Date.now() + 300000;
          thinkingTurn = typeof m.turnId === 'string' ? m.turnId : null;
          interruptedFrontend = false;
        }
        frontendThinking = !!m.v;
        if (frontendThinking) lastActivity = Date.now();
        pushState();
      } else if (m.t === 'waiting') {
        if (on && !paused) say(typeof m.text === 'string' && m.text.trim() ? m.text : 'Agent sizdan javob kutyapti, ekranga qarang.');
      } else if (m.t === 'readAloud' && typeof m.id === 'string' && typeof m.text === 'string') {
        readAloud(m.id, m.text);
      } else if (m.t === 'stopReadAloud') {
        hush();
      } else if (m.t === 'hush') {
        hush();
      }
    });
    ws.on('close', () => {
      wsClients.delete(ws);
      if (wsClients.size === 0) {
        frontendTarget = null; frontendThinking = false;
        send({ t: 'frontend', connected: false });
        refreshTarget(); pushState();
      }
    });
  });
  httpServer.on('error', e => console.error(`ws bridge (${WS_PORT}): ${e.message}`));
  httpServer.listen(WS_PORT, '127.0.0.1');
}

const mutedTurns = new Set();
function interrupt() {
  speechEpoch++;
  if (frontendThinking) {
    if (thinkingTurn) mutedTurns.add(thinkingTurn);
    else interruptedFrontend = true;
  }
  for (const key of spokenByTurn.keys()) mutedTurns.add(key);
  while (mutedTurns.size > 24) mutedTurns.delete(mutedTurns.values().next().value);
  hush();
}
process.stdin.on('data', decodeInput(line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.t === 'audio') onAudio(Buffer.from(m.d, 'base64'));
  else if (m.t === 'start') start();
  else if (m.t === 'stop') stop('user');
  else if (m.t === 'interrupt') interrupt();
  else if (m.t === 'pause') pause(!!m.v);
  else if (m.t === 'mic') {
    micOff = !m.v;
    if (on && micOff) {
      broadcast({ t:'level', v:0 });
      endPreview();
      // Reset the partial PCM synchronously. Queue the VAD boundary between
      // old and new frames without invalidating post-unmute input.
      pcm.reset();
      const version = capture;
      chain = chain.then(() => {
        if (version !== capture || !on) return;
        const silent = new Float32Array(512);
        for (let i = 0; hearing && i < 25; i++) segment(silent, 0);
        newSegmenter(false); vad.reset();
      });
    }
    lastActivity = Date.now(); pushSnapshot();
  } else if (m.t === 'pressure') {
    pressure = !!m.v;
    if (pressure) { if (!transcribing) coolDownStt(); if (!speaking && !queue.length) coolDown(); }
    else if (on && USE_WHISPER) warmUpStt();
  }
  else if (m.t === 'played') { if (playing?.id === m.id) playing.done(); }
  else if (m.t === 'echoSafe') { echoSafe = m.v; pushSnapshot(); }
  else if (m.t === 'voice') setVoice(m.v);
  else if (m.t === 'ui') {
    ui = {
      active: !!m.active,
      micOff: !!m.micOff,
      paused: !!m.paused,
      airpods: !!m.airpods,
      needsMicSettings: !!m.needsMicSettings,
      swiftProblem: typeof m.problem === 'string' ? m.problem : '',
    };
    pushSnapshot();
  }
}, onAudio)).on('end', () => process.exit(0));
process.on('exit', () => { try { wss?.close(); httpServer?.close(); } catch {} coolDown(); coolDownStt(); });
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
process.on('SIGTERM', () => process.exit(0));
isReady = true; startBridge(); refreshTarget(); send({ t: 'ready' }); pushSnapshot();
