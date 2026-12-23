// End-to-end check without the app: streams WAV files to backend.mjs in real time, like the microphone does.
// usage: T3V_THREAD=<test thread> node backend-test.mjs a.wav [b.wav ...]   (each file is sent after the previous reply was "played")
import { spawn, execFileSync } from 'node:child_process';
const files = process.argv.slice(2), t0 = Date.now();
const p = spawn('node', ['--no-warnings', 'backend.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] });
const tx = m => p.stdin.write(JSON.stringify(m) + '\n');
let pcm = Buffer.alloc(0), started = false, replied = true, bye = 0;
setInterval(() => {
  if (!started) return;
  if (!pcm.length && replied && files.length) { replied = false; pcm = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', files.shift(), '-ar', '16000', '-ac', '1', '-f', 's16le', '-']); console.log('--- gapirish boshlandi'); }
  const c = pcm.length ? pcm.subarray(0, 3200) : Buffer.alloc(3200); pcm = pcm.subarray(c.length * (pcm.length ? 1 : 0));
  tx({ t: 'audio', d: c.toString('base64') });
}, 100);
let buf = '';
p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
  console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(5), JSON.stringify(m).slice(0, 230));
  if (m.t === 'ready') { tx({ t: 'echoSafe', v: true }); tx({ t: 'start' }); }
  if (m.t === 'state' && m.s === 'listening') { started = true; if (bye) { clearTimeout(bye); } bye = setTimeout(() => { if (replied && !files.length && !pcm.length) { tx({ t: 'stop' }); setTimeout(() => process.exit(0), 300); } }, 1500); }
  if (m.t === 'play') { replied = false; setTimeout(() => { tx({ t: 'played', id: m.id }); replied = true; }, 900); }
} });
setTimeout(() => { console.log('VAQT TUGADI'); process.exit(1); }, 90000);
