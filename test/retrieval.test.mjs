import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDirectory } from '../src/trace.mjs';
import { evidence } from '../.test-build/test/support/previous-api/evidence.js';

test('search hits retain exact citations; chronological and parent windows distinguish sibling branches', t => {
  const root = mkdtempSync(join(tmpdir(),'messages-'));
  const db = new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const input = [
    ['root',null,'choose store'], ['sibling','root','try file'], ['tip','root','sqlite-only decision'],
  ].map(([uuid,parentUuid,text])=>JSON.stringify({type:'assistant',sessionId:'trial',uuid,parentUuid,
    timestamp:'2026-11-30T16:00:00Z',message:{content:text}})+'\n');
  writeFileSync(join(root,'trial.jsonl'),input.join(''));
  importDirectory(db,root,'claude');
  const api = evidence(db);
  const [tip] = api.search('sqlite-only',{source:'claude',after:'2026-12-01T00:00:00+08:00',snippetTokens:2});
  assert.ok(tip.text.includes('['));
  assert.deepEqual([...api.raw(api.message(tip))],[Buffer.from(input[2])]);
  assert.deepEqual(api.search('sqlite',{before:'2026-12-01T00:00:00+08:00'}),[]);
  assert.deepEqual(api.messages({around:tip,beforeCount:1,afterCount:0}).messages.map(x=>x.text),
    ['try file','sqlite-only decision']);
  const parents = api.messages({around:tip,relation:'parents',beforeCount:1});
  assert.deepEqual(parents.messages.map(x=>x.text),['choose store','sqlite-only decision']);
  assert.equal(parents.hasMore,false);
  const options = {source:'claude',sessionId:'trial',limit:2};
  const first = api.messages(options);
  const second = api.messages({...options,cursor:first.nextCursor});
  assert.equal(first.hasMore,true);
  assert.equal(second.nextCursor,null);
  assert.deepEqual([...first.messages,...second.messages].map(x=>x.text),
    ['choose store','try file','sqlite-only decision']);
});

test('Codex late events replace response mirrors in retrieval and preserve every raw record', t => {
  const root = mkdtempSync(join(tmpdir(),'codex-policy-'));
  const db = new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const file = join(root,'rollout.jsonl');
  const response = (role,text) => ({type:'response_item',payload:{type:'message',role,content:[{type:'input_text',text}]}});
  const event = message => ({type:'event_msg',payload:{type:'user_message',message}});
  const rows = [
    {type:'session_meta',payload:{id:'s'}}, response('user','quartz prompt'),response('user','quartz injected'),
    response('developer','quartz developer'), response('user','<environment_context>quartz</environment_context>'),
    response('assistant','<environment_context>quartz quotation</environment_context>'),
  ];
  const write = () => writeFileSync(file,rows.map(r=>JSON.stringify(r)+'\n').join(''));
  write();importDirectory(db,root,'codex');
  const api = evidence(db);
  const old = api.message(api.search('"quartz prompt"')[0]);
  rows.push(event('quartz prompt'),event('quartz prompt'));
  write();importDirectory(db,root,'codex');
  const hits = api.search('quartz');
  assert.deepEqual(hits.map(h=>h.kind).sort(),['message','user_message','user_message']);
  assert.equal(api.search('quartz',{includeMeta:true}).length,4);
  assert.equal(api.messages({around:old}),null);
  assert.deepEqual(JSON.parse([...api.raw(old)][0]),rows[1]);
  const opts={source:'codex',sessionId:'s'};
  assert.equal(api.messages(opts).messages.length,3);
  const meta=api.search('injected',{includeMeta:true})[0];
  assert.equal(api.messages({around:meta}).anchor.is_meta,1);
  assert.equal(api.messages({...opts,includeMeta:true}).messages.length,4);
});

test('Claude parent lookup traverses a meta bridge without exposing it as ordinary evidence', t => {
  const root=mkdtempSync(join(tmpdir(),'claude-bridge-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const rows=[['a',null,'research'],['b','a','<system-reminder>research reminder'],['c','b','research conclusion']];
  writeFileSync(join(root,'s.jsonl'),rows.map(([uuid,parentUuid,content])=>
    JSON.stringify({type:'user',sessionId:'s',uuid,parentUuid,message:{role:'user',content}})+'\n').join(''));
  importDirectory(db,root,'claude');
  const api=evidence(db);
  const opts={around:api.search('conclusion')[0],relation:'parents'};
  assert.deepEqual(api.messages(opts).messages.map(r=>r.text),['research','research conclusion']);
  assert.equal(api.messages({...opts,includeMeta:true}).messages.length,3);
  assert.equal(api.search('research').length,2);
});

test('project-scoped fallback and nearest context cannot cross a source/session boundary', t => {
  const root=mkdtempSync(join(tmpdir(),'scoped-fts-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const time=i=>new Date(Date.UTC(2026,10,15,0,0,i)).toISOString();
  const claude=['old','before','quartz report','after','distant'].map((text,i)=>({
    sessionId:'shared',cwd:'/one',uuid:String(i),type:'assistant',timestamp:time([0,7,10,12,40][i]),
    message:{role:'assistant',content:text},
  }));
  writeFileSync(join(root,'claude.jsonl'),claude.map(r=>JSON.stringify(r)+'\n').join(''));
  importDirectory(db,root,'claude');
  rmSync(join(root,'claude.jsonl'));
  const other=[{type:'session_meta',timestamp:time(0),payload:{id:'shared',cwd:'/two'}},
    {type:'event_msg',timestamp:time(10),payload:{type:'agent_message',message:'quartz mercury'}}];
  writeFileSync(join(root,'codex.jsonl'),other.map(r=>JSON.stringify(r)+'\n').join(''));
  importDirectory(db,root,'codex');
  const api=evidence(db);
  assert.deepEqual(api.search('quartz mercury',{projectPath:'/one'}),[]);
  const [hit]=api.search('quartz mercury',{projectPath:'/one',fallback:'or',contextLimit:2,snippetTokens:1});
  assert.equal(hit.source,'claude');
  assert.deepEqual(hit.context.map(x=>x.text),['before','after']);
  assert.equal(hit.textLength,'quartz report'.length);
  assert.equal(hit.isSnippet,true);
  assert.deepEqual(JSON.parse([...api.raw(api.message(hit))][0]),claude[2]);
  const exact=api.search('quartz mercury',{fallback:'or',contextLimit:0});
  assert.deepEqual(exact.map(x=>[x.source,x.context]),[['codex',[]]]);
  assert.deepEqual(api.search('quartz',{project:'-t%',contextLimit:0}).map(x=>x.source),['codex']);
  assert.deepEqual(api.search('quartz mercury',{projectPath:'/one',before:time(2),fallback:'or'}),[]);
});

test('character windows page through Unicode JSON while byte citations retain the original CRLF', t=>{
  const dir=mkdtempSync(join(tmpdir(),'raw-windows-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const content='决定🙂\n恢复日志'+'窗'.repeat(10020);
  const line=JSON.stringify({sessionId:'unicode',type:'assistant',message:{role:'assistant',content}});
  writeFileSync(join(dir,'unicode.jsonl'),line+'\r\n');
  importDirectory(db,dir,'claude');
  const api=evidence(db);
  const [hit]=api.messages({sessionId:'unicode',source:'claude'}).messages;
  const ref=api.message(hit);
  assert.equal(api.raw(ref,{}).text.length,10000);
  const split=line.indexOf('🙂')+1;
  const first=api.raw(ref,{limit:split});
  const rest=api.raw(ref,{offset:split,limit:line.length});
  assert.equal(first.hasMore,true);
  assert.equal(rest.hasMore,false);
  assert.equal(first.text+rest.text,line);
  assert.deepEqual(JSON.parse(first.text+rest.text).message.content,content);
  assert.equal(first.totalLength,line.length);
  assert.deepEqual([...api.raw(ref)],[Buffer.from(line+'\r\n')]);
  assert.equal(api.raw(ref,{offset:line.length+10}).text,'');
  assert.throws(()=>api.raw(ref,{offset:-1}),/nonnegative/);
  assert.equal(api.raw({...ref,end:ref.end+1},{}),null);
});
