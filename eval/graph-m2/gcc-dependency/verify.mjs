// Offline replay against the captured archive, prompt and unedited provider content.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { graphMain } from '../../../skills/history-research/scripts/graph/cli.js';
import { legacyPrompt as prompt, legacyRecipe as recipe } from '../../../skills/history-research/scripts/graph/extractor.js';

const read = name => readFileSync(new URL(name, import.meta.url));
const reg = JSON.parse(read('registration.json')), result = JSON.parse(read('result.json'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const history = gunzipSync(read('history.sqlite.gz'));
assert.equal(sha(history), result.history_sha256);
assert.equal(sha(prompt), result.prompt_sha256);
const temp = mkdtempSync(join(tmpdir(),'gcc-dependency-'));
try {
  const db = join(temp,'history.sqlite'), graph = join(temp,'graph.sqlite');
  writeFileSync(db,history);
  const files = ['--history',db,'--graph',graph];
  await graphMain('build', files);
  let replays=0;
  await graphMain('extract',[...files,'--max-calls','1'],{recipe,async run(packet){
    assert.deepEqual(JSON.parse(JSON.stringify(packet)),result.packet);replays++;
    return {model:result.response.model,raw:result.response.content,usage:result.response.usage,
      finish:result.response.finish_reason};
  }});
  assert.equal(replays,1);
  const raw=execFileSync(process.execPath,[fileURLToPath(new URL('../../../trace.mjs',import.meta.url)),'resolve',db,result.source_record.ref]);
  assert.equal(sha(raw),result.source_record.sha256);
  const field=JSON.parse(raw).payload.text, text=Buffer.from(field);
  assert.equal(field,reg.source.text);assert.equal(sha(text),reg.source.selected_sha256);
  assert.equal(text.length,reg.source.selected_range[1]-reg.source.selected_range[0]);
  for(const u of result.packet.evidence){
    assert.equal(u.ref,result.source_record.ref);
    assert.deepEqual(u.path,['payload','text']);
    assert.equal(field.slice(u.start,u.start+u.text.length),u.text);
  }
  const draft=JSON.parse(result.response.content);
  assert.deepEqual(draft.dependencies,[]);
  assert.equal(draft.relations.length,2);
  for(const [i,hop] of reg.scorer_only.hops.entries()){
    const score=result.scoring.hops[i];
    const edge=draft.relations.find(e=>e.e===score.witness);
    const u=result.packet.evidence.find(e=>e.e===edge.e);
    const name=id=>draft.entities.find(n=>n.id===id && n.e===edge.e).name;
    assert.deepEqual([name(edge.from),edge.type,name(edge.to)],[hop.literal??hop.from,'depends_on',hop.to]);
    assert.equal(edge.quote,u.text);
    const start=reg.source.selected_range[0]+Buffer.byteLength(field.slice(0,u.start));
    assert.ok(start>=hop.message_bytes[0] && start+Buffer.byteLength(edge.quote)<=hop.message_bytes[1]);
  }
  assert.notEqual(draft.relations.find(e=>e.e==='e5').to,draft.relations.find(e=>e.e==='e2').from);
  const g=new DatabaseSync(graph,{readOnly:true});
  try {
    for(const [table,n] of [['claim_version',5],['mention',9],['graph_relation',0],['memory_link',0]])
      assert.equal(g.prepare('SELECT count(*) AS n FROM '+table).get().n,n);
  } finally {g.close();}
  assert.equal(sha(readFileSync(db)),result.history_sha256);
  console.log('Verified two literal entity directions, zero claim dependencies and zero published edges.');
} finally {rmSync(temp,{recursive:true,force:true});}
