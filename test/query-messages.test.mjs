import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';
import { resolveRef } from '../skills/history-research/scripts/archive.js';
import { messageQueries } from '../skills/history-research/scripts/query-messages.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'query-messages-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  function load(source, rows) {
    const dir = join(root, source);
    mkdirSync(dir);
    writeFileSync(join(dir, 'shared.jsonl'), rows.map(row => JSON.stringify(row) + '\r\n').join(''));
    importDirectory(db, dir, source);
  }
  return { db, load, ...messageQueries(db, ref => resolveRef(db, ref)) };
}

const claude = (uuid, parentUuid, timestamp, isMeta = false) => ({
  uuid, parentUuid, timestamp, isMeta, sessionId: 'shared', cwd: '/work', type: 'user', message: { content: uuid },
});
const ids = rows => rows.map(row => row.native_id);

test('a timeline never crosses the anchor project in a multi-project archive', t => {
  const { load, messages, db } = fixture(t);
  load('claude', [claude('home'), { ...claude('other'), cwd: '/elsewhere' }]);
  const ref = db.prepare("SELECT uuid FROM messages WHERE native_id='other'").get().uuid;
  const result = messages({ around: ref, includeSession: true });
  assert.deepEqual(ids(result.messages), ['other']);
  assert.equal(result.session, null);
  assert.throws(() => messages({ sessionId: 'shared', source: 'claude' }), /projectPath/);
  assert.deepEqual(ids(messages({ sessionId: 'shared', projectPath: '/work' }).messages), ['home']);
});

test('messages pages use null-safe time and UUID ties, with exclusive bounds and finite windows', t => {
  const { load, messages, thread, raw, db } = fixture(t);
  const at = '2026-12-01T00:00:00Z', end = '2026-12-02T00:00:00.000Z';
  const input = [claude('first'), claude('second'), claude('a', null, at), claude('b', null, at), claude('末尾', null, end)];
  load('claude', input);
  const page = { sessionId: 'shared', limit: 1, agentId: null, includeSession: true };
  const expected = db.prepare("SELECT uuid FROM messages ORDER BY coalesce(timestamp,''),uuid").all().map(r => r.uuid);
  const all = thread('shared', { limit: 1, before: at });
  assert.deepEqual(all.map(row => row.uuid), expected);
  let cursor;
  for (const uuid of expected) {
    const result = messages({ ...page, cursor });
    assert.equal(result.session.source, 'claude');
    assert.equal(result.anchor, null);
    assert.deepEqual(result.messages.map(row => row.uuid), [uuid]);
    assert.equal(result.hasMore, uuid !== expected.at(-1));
    cursor = result.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(messages({ sessionId: 'absent' }).messages, []);
  const zero = messages({ ...page, limit: 0 });
  assert.ok(zero.hasMore && !zero.nextCursor && !zero.messages.length);
  assert.deepEqual(ids(messages({ ...page, after: at }).messages), ['末尾']);
  assert.deepEqual(messages({ ...page, before: at }).messages, []);
  const around = messages({ around: all[2].stable_ref, beforeCount: 1, afterCount: 1 });
  assert.deepEqual(around.messages, all.slice(1, 4));
  assert.ok(around.hasMore);
  assert.deepEqual(messages(around.anchor.uuid).messages, [around.anchor]);
  const line = JSON.stringify(input.at(-1));
  assert.deepEqual(raw(all.at(-1).stable_ref, { offset: 3, limit: 9 }), {
    text: line.slice(3, 12), totalLength: line.length, offset: 3, limit: 9, hasMore: true, visibility: 'visible',
  });
  db.exec("DELETE FROM session_index WHERE id='shared'");
  const orphan = messages(page);
  assert.equal(orphan.session, null);
  assert.equal(orphan.messages[0].uuid, expected[0]);
});

test('ancestor windows count eligible parents, compatibility walks tolerate cycles', t => {
  const { load, messages, thread, trace, context, db } = fixture(t);
  load('claude', [claude('root'), claude('one', 'root'), claude('meta', 'one', undefined, true),
    claude('bridge', 'meta'), claude('last', 'bridge'), claude('other', 'absent')]);
  db.exec("UPDATE transcript_messages SET hidden=1 WHERE native_id='bridge'");
  const rows = thread('shared', { includeMeta: true });
  const ref = id => rows.find(row => row.native_id === id).uuid;
  const opts = { around: ref('last'), relation: 'parents', beforeCount: 1 };
  const window = messages(opts);
  assert.deepEqual(ids(window.messages), ['one', 'last']);
  assert.ok(window.hasMore);
  assert.deepEqual(ids(messages({ ...opts, includeMeta: true }).messages), ['meta', 'last']);
  assert.deepEqual(ids(messages({ ...opts, beforeCount: 0 }).messages), ['last']);
  assert.deepEqual(ids(messages({ around: ref('meta'), contentTypes: ['tool_use'] }).messages), ['meta']);
  assert.deepEqual(ids(context(ref('last')).parentChain), ['root', 'one', 'meta']);
  assert.deepEqual(ids(trace(ref('other'))), ['other']);
  db.exec("UPDATE transcript_messages SET parent_id='last' WHERE native_id='root'");
  assert.throws(() => messages({ ...opts, beforeCount: 4 }), /cyclic/i);
  assert.deepEqual(ids(trace(ref('last'))), ['root', 'one', 'meta', 'last']);
  for (const invalid of [{}, { ...opts, afterCount: 1 }, { ...opts, beforeCount: 500 }, { uuid: 'u', limit: 1 },
    { ...opts, unknown: 1 }, { ...opts, uuid: 'u' }, { ...opts, contentTypes: [] }, { sessionId: 'x', cursor: {} },
    { sessionId: 'x', limit: -1 }, { sessionId: 'x', limit: 0.5 }, { ...opts, includeInactive: 1 }])
    assert.throws(() => messages(invalid));
});

test('source scope isolates colliding sessions and hidden or mirrored Codex records never surface', t => {
  const { load, db, thread, messages, trace, context, raw } = fixture(t);
  load('claude', [claude('start')]);
  load('codex', [
    { type: 'session_meta', payload: { id: 'shared', cwd: '/work' } },
    ...['developer', 'user'].map(role => ({
      type: 'response_item', payload: { type: 'message', role, content: [{ text: 'draft' }] },
    })),
    { type: 'event_msg', payload: { type: 'user_message', message: 'draft' } },
  ]);
  const flags = { includeMeta: true, includeInactive: true };
  assert.throws(() => messages({ sessionId: 'shared' }), /source/);
  assert.throws(() => thread('shared'), /source/);
  const page = messages({ sessionId: 'shared', source: 'codex', ...flags });
  assert.equal(page.messages.length, 1);
  assert.deepEqual(messages({ around: page.messages[0].uuid, ...flags }).messages, page.messages);
  const suppressed = db.prepare("SELECT * FROM all_messages WHERE visibility!='visible' ORDER BY visibility").all();
  assert.deepEqual(suppressed.map(r => r.visibility), ['duplicate', 'hidden']);
  for (const row of suppressed) {
    assert.equal(messages({ uuid: row.uuid, ...flags }), null);
    assert.equal(context(row.stable_ref, flags), null);
    assert.equal(raw(row.uuid, flags), null);
    assert.deepEqual(trace(row.uuid, flags), []);
  }
});
