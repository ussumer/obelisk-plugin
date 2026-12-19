import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

process.env.OBELISK_EXTRACT_BASE_URL = 'https://fixture.invalid';
process.env.OBELISK_EXTRACT_KEY = 'fixture';
process.env.OBELISK_EXTRACT_MODEL = 'fixture';
delete process.env.OBELISK_EXTRACT_KEY_FILE;
const { withdrawEvidence } = await import('../skills/history-research/scripts/graph/extraction.js');
const { reconcileCrystals, synthesizeCrystals } = await import('../skills/history-research/scripts/graph/crystals.js');

test('withdrawal invalidates aggregate gaps even for a ref with only rejected proposals', (t) => {
  for (const refs of [undefined, ['gone']]) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE extraction_state(gaps);
      INSERT INTO extraction_state VALUES('["packet: error"]');
      CREATE TABLE support(stable_ref);
      CREATE TABLE mention(stable_ref);
      CREATE TABLE evidence(stable_ref);
      INSERT INTO evidence VALUES('kept');
      CREATE TABLE extraction_gap(stable_ref);
      INSERT INTO extraction_gap VALUES('gone'),('kept')`);
    withdrawEvidence(db, ['unrelated']);
    assert.ok(db.prepare('SELECT * FROM extraction_state').get());
    withdrawEvidence(db, refs);
    assert.equal(db.prepare('SELECT * FROM extraction_state').get(), undefined);
    assert.deepEqual(db.prepare('SELECT * FROM extraction_gap').all().map((r) => r.stable_ref), ['kept']);
  }
});

test('malformed synthesis abstentions remain retryable, including prior cached successes', async (t) => {
  const db = new DatabaseSync(':memory:');
  const history = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    history.close();
  });
  history.exec('CREATE TABLE records(source,session,segment,start,raw)');
  db.exec(`CREATE TABLE graph_state(workspace,archive_generation);
    INSERT INTO graph_state VALUES('work','generation');
    CREATE TABLE extraction_state(H,prefix,recipe,validator);
    INSERT INTO extraction_state VALUES(1,'prefix','recipe',12);
    CREATE TABLE evidence(stable_ref,event_time,source,session,segment,speaker,ref_type);
    CREATE TABLE support(owner,stable_ref,path,start);
    CREATE TABLE claim_version(id,event_time);
    CREATE TABLE graph_relation(id,type);
    BEGIN`);
  const members = ['a', 'b', 'c'].map((id) => ({ id, citations: [] }));
  let content = '{"conclusion":null}';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ model: 'fixture', choices: [{ finish_reason: 'stop', message: { content } }] }),
  );
  const run = () => {
    reconcileCrystals(history, db, 1);
    db.prepare("INSERT OR REPLACE INTO crystal_basis VALUES('key','topic','subject','fingerprint',NULL,?)")
      .run(JSON.stringify({ groups: 3, members }));
    return synthesizeCrystals(history, db, 1, 1, () => {});
  };
  await assert.rejects(run(), /Invalid synthesis members/);
  assert.match(db.prepare('SELECT error FROM synthesis_attempt').get().error, /Invalid synthesis members/);
  db.exec('UPDATE synthesis_attempt SET error=NULL; BEGIN');
  content = '{"conclusion":null,"members":[]}';
  assert.equal((await run()).calls, 1);
  assert.equal((await run()).calls, 0);
});
