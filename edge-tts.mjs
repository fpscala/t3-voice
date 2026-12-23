import WebSocket from 'ws';
import crypto from 'node:crypto';
import { generateEdgeSecMsGec, TRUSTED_CLIENT_TOKEN, SEC_MS_GEC_VERSION, EDGE_USER_AGENT, EDGE_BASE_URL, EDGE_OUTPUT_FORMAT } from './gec.ts';

const hex = () => crypto.randomBytes(16).toString('hex');
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const stamp = () => new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)');

/** Synthesize one sentence -> { audio: Buffer(mp3), firstAudioMs }. Rejects on error/stall. */
export function synthesize(text, { voice = 'uz-UZ-SardorNeural', rate = 0, signal } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const url = `wss://${EDGE_BASE_URL}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&ConnectionId=${hex()}&Sec-MS-GEC=${generateEdgeSecMsGec(Math.floor(Date.now() / 1000))}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const ws = new WebSocket(url, { headers: {
      Pragma: 'no-cache', 'Cache-Control': 'no-cache',
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      'User-Agent': EDGE_USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9',
      Cookie: `muid=${hex().toUpperCase()};`,
    }});
    const chunks = []; let first = null; let done = false;
    const fin = (err) => { if (done) return; done = true; clearTimeout(stall); try { ws.close(); } catch {} err ? reject(err) : resolve({ audio: Buffer.concat(chunks), firstAudioMs: first }); };
    const stall = setTimeout(() => fin(new Error('edge-tts stalled')), 15000);
    signal?.addEventListener('abort', () => fin(new Error('aborted')));
    ws.on('unexpected-response', (_q, res) => fin(new Error(`edge-tts HTTP ${res.statusCode}`)));
    ws.on('error', e => fin(e));
    ws.on('close', () => fin(chunks.length ? undefined : new Error('edge-tts closed without audio')));
    ws.on('open', () => {
      ws.send(`X-Timestamp:${stamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        JSON.stringify({ context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' }, outputFormat: EDGE_OUTPUT_FORMAT } } } }));
      const pct = `${rate >= 0 ? '+' : ''}${rate}%`;
      ws.send(`X-RequestId:${hex()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${stamp()}\r\nPath:ssml\r\n\r\n` +
        `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='uz-UZ'><voice name='${voice}'><prosody pitch='+0Hz' rate='${pct}' volume='+0%'>${esc(text)}</prosody></voice></speak>`);
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const hl = data.readUInt16BE(0);
        const head = data.subarray(2, 2 + hl).toString();
        if (head.includes('Path:audio')) { if (first === null) first = Date.now() - t0; chunks.push(data.subarray(2 + hl)); }
      } else if (data.toString().includes('Path:turn.end')) fin();
    });
  });
}

if (process.argv[1]?.endsWith('edge-tts.mjs')) {
  const [text, out] = process.argv.slice(2);
  const t = Date.now();
  const r = await synthesize(text, {});
  (await import('node:fs')).writeFileSync(out, r.audio);
  console.log('bytes', r.audio.length, 'firstAudioMs', r.firstAudioMs, 'totalMs', Date.now() - t);
}
