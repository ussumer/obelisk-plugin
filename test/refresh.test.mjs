import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../trace.mjs',import.meta.url));
test('live query commits complete appends, identifies the Penguin caller, and isolates a damaged file during refresh', t=>{
  const dir=mkdtempSync(join(tmpdir(),'live-query-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const database=join(dir,'db');
  const run=(...args)=>execFileSync(process.execPath,[cli,args[0],database,...args.slice(1)],
    {env:{...process.env,PENGUIN_SESSION_ID:'shared'}});
  const roots=['a','b'].map(name=>join(dir,name));
  const meta=id=>JSON.stringify({type:'session_meta',payload:{session_id:id}})+'\n';
  const text=value=>JSON.stringify({type:'model_msg',payload:{role:'user',type:'text',text:value}})+'\n';
  for(const [i,root] of roots.entries()){
    mkdirSync(root);
    writeFileSync(join(root,'001.jsonl'),meta(i?'second':'shared')+text('initial'));
    run('track',root);
  }
  const script=join(dir,'q.mjs');
  writeFileSync(script,`export default ({sql,fts})=>{
    const caller=sql('SELECT invoking_session() AS id')[0].id;
    return {caller,sessions:sql("SELECT id FROM sessions WHERE source='penguin' AND id=?",caller).map(r=>r.id),
      hits:fts('new').map(r=>[r.session,r.session===caller]).sort(),quote:fts('initial')[0].stable_ref};
  }`);
  const query=()=>JSON.parse(run('query',script));
  const file=join(roots[0],'001.jsonl');
  appendFileSync(file,text('new').trimEnd());
  assert.deepEqual(query().hits,[]);
  appendFileSync(file,'\n');
  appendFileSync(join(roots[1],'001.jsonl'),text('new'));
  const result=query();
  assert.equal(result.caller,'shared');
  assert.deepEqual(result.sessions,['shared']);
  assert.deepEqual(result.hits,[['second',false],['shared',true]]);
  assert.deepEqual(JSON.parse(run('refresh')),{roots:2,added:0});

  appendFileSync(file,text('third'));
  writeFileSync(join(roots[1],'001.jsonl'),meta('second')+text('rewritten'));
  const failure=spawnSync(process.execPath,[cli,'query',database,script],{encoding:'utf8'});
  assert.equal(failure.status,0);
  assert.match(failure.stderr,/prefix changed/);
  assert.equal(JSON.parse(failure.stdout).hits.length,2);
  const db=new DatabaseSync(database,{readOnly:true});
  try {assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'third'").get().n,1);}
  finally {db.close();}
  assert.deepEqual(run('resolve',result.quote),Buffer.from(text('initial')));
});
