import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';

function history(t) {
  const root = mkdtempSync(join(tmpdir(), 'logical-schema-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  let tick = 0;
  function append(source, rows) {
    const dir = join(root, source);
    mkdirSync(dir, { recursive: true });
    const lines = rows.map(row => JSON.stringify({
      ...row, timestamp: new Date(1700000000000 + tick++ * 1000).toISOString(),
    }));
    appendFileSync(join(dir, 'shared.jsonl'), lines.join('\n') + '\n');
    importDirectory(db, dir, source);
  }
  const sql = (query, ...args) => db.prepare(query).all(...args).map(row => ({ ...row }));
  return { append, sql };
}

// Obelisk references/query-patterns.md. Include source in session joins because
// different harnesses can publish the same session ID.
test('Learned Faceted Detail Pass follows visible requests across late Codex mirrors', t => {
  const { append, sql } = history(t);
  append('claude', [
    { type: 'user', sessionId: 'shared', cwd: '/work', uuid: 'u', message: { content: 'Check storage' } },
    { type: 'assistant', sessionId: 'shared', uuid: 'a', parentUuid: 'u',
      message: { content: 'Done', model: 'test-model', usage: { input_tokens: 14, output_tokens: 3 } } },
    { type: 'custom-title', sessionId: 'shared', customTitle: 'Storage review' },
  ]);
  append('codex', [
    { type: 'session_meta', payload: { id: 'shared', cwd: '/work' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Check draft' }] } },
  ]);
  const facets = () => sql(`
    SELECT m.uuid, m.source, s.title AS session_title, s.message_count, substr(m.text,1,220) AS snippet
    FROM messages m JOIN sessions s ON s.id=m.session_id AND s.source=m.source
    WHERE m.session_id=? AND COALESCE(m.visibility,'visible')='visible' AND m.text LIKE ?
    ORDER BY m.timestamp LIMIT 3`, 'shared', 'Check%');
  const [claude, early] = facets();
  assert.deepEqual(sql('SELECT DISTINCT project FROM sessions'), [{ project: '-work' }]);
  assert.ok(claude.uuid && early.uuid);
  assert.deepEqual(sql(`
    SELECT parent_uuid, content_type, model, input_tokens, output_tokens, is_meta
    FROM messages WHERE role='assistant'`), [{
    parent_uuid: claude.uuid, content_type: 'text', model: 'test-model', input_tokens: 14, output_tokens: 3, is_meta: 0,
  }]);
  assert.equal(early.session_title, 'Check draft');
  append('codex', ['Check final', 'Check draft'].map(message => ({
    type: 'event_msg', payload: { type: 'user_message', message },
  })));
  const [mirror] = sql('SELECT visibility, stable_ref FROM all_messages WHERE uuid=?', early.uuid);
  assert.equal(mirror.visibility, 'duplicate');
  assert.ok(mirror.stable_ref);
  const rows = facets();
  assert.equal(rows[0].uuid, claude.uuid);
  assert.ok(rows.every(row => row.uuid && row.uuid !== early.uuid));
  assert.deepEqual(rows.map(row => [row.source, row.session_title, row.message_count, row.snippet]), [
    ['claude', 'Storage review', 2, 'Check storage'],
    ['codex', 'Check final', 2, 'Check final'],
    ['codex', 'Check final', 2, 'Check draft'],
  ]);
});

test('Failed Tool Counts and Summary Rows And Neighbors preserve evidence links', t => {
  const { append, sql } = history(t);
  append('penguin', [
    { type: 'session_meta', payload: { session_id: 'shared', workspace: '/work' } },
    { type: 'model_msg', payload: { type: 'tool_call', name: 'read', tool_call_id: 'c' } },
    { type: 'event_msg', payload: { type: 'approval_decision', tool_call_id: 'c', decision: 'allow' } },
    { type: 'model_msg', payload: { type: 'tool_call_output', tool_call_id: 'c', output: 'missing', status: 'failed' } },
  ]);
  append('codex', [
    { type: 'session_meta', payload: { id: 'shared', cwd: '/work' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Please summarize' } },
    { type: 'compacted', payload: { message: 'Kept SQLite.' } },
  ]);
  assert.deepEqual(sql(`
    SELECT tc.name AS tool_name, COUNT(*) AS failure_count, MAX(m.timestamp) AS last_failure_at
    FROM tool_results tr JOIN tool_calls tc ON tc.id=tr.tool_use_id
    JOIN messages m ON m.uuid=tr.message_uuid AND m.stable_ref=tr.stable_ref
    JOIN messages call ON call.uuid=tc.message_uuid AND call.stable_ref=tc.stable_ref
    JOIN sessions s ON s.id=tr.session_id AND s.source=tr.source
    WHERE tr.is_error=1 AND tr.tool_use_id=tr.tool_call_id
      AND COALESCE(m.visibility,'visible')='visible' AND s.project LIKE ?
    GROUP BY tc.name`, '%work%'), [
    { tool_name: 'read', failure_count: 1, last_failure_at: new Date(1700000003000).toISOString() },
  ]);
  assert.deepEqual(sql('SELECT message_uuid FROM tool_approvals'), [{ message_uuid: null }]);
  const summaries = sql('SELECT id,session_id,source,timestamp,content,visibility,stable_ref FROM summaries');
  assert.equal(summaries.length, 1);
  const [summary] = summaries;
  assert.ok(summary.id != null && summary.stable_ref);
  assert.deepEqual([summary.source, summary.content, summary.visibility], ['codex', 'Kept SQLite.', 'visible']);
  assert.deepEqual(sql(`
    SELECT role, substr(text,1,200) AS snippet FROM messages
    WHERE source=? AND session_id=? AND timestamp<? AND COALESCE(visibility,'visible')='visible'
    ORDER BY timestamp DESC LIMIT 3`, summary.source, summary.session_id, summary.timestamp),
    [{ role: 'user', snippet: 'Please summarize' }]);
});

test('split replies report each usage counter once and ambiguous native parents stay unresolved', t => {
  const { append, sql } = history(t);
  const part = (uuid, usage, isMeta = false) => ({
    type: 'assistant', sessionId: 'shared', uuid, isMeta, parentUuid: 'same',
    message: { id: 'partial', content: 'continued', model: 'model', usage },
  });
  const user = { type: 'user', sessionId: 'shared', uuid: 'same', message: { content: 'start' } };
  append('claude', [user, part('a', { input_tokens: 7, output_tokens: 1 })]);
  const first = sql('SELECT uuid FROM messages ORDER BY ingest_seq');
  append('claude', [part('b', { output_tokens: 5 }), part('invisible', { input_tokens: 77 }, true), user]);
  const messages = sql('SELECT uuid,parent_uuid FROM messages ORDER BY ingest_seq');
  assert.equal(messages.length, 4);
  assert.equal(new Set(messages.map(m => m.uuid)).size, 4);
  assert.equal(messages[1].uuid, first[1].uuid);
  assert.equal(messages[1].parent_uuid, null);
  assert.deepEqual(sql(`SELECT model,sum(input_tokens) AS i,sum(output_tokens) AS o
    FROM messages WHERE role='assistant' GROUP BY model`), [{ model: 'model', i: 7, o: 5 }]);
});

test('message UUIDs are reproducible across rowid changes and remain separate from evidence refs', t => {
  const row = { type: 'user', sessionId: 'shared', message: { content: 'same' } };
  const collect = (extra) => {
    const { append, sql } = history(t);
    if (extra) append('penguin', [{ type: 'session_meta', payload: { session_id: 'shared' } }]);
    append('claude', [row, row]);
    return sql('SELECT uuid,record_id,stable_ref FROM messages ORDER BY ingest_seq');
  };
  const a = collect(false);
  const b = collect(true);
  assert.notEqual(a[0].record_id, b[0].record_id);
  assert.notEqual(a[0].uuid, a[1].uuid);
  assert.notEqual(a[0].uuid, a[0].stable_ref);
  assert.deepEqual(a.map(m => m.uuid), b.map(m => m.uuid));
});
