import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { installPrefix } from '../skills/history-research/scripts/store/prefix.js';
import { historyPrefix } from '../skills/history-research/scripts/graph/binding.js';

test('legacy migration, append and rollback preserve exact indexed prefix boundaries', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE ingest_changes(seq INTEGER PRIMARY KEY,kind,stable_ref,source,session,project_path)',
    );
    const add = db.prepare("INSERT INTO ingest_changes VALUES(?,'record',?,'claude','s','/w')");
    for (let i = 1; i <= 400; i++) add.run(i, 'old-' + i);
    const legacy = historyPrefix(db, 200).digest;
    db.exec('BEGIN');
    installPrefix(db);
    db.exec('COMMIT');
    const a = historyPrefix(db, 200).digest;
    assert.equal(historyPrefix(db, 200, legacy).digest, legacy);
    assert.match(a, /^chain1:/);
    db.exec('BEGIN');
    add.run(401, 'branch-a');
    const divergent = historyPrefix(db, 401).digest;
    db.exec('ROLLBACK');
    add.run(401, 'branch-b');
    assert.notEqual(historyPrefix(db, 401).digest, divergent);
    assert.equal(historyPrefix(db, 200).digest, a);
    assert.match(
      db.prepare('EXPLAIN QUERY PLAN SELECT digest FROM ingest_prefix WHERE seq=?').get(200).detail,
      /INTEGER PRIMARY KEY/,
    );
    db.exec("update ingest_changes set stable_ref='fork' where seq=100");
    assert.throws(() => historyPrefix(db, 200), /prefix_mismatch/);
  } finally {
    db.close();
  }
});
