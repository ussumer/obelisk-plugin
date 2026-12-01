import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDirectory } from '../src/trace.mjs';
import { evidence } from '../.test-build/test/support/previous-api/evidence.js';

test('tool evidence isolates block, source, session and file; orphan failures remain citable', t=>{
  const root=mkdtempSync(join(tmpdir(),'tool-facts-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const file='/project/a.txt';
  const header={type:'session_meta',payload:{session_id:'shared',workspace:'/project'}};
  const hg=(type,extra)=>({type:'model_msg',payload:{type,...extra}});
  const fixtures={
    penguin:[header,hg('tool_call',{tool_call_id:'b',name:'read',arguments:JSON.stringify({file_path:file})}),
      hg('tool_call_output',{tool_call_id:'b',output:'no data',status:'failed'}),
      hg('text',{text:'Keep the original store.'})],
    codex:[{type:'session_meta',payload:{id:'shared',cwd:'/two'}},
      {type:'response_item',payload:{type:'function_call_output',call_id:'b',output:'Exit code 7\nmissing'}},
      {type:'response_item',payload:{type:'function_call_output',call_id:'ok',output:'Exit code 0\nno error'}}],
    claude:['assistant','user','assistant'].map((type,i)=>({type,sessionId:'shared',cwd:'/three',message:{role:type,content:[
      [{type:'tool_use',id:'a',name:'Read',input:{file_path:file}},{type:'tool_use',id:'b',name:'Write',input:{file_path:file}}],
      [{type:'tool_result',tool_use_id:'a',content:'ok'},{type:'tool_result',tool_use_id:'b',is_error:true,content:'write failed'}],
      'Retry the write.',
    ][i]}})),
    dsh:[{type:'session',version:4,id:'shared',cwd:'/four'},
      {type:'tool/ptc-dispatch',data:{subCallId:'b',name:'read',arguments:{file_path:file},content:[{text:'missing'}],isError:true}},
      {type:'tool/result',data:{message:{role:'tool',toolCallId:'c',isError:true,content:[{text:'v4 failure'}]}}}],
  };
  for(const [source,rows] of Object.entries(fixtures)){
    const dir=join(root,source);
    mkdirSync(dir);
    const data=rows.map((r,i)=>JSON.stringify({...r,timestamp:new Date(1700000000000+1000*i).toISOString()})+'\n').join('');
    writeFileSync(join(dir,source==='dsh'?'session.v4.jsonl':'001.jsonl'),data);
    importDirectory(db,dir,source);
  }
  const api=evidence(db);
  assert.equal(api.failures('shared').length,5);
  const [failure]=api.failures({projectPath:'/three'});
  assert.equal(failure.toolCall.name,'Write');
  assert.equal(failure.result.content,'write failed');
  assert.equal(failure.nextMessages[0].text,'Retry the write.');
  assert.equal(JSON.parse([...api.raw(failure.result.citation)][0]).message.content.length,2);
  assert.equal(api.failures({source:'codex'})[0].toolCall,null);
  assert.equal(api.failures({source:'penguin'})[0].nextMessages[0].text,'Keep the original store.');
  assert.equal(api.failures({source:'dsh'}).find(h=>h.result.id==='b').toolCall.name,'read');
  assert.deepEqual(api.fileHistory(file,{source:'claude'}).map(h=>h.toolCall.name),['Read','Write']);
  assert.deepEqual(api.fileHistory('/project/a'),[]);
});
