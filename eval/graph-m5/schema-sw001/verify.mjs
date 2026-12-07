// Offline verification of a fresh, complete MEME build from the installed package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const [runner, directory] = process.argv.slice(2);
const history = join(directory, 'history.sqlite');
const db = new DatabaseSync(history, { readOnly: true });
const graph = new DatabaseSync(join(directory, 'graph.sqlite'), { readOnly: true });
const { evidenceUnits } = await import(pathToFileURL(join(dirname(runner), 'graph/packet.js')));
const expected = [...evidenceUnits(db, graph, true)];
const accepted = graph.prepare('SELECT input FROM extraction_attempt WHERE error IS NULL ORDER BY id').all();
const actual = accepted.flatMap((row) => JSON.parse(row.input).evidence);
let index = 0;
for (const u of expected) {
  let offset = 0;
  while (offset < u.text.length) {
    const f = actual[index++];
    assert(f && f.text.length > 0);
    assert.equal(f.ref, u.ref);
    assert.deepEqual(f.path, u.path);
    assert.equal(f.start, u.start + offset);
    assert.equal(f.text, u.text.slice(offset, offset + f.text.length));
    offset += f.text.length;
  }
}
assert.equal(index, actual.length);
const messages = db.prepare("SELECT stable_ref FROM records WHERE kind='message'").all();
assert.deepEqual(new Set(actual.map((u) => u.ref)), new Set(messages.map((r) => r.stable_ref)));
const source = db.prepare('SELECT raw FROM records WHERE stable_ref=?');
const citations = graph.prepare(`
  SELECT stable_ref,path,start,excerpt FROM support
  UNION ALL SELECT stable_ref,path,start,literal FROM mention`).iterate();
let verifiedCitations = 0;
for (const row of citations) {
  const record = JSON.parse(Buffer.from(source.get(row.stable_ref).raw).toString('utf8'));
  const field = JSON.parse(row.path).reduce((v, key) => v[key], record);
  assert.equal(field.slice(row.start, row.start + row.excerpt.length), row.excerpt);
  verifiedCitations++;
}
const repeat = JSON.parse(readFileSync(join(directory, 'repeat.json')));
assert.equal(repeat.calls, 0);
assert.equal(repeat.unchanged, true);
const q = join(mkdtempSync(join(tmpdir(), 'obelisk-ready-')), 'query.mjs');
writeFileSync(
  q,
  `export default ({graph,graphStatus,resolve})=>{
  const edge=graph.graphSql("select id from graph_relation order by id limit 1")[0];
  const item=graph.drillDown(edge.id).evidence.items.find(x=>x.role==='support');
  const raw=JSON.parse(resolve(item.stable_ref));
  const field=item.path.reduce((x,k)=>x[k],raw);
  return {status:graphStatus.status,head:graphStatus.head,extracted:graphStatus.extracted,
    grounded:field.slice(item.start,item.end)===item.excerpt};}`,
);
const query = JSON.parse(
  execFileSync(process.execPath, [runner, '--graph', history, q], { encoding: 'utf8' }),
);
assert.equal(query.status, 'ready');
assert.equal(query.head, query.extracted);
assert(query.grounded);
const result = JSON.parse(readFileSync(join(directory, 'result.json')));
console.log(
  JSON.stringify({
    messages: messages.length,
    units: expected.length,
    packets: accepted.length,
    attempts: graph.prepare("SELECT count(*) AS n FROM extraction_attempt").get().n,
    claims: result.claims,
    edges: result.edges,
    proposalGaps: result.gaps.length,
    verifiedCitations,
    finalRef: actual.at(-1).ref,
    repeatCalls: repeat.calls,
    query,
  }),
);
db.close();
graph.close();
