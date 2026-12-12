// Operate on a private copy only. The extractor accepts exact cache hits, never
// substitutes a reply for a changed packet and cannot send an external request.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [runner, directory] = process.argv.slice(2);
const { graphMain } = await import(pathToFileURL(join(dirname(runner), 'graph/cli.js')));
const graph = join(directory, 'graph.sqlite'),
  history = join(directory, 'history.sqlite');
const previous = new DatabaseSync(graph, { readOnly: true });
const { recipe } = previous.prepare('SELECT recipe FROM extraction_state').get();
previous.close();

const adapter = {
  recipe,
  run: () => {
    throw Error('Network disabled for replay');
  },
};
const args = ['--history', history, '--max-calls', '0'];
const print = console.log;
let result;
console.log = (json) => {
  result = JSON.parse(json);
};
try {
  await graphMain('update', args, adapter);
} catch (error) {
  if (!error.message.startsWith('Extraction call budget exhausted before packet ')) throw error;
  print(JSON.stringify({ published: false, reason: 'changed_packet', provider_calls: 0 }));
  process.exit(0);
}
const first = result;
await graphMain('update', args, adapter);
assert.equal(first.calls, 0);
assert.equal(result.calls, 0);
assert.equal(result.unchanged, true);
const g = new DatabaseSync(graph, { readOnly: true });
const h = new DatabaseSync(history, { readOnly: true });
const { resolveRef } = await import(pathToFileURL(join(dirname(runner), 'archive.js')));
let verified = 0;
for (const row of g
  .prepare(
    `SELECT stable_ref,path,start,excerpt FROM support
  UNION ALL SELECT stable_ref,path,start,literal FROM mention`,
  )
  .iterate()) {
  const doc = JSON.parse(resolveRef(h, row.stable_ref).toString('utf8'));
  const field = JSON.parse(row.path).reduce((v, k) => v[k], doc);
  assert.equal(field.slice(row.start, row.start + row.excerpt.length), row.excerpt);
  verified++;
}
const { validator, H } = g.prepare('SELECT validator,H FROM extraction_state').get();
const crystals = g.prepare('SELECT count(*) AS n FROM crystal_version').get().n;
print(
  JSON.stringify({
    published: true,
    validator,
    H,
    packets: first.packets,
    cache_hits: first.cache_hits,
    claims: first.claims,
    edges: first.edges,
    gaps: first.gaps?.length,
    verified,
    crystals,
    provider_calls: 0,
    repeat_calls: result.calls,
  }),
);
h.close();
g.close();
