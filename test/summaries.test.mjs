import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,writeFileSync,mkdirSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDirectory } from '../src/trace.mjs';
import { evidence } from '../.test-build/test/support/previous-api/evidence.js';

test('recorded summaries preserve native source, scope and original bytes across harnesses',t=>{
  const root=mkdtempSync(join(tmpdir(),'summaries-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const rows={
    penguin:[
      {type:'session_meta',payload:{session_id:'s',workspace:'/one'}},
      {type:'model_msg',payload:{type:'text',role:'user',text:'I quoted [context_summary] here.'}},
      {type:'model_msg',payload:{type:'text',role:'user',text:'[context_summary]\nKept SQLite.'}}],
    codex:[
      {type:'session_meta',payload:{id:'s',cwd:'/two'}},
      {type:'compacted',payload:{message:'Previously discussed storage.'}}],
    claude:[
      {type:'system',sessionId:'s',cwd:'/one',subtype:'away_summary',content:'Earlier tests passed.'}],
    dsh:[
      {type:'session',version:4,id:'s',cwd:'/two'},
      {type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'Please summarize.'}]}},
      {type:'user/message',data:{source:{kind:'compact-checkpoint'},content:[{type:'text',text:'Resume tests.'}]}}],
  };
  const expected=new Map();
  for(const [source,records] of Object.entries(rows)){
    const dir=join(root,source);
    mkdirSync(dir);
    const lines=records.map((r,i)=>JSON.stringify({...r,timestamp:new Date(1700000000000+i*1000).toISOString()})+'\r\n');
    writeFileSync(join(dir,source==='dsh'?'session.v4.jsonl':'trace.jsonl'),lines.join(''));
    importDirectory(db,dir,source);
    expected.set(source,Buffer.from(lines.at(-1)));
  }
  const recorded = db.prepare('SELECT * FROM summaries ORDER BY source').all();
  assert.deepEqual(recorded.map(r => [r.source, r.content]), [
    ['claude', 'Earlier tests passed.'], ['codex', 'Previously discussed storage.'],
    ['dsh', 'Resume tests.'], ['penguin', '[context_summary]\nKept SQLite.'],
  ]);
  for (const row of recorded) {
    assert.ok(row.id && row.stable_ref);
    assert.equal(row.session_id, 's');
  }
  const api=evidence(db);
  const summaries=api.summaries('s');
  assert.equal(summaries.length,4);
  for(const result of summaries) assert.deepEqual([...api.raw(result.citation)],[expected.get(result.provider)]);
  assert.deepEqual(api.summaries({projectPath:'/two',sessions:['s']}).map(r=>r.source),['compact-checkpoint','compacted']);
  assert.equal(api.summaries({source:'claude'})[0].source,'away_summary');
  assert.deepEqual(api.summaries({sessions:[]}),[]);
  assert.deepEqual(api.summaries({after:'2026-01-01T00:00:00Z'}),[]);
});
