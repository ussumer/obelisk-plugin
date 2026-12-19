import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));
const line = row => JSON.stringify(row) + '\r\n';
const response = text => ({type:'response_item',payload:{type:'message',role:'user',content:[{text}]}});
const event = text => ({type:'event_msg',payload:{type:'user_message',message:text}});

// Executed by the real Skill worker. Extraction and drill-down only use the public primitives.
function inspect({sql, fts, sessionWindow, resolve}) {
  const raw = sql('SELECT source,segment,stable_ref FROM records ORDER BY source,segment,start');
  const refs = rows => rows.map(row => row.stable_ref);
  const cases = [{}, {includeHidden:true}, {includeMeta:true}, {includeHidden:true,includeMeta:true}];
  const firstDecision = fts('decisionword')[0].stable_ref;
  const options = cases.map(flags => ({
    timeline:refs(sessionWindow(firstDecision, 20, 20, flags)),
    hits: ['decisionword','ctxword','metaword','copiedword','nativeword','oldword'].map(q=>refs(fts(q,flags))),
    anchors: raw.map(row => refs(sessionWindow(row.stable_ref,0,0,flags))),
  }));
  const graph = fts('"decisionword" OR nativeword').map(hit => ({
    ref: hit.stable_ref,
    bytes: resolve(hit.stable_ref).toString('hex'),
    neighbors: sessionWindow(hit.stable_ref,1,1).filter(row=>row.stable_ref!==hit.stable_ref).map(row => ({
      ref:row.stable_ref, bytes:resolve(row.stable_ref).toString('hex'),
    })),
  }));
  const [native] = fts('nativeword'), [call] = fts('approvaltool');
  let unknown;
  try { sessionWindow('obelisk://record/missing'); } catch (err) { unknown=err.message; }
  const denied = ['CREATE TEMP TABLE forbidden(x)', "ATTACH DATABASE ':memory:' AS forbidden"].map(s=>{
    try { sql(s); return false; } catch { return true; }
  });
  return {raw, options, graph, unknown, denied, limited:refs(fts('decisionword',{limit:1})),
    wrongProject:refs(fts('decisionword',{projectPath:'/unrelated'})),
    nativeWindow:refs(sessionWindow(native.stable_ref,20,20,cases[3])),
    callWindow:refs(sessionWindow(call.stable_ref,0,2)),
    rawBytes:raw.map(row=>resolve(row.stable_ref).toString('hex')),
    watermark:sql('SELECT max(seq) AS n FROM ingest_changes')[0].n};
}

test('default Skill extraction, windows and read-only legacy archives share logical visibility', t => {
  const home=mkdtempSync(join(tmpdir(),'logical-primitives-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const work=join(home,'work'), env={...process.env, OBELISK_DATA_HOME:join(home,'data')};
  mkdirSync(work);
  for (const source of ['CODEX','CLAUDE','DSH','PENGUIN']) {
    env['OBELISK_'+source+'_ROOT']=join(home,source);
    mkdirSync(env['OBELISK_'+source+'_ROOT']);
  }
  const script=join(work,'review.mjs');
  const query=(...args)=>JSON.parse(execFileSync(process.execPath,[runner,...args,script],{cwd:work,env}));
  const codex=join(env.OBELISK_CODEX_ROOT,'c.jsonl');
  const decision=event('decisionword');
  const codexRows=[{type:'session_meta',payload:{id:'shared',cwd:work}},response('decisionword'),
    response('<environment_context>ctxword</environment_context>'),event('<system-reminder>metaword</system-reminder>'),
    decision,decision,{type:'response_item',payload:{type:'message',role:'developer',content:[]}}];
  writeFileSync(codex,codexRows.slice(0,2).map(line).join(''));
  writeFileSync(script,"export default ({fts})=>fts('decisionword').map(h=>h.stable_ref)");
  const [early] = query();
  assert.ok(early);
  appendFileSync(codex,codexRows.slice(2).map(line).join(''));

  const child=join(env.OBELISK_DSH_ROOT,'child');
  mkdirSync(child);
  const message=(seq,text)=>({seq,type:'user/message',data:{content:[{type:'text',text}]}});
  const old=[{type:'session',version:2,id:'shared',cwd:work},message(0,'oldword')];
  const active=[{type:'session',version:3,id:'shared',cwd:work,parentSession:'parent',isSeeded:true},
    message(0,'copiedword'),{type:'session/end-seed',seq:1,data:{inherited:true}},message(2,'nativeword')];
  writeFileSync(join(child,'session.v2.jsonl'),old.map(line).join(''));
  writeFileSync(join(child,'session.v3.jsonl'),active.map(line).join(''));
  const penguin=[{type:'session_meta',payload:{session_id:'shared',workspace:work}},
    {type:'model_msg',payload:{type:'tool_call',name:'approvaltool',tool_call_id:'call_1'}},
    {type:'event_msg',payload:{type:'approval_decision',tool_call_id:'call_1',decision:'allow'}},
    {type:'model_msg',payload:{type:'tool_call_output',tool_call_id:'call_1',output:'done'}}];
  writeFileSync(join(env.OBELISK_PENGUIN_ROOT,'p.jsonl'),penguin.map(line).join(''));
  writeFileSync(script,'export default '+inspect.toString());
  const actual=query();
  const refs = segment => actual.raw.filter(r=>r.segment===segment).map(r=>r.stable_ref);
  const c=refs('c.jsonl'), d=refs('child/session.v3.jsonl'), p=refs('p.jsonl');
  assert.equal(c[1],early);
  assert.notEqual(c[4],c[5]);
  const physical=[...codexRows,...old,...active,...penguin].map(row=>Buffer.from(line(row)).toString('hex'));
  assert.deepEqual(actual.rawBytes,physical);
  for (const [i,state] of actual.options.entries()) {
    const hidden=i===1 || i===3, meta=i>=2;
    assert.deepEqual(state.hits,[hidden?[c[1],c[4],c[5]]:[c[4],c[5]],hidden&&meta?[c[2]]:[],meta?[c[3]]:[],[],[d[3]],[]]);
    const allowed=new Set([c[0],c[4],c[5],d[0],d[2],d[3],...p]);
    if (hidden) allowed.add(c[1]);
    if (meta) allowed.add(c[3]);
    if (hidden && meta) { allowed.add(c[2]); allowed.add(c[6]); }
    assert.deepEqual(state.timeline,c.filter(ref=>allowed.has(ref)));
    assert.deepEqual(state.anchors,actual.raw.map(row=>allowed.has(row.stable_ref)?[row.stable_ref]:[]));
  }
  assert.deepEqual(actual.limited,[c[4]]);
  assert.deepEqual(actual.wrongProject,[]);
  assert.match(actual.unknown,/Unknown evidence reference/);
  assert.deepEqual(actual.denied,[true,true]);
  assert.deepEqual(actual.nativeWindow,[d[0],d[2],d[3]]);
  assert.deepEqual(actual.callWindow,p.slice(1)); // Includes approval without an FTS row.
  assert.deepEqual(actual.graph.map(n=>n.ref).sort(),[c[4],c[5],d[3]].sort());
  const neighbors=new Map([[c[4],[c[0],c[5]]],[c[5],[c[4]]],[d[3],[d[2]]]]);
  const bytes=new Map(actual.raw.map((r,i)=>[r.stable_ref,physical[i]]));
  for (const node of actual.graph) {
    assert.equal(node.bytes,bytes.get(node.ref));
    assert.deepEqual(node.neighbors,neighbors.get(node.ref).map(ref=>({ref,bytes:bytes.get(ref)})));
  }
  assert.deepEqual(query(),actual);
  writeFileSync(script, `export default ({sql}) => ({
    visible: sql("SELECT stable_ref FROM messages WHERE role='user' ORDER BY ingest_seq").map(r=>r.stable_ref),
    all: sql("SELECT stable_ref FROM all_messages WHERE native_role='user' ORDER BY ingest_seq").map(r=>r.stable_ref),
  })`);
  assert.deepEqual(query(), { visible: [c[4],c[5],d[3]], all: [c[1],c[2],c[3],c[4],c[5],d[3]] });
  writeFileSync(script,'export default '+inspect.toString());

  const projects=join(env.OBELISK_DATA_HOME,'projects');
  const live = join(projects, readdirSync(projects)[0], 'history.sqlite');
  for (const missingTable of [false, true]) {
    const dir = join(home, 'legacy-' + missingTable), file = join(dir, 'frozen.sqlite');
    mkdirSync(dir);
    // Recreate the pre-split layout. Copying the modern file and dropping
    // views would leave record_meta and messages_fts available to the reader.
    {
      using old = new DatabaseSync(file);
      old.prepare('ATTACH DATABASE ? AS live').run(live);
      old.exec(`
        CREATE TABLE records AS SELECT r.id,r.source,r.session,r.segment,r.start,r.end,r.sha256,
          m.timestamp,m.envelope,m.kind,
          (SELECT call_id FROM live.tool_events WHERE record_id=r.id ORDER BY ordinal LIMIT 1) AS call_id,
          r.raw,r.stable_ref,m.ingest_seq,m.native_role AS role,m.role AS speaker,m.project_path
          FROM live.raw_records r JOIN live.record_meta m ON m.record_id=r.id;
        CREATE VIRTUAL TABLE messages USING fts5(body);
        INSERT INTO messages(rowid,body) SELECT rowid,body FROM live.messages_fts;
        CREATE TABLE sessions AS SELECT * FROM live.sessions;
        CREATE TABLE ingest_changes AS SELECT * FROM live.ingest_changes;
        CREATE TABLE record_calls AS SELECT * FROM live.record_calls;
        CREATE TABLE dsh_current AS SELECT * FROM live.dsh_current;
        CREATE VIEW visible_records AS SELECT r.* FROM records r
          WHERE source!='dsh' OR EXISTS (SELECT 1 FROM dsh_current d
            WHERE d.session=r.session AND d.segment=r.segment);
      `);
      if (!missingTable) old.exec(`
        CREATE TABLE message_semantics AS
          SELECT m.record_id,r.source,r.session,m.native_role AS role,coalesce(c.form,'record') AS form,
            c.text_key,c.prompt_key,t.hidden,t.meta
          FROM live.record_meta m JOIN records r ON r.id=m.record_id
          JOIN live.transcript_messages t USING(record_id)
          LEFT JOIN live.codex_mirrors c USING(record_id)
          JOIN messages f ON f.rowid=m.record_id;
      `);
    }
    chmodSync(file,0o444); chmodSync(dir,0o555);
    try {
      const original=readFileSync(file);
      assert.deepEqual(query(file),actual);
      assert.deepEqual(readFileSync(file),original);
      assert.deepEqual(readdirSync(dir),['frozen.sqlite']);
    } finally { chmodSync(dir,0o755); chmodSync(file,0o600); }
  }
});
