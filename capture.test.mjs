// Exercise asynchronous microphone and recognition boundaries using synthetic speech.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';

for (const rapidMute of [true, false]) {
  test(rapidMute ? 'speech immediately after unmute survives queued VAD' : 'slow first final cannot be overtaken',
    { skip: !process.env.T3V_TEST_WAV }, async t => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(),'voice-order-'));
      t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
      fs.mkdirSync(path.join(home,'.t3/userdata'),{recursive:true});
      const db = new DatabaseSync(path.join(home,'.t3/userdata/statev2.sqlite'));
      db.exec(`
        create table orchestration_v2_projection_threads(thread_id,title,payload_json,deleted_at,archived_at);
        insert into orchestration_v2_projection_threads values ('fixture','test','{}',null,null);
        create table orchestration_v2_projection_runs(run_id,status);
        insert into orchestration_v2_projection_runs values ('test','completed');
        create table orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,payload_json);
      `);
      db.close();
      fs.writeFileSync(path.join(home,'t3'), '#!/bin/sh\nread -r line\necho \'{"runId":"test"}\'\n',{mode:0o700});
      const mock = `let n=0; globalThis.fetch = async url=>{
        if(url.endsWith('/health')) return Response.json({});
        const first = !n++;
        if(first) await new Promise(r=>setTimeout(r,800));
        return Response.json({text:first?'birinchi':'ikkinchi'});
      };`;
      const pcm = execFileSync('ffmpeg',['-loglevel','error','-i',process.env.T3V_TEST_WAV,'-ar','16000','-ac','1','-f','s16le','-']);
      const audio = Buffer.concat([pcm,Buffer.alloc(32000)]);
      const p = spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),'backend.mjs'],{
        env:{HOME:home,PATH:home,T3V_WS_PORT:'0'},stdio:['pipe','pipe','inherit']
      });
      const timer = setTimeout(()=>p.kill(),5000);
      t.after(()=>{clearTimeout(timer);p.stdin.end();});
      const users = [], expected = rapidMute ? ['birinchi'] : ['birinchi','ikkinchi'];
      let started = false;
      const json = obj=>JSON.stringify(obj)+'\n';
      for await (const line of createInterface({input:p.stdout})) {
        const m = JSON.parse(line);
        if (m.t === 'ready') p.stdin.write(json({t:'pressure',v:true})+json({t:'start'}));
        if (!started && m.t === 'state' && m.s === 'listening') {
          started = true;
          const speech = json({t:'audio',d:audio.toString('base64')});
          const head = json({t:'audio',d:Buffer.alloc(1024).toString('base64')})+json({t:'mic',v:false})+json({t:'mic',v:true});
          // End the first post-mute frame in the same write as the generation change.
          const packet = Buffer.alloc(1029); packet.writeUInt32BE(1024,1);
          p.stdin.write(rapidMute ? Buffer.concat([Buffer.from(head),packet,Buffer.from(speech)]) : speech+speech);
        }
        if (m.t === 'error') throw new Error(m.text);
        if (m.t === 'user') users.push(m.text);
        if (users.length === expected.length) break;
      }
      assert.deepEqual(users,expected);
    });
}
