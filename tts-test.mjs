// Makes one sentence with each voice, checks cancelling. usage: node tts-test.mjs <out dir>
import { VOICES, isLocal, speak, coolDown } from './tts.mjs';
const dir = process.argv[2]; console.log('local', isLocal);
for (const voice of [...VOICES, ...VOICES]) { const t = Date.now(); console.log(voice, await speak('Buyurtma tayyor, uni ertaga soat o‘n birda yetkazamiz.', { voice, dir }), Date.now() - t, 'ms'); }
if (isLocal) {
  const c = new AbortController(), long = speak('Bu juda uzun gap. '.repeat(20), { voice: 'f1', dir, signal: c.signal }).catch(e => e.message);
  setTimeout(() => c.abort(), 300); const t = Date.now();
  console.log('cancelled:', await long); await speak('Keyingi gap.', { voice: 'm1', dir }); console.log('next after cancel', Date.now() - t, 'ms');
}
coolDown();
