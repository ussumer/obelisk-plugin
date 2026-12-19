// Optional differential test. Supply the reference executable or packages/cli/src/obelisk.ts;
// normal builds, tests and installed Penguin Skills need no Obelisk package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reference = realpathSync(process.argv[2]);
const cli = fileURLToPath(new URL('../trace.mjs',import.meta.url));
const work = mkdtempSync(join(tmpdir(),'penguin-parity-'));
const home = join(work,'home');
const workspace = join(work,'study');
const env = {PATH:process.env.PATH,HOME:home,USERPROFILE:home,OBELISK_HOME:join(work,'reference-index')};
const sid = '76193d44-6b1d-439a-93e7-d4d4dd72601f';
const csid = 'a074d69f-8d57-4f06-810d-99b771ece125';
const dshId = 'deepsession';
const runId = 'run-review';
const path = '/study/store.js';
const verdicts = ['Storageverdict: trial file storage.','Storageverdict: keep SQLite.','Storageverdict: retain the crash test.'];
const failureText = 'AssertionError: expected two durable rows, found one';
const stamp = (month,day) => new Date(Date.UTC(2026,month-1,day,12)).toISOString();
function write(file,text) { mkdirSync(dirname(file),{recursive:true});writeFileSync(file,text); }
function lines(rows) { return rows.map(row=>JSON.stringify(row)).join('\n')+'\n'; }
function run(executable,args) {
  return execFileSync(executable,args,{cwd:work,env,encoding:'utf8',timeout:90000,maxBuffer:8*1024*1024}).trim();
}
try {
  const official = (...args) => reference.endsWith('.ts') ? run(process.execPath,[reference,...args]) : run(reference,args);
  const version = official('--version');
  const codexRoot=join(home,'.codex','sessions');
  const codex=[{type:'session_meta',timestamp:stamp(10,1),payload:{id:csid,cwd:workspace,timestamp:stamp(10,1)}}];
  for(let day=1;day<=31;day++) {
    codex.push({type:'event_msg',timestamp:stamp(10,day),payload:{type:'agent_message',message:
      day===31 ? verdicts[0] : 'October daily durability observation '+day}});
  }
  write(join(codexRoot,'2026','10','01',`rollout-2026-10-01T12-00-00-${csid}.jsonl`),lines(codex));
  const claudeRoot=join(home,'.claude','projects');
  const project=join(claudeRoot,'-study');
  const claude=[];
  function addClaude(day,role,content) {
    const uuid='nov-'+claude.length;
    claude.push({type:role,cwd:workspace,sessionId:sid,uuid,parentUuid:claude.at(-1)?.uuid??null,
      timestamp:stamp(11,day),message:{role,content}});
  }
  for(let day=1;day<=30;day++) addClaude(day,'assistant','November daily observation '+day);
  addClaude(30,'assistant',[{type:'tool_use',id:'io',name:'Read',input:{file_path:path}}]);
  addClaude(30,'user',[{type:'tool_result',tool_use_id:'io',content:failureText,is_error:true}]);
  addClaude(30,'assistant',verdicts[1]);
  addClaude(30,'assistant',[{type:'tool_use',id:'wf',name:'Workflow',input:{}}]);
  addClaude(30,'user',[{type:'tool_result',tool_use_id:'wf',content:'Run ID: '+runId+'\nSummary: done'}]);
  write(join(project,sid+'.jsonl'),lines(claude));
  write(join(project,sid,'workflows',runId+'.json'),JSON.stringify({runId,workflowName:'Review',status:'complete',
    timestamp:stamp(11,30),workflowProgress:[{type:'workflow_agent',agentId:'17',label:'Reviewer'}]}));
  write(join(project,sid,'subagents','workflows',runId,'agent-17.jsonl'),lines([{
    type:'assistant',sessionId:sid,uuid:'reviewer-1',timestamp:stamp(11,30),message:{role:'assistant',content:'Read crash report.'}}]));
  const dshRoot=join(home,'.dsh','sessions');
  write(join(dshRoot,'--study--',dshId,'session.v4.jsonl'),lines([
    {type:'session',version:4,id:dshId,createdAt:Date.parse(stamp(12,1)),cwd:workspace},
    {type:'user/message',seq:0,time:Date.parse(stamp(12,1)),data:{id:'followup',role:'user',
      source:{kind:'user'},content:[{type:'text',text:verdicts[2]}]}},
  ]));
  const db=join(work,'history.sqlite');
  for(const [source,root] of [['codex',codexRoot],['claude',claudeRoot],['dsh',dshRoot]]) {
    run(process.execPath,[cli,'import',db,'--source',source,root]);
  }
  const refFile=join(work,'reference-query.js');
  write(refFile,`const hits=search('storageverdict',{projectPath:${JSON.stringify(workspace)},contextLimit:0});
    const {uuid}=hits.find(h=>h.message.source==='claude').message;
    const first=messages({sessionId:'${sid}',limit:2});
    return {
      session:sessions({sessionId:'${sid}',source:'claude'}).map(s=>s.id),
      page:messages({sessionId:'${sid}',limit:2,cursor:first.nextCursor}).messages.map(m=>m.text),
      context:context(uuid).message.text,
      // Verify the path by native identity. The plugin labels tool results as tool even in user envelopes.
      parents:messages({around:uuid,relation:'parents',beforeCount:2}).messages.map(m=>JSON.parse(raw(m.uuid).text).uuid),
      excerpt:raw(uuid,{offset:2,limit:30}).text,
      records:hits.map(h=>JSON.parse(raw(h.message.uuid).text)).sort((a,b)=>(a.timestamp??'').localeCompare(b.timestamp??'')),
      november:search('storageverdict',{projectPath:${JSON.stringify(workspace)},after:'2026-11-01T00:00:00Z',before:'2026-12-01T00:00:00Z',contextLimit:0}).length,
      failed:failures({source:'claude'}).map(h=>[h.toolCall.name,h.result.content]),
      files:fileHistory('${path}',{source:'claude'}).map(h=>h.toolCall.name),
      run:workflows({sessionId:'${sid}'}).map(r=>[r.run_id,r.status,workflowTree(r.run_id).agents.length])
    };`);
  const a=JSON.parse(official('--query',refFile));
  const b=JSON.parse(run(process.execPath,[cli,'--query',db,refFile]));
  assert.deepEqual(b,a);
  assert.deepEqual(a.session,[sid]);
  assert.equal(a.context,verdicts[1]);
  assert.equal(a.page.length,2);
  assert.deepEqual(a.parents,['nov-30','nov-31','nov-32']);
  assert.equal(a.november,1);
  assert.equal(a.records.length,3);
  assert.deepEqual(a.records.map(r=>r.payload?.message ?? r.message?.content ?? r.data?.content[0].text).sort(),verdicts.toSorted());
  assert.deepEqual(a.failed,[['Read',failureText]]);
  assert.deepEqual(a.files,['Read']);
  assert.deepEqual(a.run,[[runId,'complete',1]]);
  console.log('Matched official '+version+' on raw decision records, failed result, file call and workflow.');
} finally { rmSync(work,{recursive:true,force:true}); }
