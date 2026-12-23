// Voice backend for the T3 Voice app. Speaks JSON lines with the Swift front end:
//   stdin : {t:'start'|'stop'|'interrupt'} {t:'audio',d:<base64 s16le 16 kHz mono>} {t:'played',id} {t:'echoSafe',v} {t:'voice',v:'f1'|'m1'} {t:'pause',v} {t:'mic',v}
//   stdout: {t:'ready'|'state'|'target'|'user'|'agent'|'play'|'stopPlay'|'error'|'ended', ...}
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createVad, createSegmenter } from './vad.mjs';
import { VOICES, speak, warmUp, coolDown } from './tts.mjs';
import { hasWhisper, whisper, warmUpStt, coolDownStt } from './stt.mjs';
import { fixTerms, splitSentences, toSpeakable } from './text.mjs';

const STT = 'http://localhost:8178';
const FIXED_THREAD = process.env.T3V_THREAD;                 // tests only: thread id, or a file holding it, instead of the open chat
const IDLE_END_MS = Number(process.env.T3V_IDLE_MS || 180000); // close the mic if nobody talks
const MAX_SPOKEN = 700;                                      // characters read aloud per agent message
const HINT = "\n\n[Ovozli suhbat: javobing ovozlanib o'qiladi. Qisqa, sodda o'zbekcha (lotin) javob ber; jadval, kod va fayl yo'llarini o'qima, kerak bo'lsa \"ekranda yozdim\" de. Matn nutqdan tanilgan, xato so'zlar bo'lishi mumkin: inglizcha texnik atamalar ko'pincha o'zbekcha so'zga o'xshab yoziladi (masalan \"sammit kush\" = commit push), ma'nosiga qarab tikla; amal xavfli yoki noaniq bo'lsa, qayta so'ra.]";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 't3voice-'));
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const fail = text => send({ t: 'error', text });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- T3: open chat, messages, runs (read-only) ----------
const db = new DatabaseSync(path.join(os.homedir(), '.t3/userdata/statev2.sqlite'), { readOnly: true, timeout: 2000 });
const qOpen = db.prepare(`select thread_id id, title,
    max(coalesce(json_extract(payload_json,'$.opens.openedAt'),0),
        coalesce(cast(strftime('%s', json_extract(payload_json,'$.lastVisitedAt')) as integer)*1000,0)) seen
  from orchestration_v2_projection_threads where deleted_at is null and archived_at is null order by seen desc limit 1`);
const qThread = db.prepare('select thread_id id, title from orchestration_v2_projection_threads where thread_id=?');
const qRun = db.prepare('select status from orchestration_v2_projection_runs where run_id=?');
const qReplies = db.prepare(`select message_id id, json_extract(payload_json,'$.text') text from orchestration_v2_projection_messages
  where thread_id=? and run_id=? and role='assistant' and streaming=0 and created_at>=? order by created_at`);
const openChat = () => FIXED_THREAD ? qThread.get(FIXED_THREAD.startsWith('/') ? fs.readFileSync(FIXED_THREAD, 'utf8').trim() : FIXED_THREAD) : qOpen.get();

let shown = '', openId = null;
function refreshTarget() {
  try {
    const c = openChat();
    if ((c?.id ?? null) !== openId) { openId = c?.id ?? null; if (on) hush(); }   // another chat opened: the old one goes quiet
    const key = c ? c.id + c.title : '-';
    if (key !== shown) { shown = key; send({ t: 'target', id: c?.id ?? null, title: c?.title ?? null }); }
    return c;
  } catch (e) { fail(`T3 bazasi o‘qilmadi: ${e.message}`); }
}

// ---------- state ----------
let on = false, session = 0, hearing = false, transcribing = 0, pending = 0, echoSafe = false;
let lastActivity = 0, lastPlayEnd = 0, prevState = '';
function pushState() {
  const s = !on ? 'idle' : hearing ? 'hearing' : transcribing ? 'transcribing' : speaking ? 'speaking' : pending ? 'thinking' : 'listening';
  if (s !== prevState) { prevState = s; send({ t: 'state', s }); }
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
async function transcribe(f32) {
  const wav = wav16(f32);
  if (hasWhisper) try { return fixTerms(await whisper(wav.subarray(44))); }
  catch (e) { console.error(`whisper: ${e.message}, tinyasr ishlatildi`); }
  const fd = new FormData();
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  fd.append('model', 'tinyasr-uz'); fd.append('language', 'uz-Latn'); fd.append('response_format', 'json');
  const r = await fetch(`${STT}/v1/audio/transcriptions`, { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`STT HTTP ${r.status}`);
  return fixTerms(((await r.json()).text || '').trim());
}
const sttUp = () => fetch(`${STT}/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false);
async function ensureStt() {
  if (await sttUp()) return true;
  spawn('launchctl', ['kickstart', `gui/${process.getuid()}/local.tinyasr.stt`], { stdio: 'ignore' }).on('error', () => {});
  for (let i = 0; i < 10; i++) { await sleep(700); if (await sttUp()) return true; }
  return false;
}

// ---------- speaking: one queue shared by all replies ----------
let voice = VOICES.includes(process.env.T3V_VOICE) ? process.env.T3V_VOICE : 'm1';
let queue = [], speaking = false, playSeq = 0, playing = null, abort = new AbortController();
function say(text) {
  let s = toSpeakable(text).trim();
  if (s.length > MAX_SPOKEN) s = s.slice(0, MAX_SPOKEN).replace(/[^.!?…]*$/, '') + ' Qolgani ekranda.';
  if (paused) return;                                        // paused: the reply stays on screen only
  for (const text of splitSentences(s)) queue.push({ text });
  pump();
}
function prefetch() {
  for (const it of queue.slice(0, 2)) if (!it.audio) { it.audio = speak(it.text, { voice, dir: TMP, signal: abort.signal }); it.audio.catch(() => {}); }
}
async function pump() {
  if (speaking) return;
  speaking = true;
  while (on && queue.length) {
    prefetch();
    const it = queue[0]; const mine = abort;
    try {
      const file = await it.audio;
      while (hearing && !mine.signal.aborted) await sleep(100);   // never talk over the user
      if (mine.signal.aborted) continue;
      queue.shift(); prefetch();
      const id = ++playSeq; pushState();
      await new Promise(done => { playing = { id, done }; send({ t: 'play', id, file, text: it.text }); setTimeout(done, 60000).unref(); });
      playing = null; fs.rmSync(file, { force: true });
    } catch (e) {
      if (mine.signal.aborted) continue;
      queue.shift(); fail(`Ovozlab bo‘lmadi: ${e.message}`);
    }
  }
  speaking = false; lastPlayEnd = lastActivity = Date.now(); pushState();
}
function setVoice(v) {
  if (!VOICES.includes(v) || v === voice) return;
  voice = v; for (const it of queue) it.audio = null; if (on) prefetch();   // sentences not started yet use the new voice
}
let paused = false, micOff = false;                          // mic off: the app sends silence, replies are still read aloud
function pause(v) {
  paused = v; if (!on) return;
  if (v) hush();
  newSegmenter(); lastActivity = Date.now(); pushState();      // forget the half-heard sentence
}
function hush() {
  queue = []; abort.abort(); abort = new AbortController();
  if (playing) { send({ t: 'stopPlay' }); playing.done(); }
}

// ---------- one turn ----------
const hinted = new Set(), DONE = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back', 'error']);
function t3Send(id, text) {
  return new Promise((resolve, reject) => {
    const p = spawn('t3', ['thread', 'send', '--json', id, '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d); p.on('error', reject);
    p.on('close', code => { try { if (code) throw 0; resolve(JSON.parse(out)); } catch { reject(new Error(`T3 xabarni olmadi: ${(err || out).trim().slice(0, 200)}`)); } });
    p.stdin.end(text);
  });
}
async function turn(f32, chat) {
  const mine = session; let text;
  transcribing++; pushState();
  try { text = await transcribe(f32); } catch (e) { fail(`Nutq matnga aylanmadi: ${e.message}`); return; }
  finally { transcribing--; pushState(); }
  if (mine !== session || !on) return;
  if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 3) return;
  lastActivity = Date.now();
  send({ t: 'user', text, chat: chat.title });
  pending++; pushState();
  try {
    const since = new Date(Date.now() - 1000).toISOString();
    const { runId } = await t3Send(chat.id, hinted.has(chat.id) ? text : text + HINT);
    hinted.add(chat.id);
    const spoken = new Set(); let asked = false;
    while (on && mine === session) {
      const status = qRun.get(runId)?.status ?? 'queued';     // read before messages, so none is missed at the end
      for (const m of qReplies.all(chat.id, runId, since)) {
        if (spoken.has(m.id) || !m.text?.trim()) continue;
        spoken.add(m.id); if (chat.id !== openId) continue;                       // user moved on: that reply stays on screen in its own chat
        send({ t: 'agent', text: m.text }); say(m.text);
      }
      if (DONE.has(status)) { if (status !== 'completed') fail(`Agent ishi tugamadi (${status})`); break; }
      if (/wait/.test(status) && !asked) { asked = true; if (chat.id === openId) say('Agent sizdan javob kutyapti, ekranga qarang.'); }
      await sleep(150);
    }
  } catch (e) { fail(e.message); }
  finally { pending--; lastActivity = Date.now(); pushState(); }
}

// ---------- microphone frames ----------
const vad = await createVad();
let chat = null, segment, recent = [], loud = 0;
function newSegmenter() {
  hearing = false; recent = []; loud = 0;
  segment = createSegmenter({
    silenceMs: 800,
    onStart: () => { hearing = true; chat = refreshTarget(); pushState(); },
    onEnd: a => { hearing = false; if (a && chat) turn(a, chat); else if (a) fail('T3’da ochiq chat topilmadi'); pushState(); },
  });
}
async function onFrame(frame) {
  if (!on) return;
  const p = await vad.feed(frame);
  if (playing) {
    if (!echoSafe) return;                                   // own voice would come back through the speaker
    recent.push([frame, p]); if (recent.length > 25) recent.shift();
    loud = recent.filter(([, q]) => q > 0.8).length;
    if (loud >= 14) { hush(); lastPlayEnd = 0; const r = recent; recent = []; for (const [f, q] of r) segment(f, q); }  // ~450 ms of real speech interrupts
    return;
  }
  recent = [];
  if (!echoSafe && Date.now() - lastPlayEnd < 400) return;
  segment(frame, p);
}
let rest = Buffer.alloc(0), chain = Promise.resolve();
function onAudio(buf) {
  rest = Buffer.concat([rest, buf]);
  while (rest.length >= 1024) {
    const f = new Float32Array(512); for (let i = 0; i < 512; i++) f[i] = rest.readInt16LE(i * 2) / 32768;
    rest = rest.subarray(1024);
    chain = chain.then(() => onFrame(f)).catch(e => fail(`Ovoz tahlili: ${e.message}`));
  }
}

// ---------- session ----------
async function start() {
  if (on) return;
  if (!(await ensureStt()) && !hasWhisper) { fail('Nutqni tanish serveri ishlamayapti (localhost:8178)'); send({ t: 'ended', reason: 'stt' }); return; }
  session++; on = true; warmUp(); warmUpStt(); lastActivity = Date.now(); vad.reset(); newSegmenter(); refreshTarget(); pushState();
}
function stop(reason) {
  if (!on) return;
  on = false; session++; hush(); coolDown(); coolDownStt(); hearing = false; pushState(); send({ t: 'ended', reason });
}
setInterval(() => {
  refreshTarget();
  if (hearing || pending || speaking) lastActivity = Date.now();
  if (on && Date.now() - lastActivity > IDLE_END_MS * (paused || micOff ? 10 : 1)) stop('idle');   // nothing can be overheard while off
}, 700);

readline.createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.t === 'audio') onAudio(Buffer.from(m.d, 'base64'));
  else if (m.t === 'start') start();
  else if (m.t === 'stop') stop('user');
  else if (m.t === 'interrupt') hush();
  else if (m.t === 'pause') pause(!!m.v);
  else if (m.t === 'mic') { micOff = !m.v; lastActivity = Date.now(); }
  else if (m.t === 'played') { if (playing?.id === m.id) playing.done(); }
  else if (m.t === 'echoSafe') echoSafe = m.v;
  else if (m.t === 'voice') setVoice(m.v);
}).on('close', () => process.exit(0));
process.on('exit', () => { coolDown(); coolDownStt(); });
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
process.on('SIGTERM', () => process.exit(0));
refreshTarget(); send({ t: 'ready' });
