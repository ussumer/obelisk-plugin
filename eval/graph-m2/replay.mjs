// Rebuild the recorded evidence and revalidate the unedited provider content offline.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { graphMain } from '../../skills/history-research/scripts/graph/cli.js';
import { legacyRecipe as recipe } from '../../skills/history-research/scripts/graph/extractor.js';

const [directory] = process.argv.slice(2);
const audit = JSON.parse(readFileSync(new URL('./development-results.json', import.meta.url)));
const history = join(directory, 'obelisk', 'history.sqlite'),
  graph = join(directory, 'replay.sqlite');
assert.equal(createHash('sha256').update(readFileSync(history)).digest('hex'), audit.obelisk.history_sha256);
const attempt = audit.obelisk.attempts.find((r) => r.execution === 'provider request' && r.raw_output);
const files = ['--history', history, '--graph', graph];
await graphMain('build', files);
await graphMain('extract', [...files, '--max-calls', '1'], {
  recipe,
  async run(packet) {
    assert.deepEqual(JSON.parse(JSON.stringify(packet)), attempt.input);
    return { model: attempt.model, raw: attempt.raw_output, usage: attempt.usage };
  },
});
const db = new DatabaseSync(graph, { readOnly: true });
try {
  for (const [key,table] of Object.entries({claims:'claim_version', entities:'entity', mentions:'mention',edges:'graph_relation',support:'support'})) {
    const actual=db.prepare('SELECT * FROM '+table+' ORDER BY 1,2').all();
    assert.deepEqual(JSON.parse(JSON.stringify(actual)),audit.obelisk[key]);
  }
} finally {
  db.close();
}
