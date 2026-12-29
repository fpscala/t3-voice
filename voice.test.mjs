import test from 'node:test';
test('streaming holds tables and recovers final prose after punctuation edits', async () => {
  const { speechCursor, toSpeakable } = await import('./text.mjs');
  const table = speechCursor(), edited = speechCursor();
  assert.equal(table('| Holat. Keyingi |'), '');
  assert.equal(toSpeakable(table('| Holat. Keyingi |\nTamom.',true)), 'Tamom.');
  assert.equal(edited('Salom. Ke'), 'Salom. ');
  assert.equal(edited('Salom! Keyin.'), '');
  assert.equal(edited('Salom! Keyin.',true), 'Keyin.');
});
test('streamed reply speaks stable prose once, never an open code fence', async () => {
  const { speechCursor } = await import('./text.mjs');
  const take = speechCursor();
  assert.equal(take('Salom. Key'), 'Salom. ');
  assert.equal(take('Salom. Keyingi. ```js\nx. y'), 'Keyingi. ');
  assert.equal(take('Salom. Keyingi. ```js\nx. y'), '');
  assert.equal(take('Salom. Keyingi. ```js\nx. y\n``` Tamom', true), '```js\nx. y\n``` Tamom');
  assert.equal(take('Salom.',true),'');
});
test('binary mic packets preserve newlines and split samples across stdin reads', async () => {
  const { decodeInput, pcmFrames } = await import('./audio-input.mjs');
  const frames = [], lines = [];
  const pcm = pcmFrames(f=>frames.push(f));
  const feed = decodeInput(s=>lines.push(s),pcm);
  const wire = Buffer.concat([Buffer.from('{"t":"start"}\n'),Buffer.from([0,0,0,4,0]),Buffer.alloc(1024,10),Buffer.from('{"t":"stop"}\n')]);
  for (const b of wire) feed(Buffer.of(b));
  assert.deepEqual(lines,['{"t":"start"}','{"t":"stop"}']);
  assert.equal(frames.length,1);
  assert.equal(frames[0][511],2570/32768);
});
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSegmenter } from './vad.mjs';

test('short command ends within 500 ms, long dictation emits previews and tolerates 640 ms pauses', () => {
  const ends = [], previews = [];
  const feed = createSegmenter({ adaptive:true, silenceMs:800, onPartial:a=>previews.push(a), onEnd:a=>ends.push(a) });
  function frames(n,p) { for(let i=0;i<n;i++) feed(new Float32Array(512).fill(p),p); }
  frames(15,1); frames(15,0);
  assert.equal(ends.length,1);
  frames(80,1); frames(20,0);
  assert.ok(previews.length);
  assert.equal(ends.length,1);
  frames(10,1); frames(25,0);
  assert.equal(ends[1].length,135*512);
});

test('a stalled local synthesizer times out and next request starts a fresh worker', async t => {
  const dir = fs.mkdtempSync(path.join(import.meta.dirname, '.voice-test-'));
  fs.mkdirSync(path.join(dir, '.venv/bin'), { recursive: true });
  for (const file of ['tts.mjs','edge-tts.mjs','gec.ts']) fs.copyFileSync(file, path.join(dir,file));
  fs.writeFileSync(path.join(dir,'.venv/bin/python'), `#!/bin/sh
read -r line
case "$line" in *'"id":1,'*) exec cat >/dev/null;; esac
echo '{"id":2}'
`, { mode: 0o700 });
  const tts = await import(path.join(dir,'tts.mjs'));
  t.after(() => { tts.coolDown(); fs.rmSync(dir, {recursive:true, force:true}); });
  const opts = { voice:'m1', dir, timeoutMs:100 };
  let timer;
  try {
    await assert.rejects(Promise.race([tts.speak('test',opts),
      new Promise(resolve => { timer = setTimeout(resolve, 1500); })]), /javob bermadi/);
  } finally { clearTimeout(timer); }
  assert.equal(await tts.speak('next', {...opts,timeoutMs:1000}),path.join(dir,'2.wav'));
});
