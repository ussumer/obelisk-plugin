import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { validate } from '../skills/history-research/scripts/graph/validate.js';
const run = JSON.parse(readFileSync(new URL('../eval/graph-rewrite/dsflash.json', import.meta.url)));

test('replay each completed dsflash response and recover every published claim excerpt', () => {
  for (const [i, a] of run.attempts.slice(1).entries()) {
    const packet = JSON.parse(a.input),
      part = validate(a.raw_output, packet);
    assert.equal(part.claims.length, run.runs[i].claims);
    assert.equal(part.edges.length, run.runs[i].edges);
    for (const c of part.claims) {
      const unit = packet.evidence.find((u) => u.ref === c.unit.ref && u.e === c.unit.e);
      const offset = c.unit.start - unit.start;
      assert.equal(unit.text.slice(offset, offset + c.unit.text.length), c.unit.text);
    }
  }
  assert.match(run.attempts[0].error, /length/);
});
