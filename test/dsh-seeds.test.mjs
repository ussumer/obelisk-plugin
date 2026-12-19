import test from 'node:test';
import { primitives } from '../skills/history-research/scripts/primitives.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callRecords, importDirectory, search } from '../src/trace.mjs';
import { evidence } from '../.test-build/test/support/previous-api/evidence.js';

test('DSH seeded children contribute only their own evidence, including across interrupted appends and generations',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-seed-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const child=join(root,'child');
  mkdirSync(child);
  const file=join(child,'session.v3.jsonl');
  const encode=rows=>rows.map(row=>JSON.stringify(row)+'\n').join('');
  const header={type:'session',version:3,id:'child',parentSession:'parent',isSeeded:true};
  const text=(seq,value)=>({seq,type:'user/message',data:{content:[{type:'text',text:value}]}});
  const copiedCall={seq:1,type:'tool/call',data:{callId:'dup',name:'read',arguments:'{}'}};
  const boundary=seq=>({type:'session/end-seed',seq,data:{inherited:true}});
  const head=encode([header,text(0,'copied'),copiedCall]);
  writeFileSync(file,head);
  assert.equal(importDirectory(db,root,'dsh'),3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM dsh_current').get().n,0);
  const tail=encode([boundary(2),text(3,'nested copy'),boundary(4),text(5,'native')]);
  appendFileSync(file,tail);
  assert.equal(importDirectory(db,root,'dsh'),4);
  const api=evidence(db);
  assert.deepEqual(api.search('copied'),[]);
  assert.deepEqual(search(db,'nested'),[]);
  assert.deepEqual(callRecords(db,'child','dup','dsh'),[]);
  assert.deepEqual(primitives(db).toolChain('dsh', 'child', 'dup'), []);
  assert.equal(api.search('native').length,1);
  assert.equal(api.subagents('parent')[0].messageCount,1);
  const citation=api.session('dsh','child');
  assert.equal(Buffer.concat([...api.raw(citation)]).toString(),head+tail);

  // An older child uses the header count. A root carrying similar metadata
  // is independent evidence and is never cut as if it were a child.
  for (const [name,parentSession] of [['legacy','parent'],['main',undefined]]) {
    const dir=join(root,name);
    mkdirSync(dir);
    writeFileSync(join(dir,'session.jsonl'),encode([{type:'session',version:0,id:name,parentSession,seedLength:1},
      text(0,'first'),text(1,'second')]));
  }
  importDirectory(db,root,'dsh');
  assert.deepEqual(api.search('first').map(r=>r.session),['main']);
  assert.equal(api.search('second').length,2);
});

test('first import archives older generations while late appends cannot regress the active head', t => {
  const root=mkdtempSync(join(tmpdir(),'dsh-generations-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  for (const version of [4,3]) {
    writeFileSync(join(root,`session.v${version}.jsonl`),JSON.stringify({type:'session',id:'s',version})+'\n');
  }
  assert.equal(importDirectory(db,root,'dsh'),2);
  appendFileSync(join(root,'session.v3.jsonl'),'{"type":"note"}\n');
  assert.equal(importDirectory(db,root,'dsh'),1);
  assert.equal(db.prepare('SELECT segment FROM dsh_current').get().segment,'session.v4.jsonl');
  assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n,3);
});
