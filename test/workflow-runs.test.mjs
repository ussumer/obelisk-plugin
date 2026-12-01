import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';
import { evidence } from '../.test-build/test/support/previous-api/evidence.js';

test('native Claude run is discoverable before its parent result, and its previous bytes remain citable', t => {
  const root = mkdtempSync(join(tmpdir(), 'native-run-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, {recursive:true, force:true}); });
  const owner = 'research';
  const id = 'run-201';
  const dir = join(root, owner);
  const agent = join(dir,'subagents','workflows',id);
  mkdirSync(agent,{recursive:true});
  mkdirSync(join(dir,'workflows'));
  const manifest = join(dir,'workflows','review.json');
  const record = (role, content) => JSON.stringify({type:role,sessionId:owner,cwd:'/study',message:{role,content}})+'\n';
  const original = {runId:id,workflowName:'Compare',timestamp:'2026-11-30T23:00:00Z',status:'running',
    workflowProgress:[{type:'workflow_agent',agentId:'42',label:'Index reviewer'}]};
  const snapshot = JSON.stringify(original,null,2);
  writeFileSync(manifest,snapshot);
  writeFileSync(join(root,owner+'.jsonl'),record('assistant',[{type:'tool_use',id:'t',name:'Workflow',input:{}}]));
  writeFileSync(join(agent,'agent-42.jsonl'),record('assistant','Compared the index.'));
  assert.equal(importDirectory(db,root,'claude'),3);
  const api = evidence(db);
  assert.deepEqual(api.workflows({after:'2026-12-01T00:00:00Z'}),[]);
  assert.equal(api.workflows({session:owner})[0].run_id,id);
  assert.deepEqual(api.workflows({sessionId:'unrelated'}),[]);
  assert.deepEqual(api.workflows({source:'codex'}),[]);
  assert.deepEqual(api.workflows({projectPath:'/other'}),[]);
  assert.equal(api.workflows({projectPath:'/study'})[0].run_id,id);
  const first=api.workflowTree(id);
  assert.equal(first.parent,null);
  assert.equal(first.agents[0].messageCount,1);
  const output=record('user',[{type:'tool_result',tool_use_id:'t',content:[{type:'text',text:'Run ID: '+id}]}]);
  appendFileSync(join(root,owner+'.jsonl'),output);
  // A late transcript alone establishes the parent, even when the run file is unchanged.
  assert.equal(importDirectory(db,root,'claude'),1);
  const parent=api.workflowTree(id,owner).parent;
  assert.equal(parent.callId,'t');
  assert.deepEqual([...api.raw(parent.result)],[Buffer.from(output)]);
  writeFileSync(manifest,JSON.stringify({...original,status:'complete',result:{tests:2}}));
  assert.equal(importDirectory(db,root,'claude'),1);
  assert.equal(importDirectory(db,root,'claude'),0);
  assert.equal(api.workflows().length,1);
  assert.deepEqual(api.workflowTree(id).run.result,{tests:2});
  assert.deepEqual([...api.raw(first.citation)],[Buffer.from(snapshot)]);
});

test('a workflow watermark points to the exact published version even after later revisions', async t => {
  const {primitives}=await import('../skills/history-research/scripts/primitives.js');
  const root=mkdtempSync(join(tmpdir(),'workflow-changefeed-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const dir=join(root,'owner','workflows');
  mkdirSync(dir,{recursive:true});
  const file=join(dir,'run.json');
  const bytes=['running','complete'].map(status=>JSON.stringify({runId:'r',status},null,2));
  for(const version of bytes){
    writeFileSync(file,version);
    importDirectory(db,root,'claude');
    importDirectory(db,root,'claude');
  }
  const api=primitives(db);
  const rows=api.sql("SELECT stable_ref FROM ingest_changes WHERE kind='workflow-head' ORDER BY seq");
  assert.deepEqual(rows.map(row=>api.resolve(row.stable_ref).toString()),bytes);
});
