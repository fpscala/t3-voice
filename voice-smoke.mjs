// Local models, synthetic WAV, disposable T3 DB + mock command. No actual thread or network.
import { DatabaseSync } from 'node:sqlite';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { isLocal } from './tts.mjs';
import { hasWhisper } from './stt.mjs';

assert.ok(isLocal && hasWhisper, 'Requires local Gapiring and Whisper');
const pcm = execFileSync('ffmpeg', ['-loglevel','error','-i',process.argv[2],'-ar','16000','-ac','1','-f','s16le','-']);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-smoke-'));
const data = path.join(home,'.t3/userdata');
fs.mkdirSync(data,{recursive:true});
const db = new DatabaseSync(path.join(data,'statev2.sqlite'));
db.exec(`
  create table orchestration_v2_projection_threads(thread_id,title,payload_json,deleted_at,archived_at);
  insert into orchestration_v2_projection_threads values ('fixture','test','{}',null,null);
  create table orchestration_v2_projection_runs(run_id,status);
  insert into orchestration_v2_projection_runs values ('test','running');
  create table orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,payload_json);
  insert into orchestration_v2_projection_messages values ('msg','fixture','test','assistant',1,'2999','{"text":"Salom. Ik"}');
`);
fs.writeFileSync(path.join(home,'t3'), `#!/bin/sh
read -r line
echo '{"runId":"test"}'
`, {mode:0o700});
const mock = 'globalThis.fetch=async url=>Response.json({preview:true,text:"preview"});';
const p = spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),'backend.mjs'],{
  env:{PATH:home, HOME:home, HF_HOME:process.env.HF_HOME || path.join(os.homedir(),'.cache/huggingface'),
    T3V_WS_PORT:'0', T3V_STT:'whisper', T3V_METRICS:'1', HF_HUB_OFFLINE:'1'},
  stdio:['pipe','pipe','inherit']
});
const tx = (t, extra={}) => p.stdin.write(JSON.stringify({t,...extra})+'\n');
const timer = setTimeout(()=>p.kill(),30000);
let started = false, partial = false, cleared = false, users = 0;
const spoken = [], metrics = new Set();
try {
  for await (const line of createInterface({input:p.stdout})) {
    const m = JSON.parse(line);
    if (m.t === 'ready') tx('start');
    if (m.t === 'error') throw new Error(m.text);
    if (!started && m.t === 'state' && m.s === 'listening') {
      started = true;
      const audio = Buffer.concat([pcm,Buffer.alloc(32000)]);
      for (let i=0;i<audio.length;i+=4096) {
        const chunk = audio.subarray(i,i+4096), header = Buffer.alloc(5);
        header.writeUInt32BE(chunk.length,1);
        p.stdin.write(Buffer.concat([header,chunk]));
      }
    }
    if (m.t === 'partial' && m.text) partial = true;
    if (m.t === 'partial' && !m.text && partial) cleared = true;
    if (m.t === 'user') { users++; assert.notEqual(m.text,'preview'); }
    if (m.t === 'metric') metrics.add(m.stage);
    if (m.t === 'play') {
      assert.ok(fs.statSync(m.file).size > 44);
      spoken.push(m.text); tx('played',{id:m.id});
      if (spoken.length === 1) db.exec(`
        update orchestration_v2_projection_messages set streaming=0,payload_json='{"text":"Salom. Ikkinchi gap."}';
        update orchestration_v2_projection_runs set status='completed';`);
      else tx('stop');
    }
    if (m.t === 'ended') break;
  }
  assert.equal(partial,true);
  assert.equal(cleared,true);
  assert.equal(users,1);
  assert.deepEqual(spoken,['Salom.','Ikkinchi gap.']);
  assert.deepEqual(metrics,new Set(['vadTail','stt','t3','tts']));
  console.log('PASS partial → single final → streaming SQLite → two synthesized sentences');
} finally {
  clearTimeout(timer); p.stdin.end(); db.close();
  fs.rmSync(home,{recursive:true,force:true});
}
