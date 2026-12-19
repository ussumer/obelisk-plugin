import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';
import { sessionQueries } from '../skills/history-research/scripts/query-sessions.js';

function archive(t) {
  const root = mkdtempSync(join(tmpdir(), 'query-sessions-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  function add(source, name, i, rows) {
    const dir = join(root, source);
    mkdirSync(dir, { recursive: true });
    const timestamp = new Date(Date.UTC(2026, 0, 1, i)).toISOString();
    writeFileSync(join(dir, name + '.jsonl'), rows.map(row => JSON.stringify({ timestamp, ...row }) + '\n').join(''));
  }
  for (let i = 0; i < 13; i++) {
    const session_id = i ? 'one_%' + i : 'one';
    add('penguin', String(i), i, [
      { type: 'session_meta', payload: { session_id, workspace: process.cwd(), title: 'Local' } },
      { type: 'model_msg', payload: { type: 'text', role: 'user', text: '[context_summary]\n' + i } },
    ]);
  }
  add('codex', 'other', 14, [
    { type: 'session_meta', payload: { id: 'one', cwd: '/other', title: 'Other' } },
    { type: 'compacted', payload: { message: 'Codex recap' } },
  ]);
  for (const source of ['penguin', 'codex']) importDirectory(db, join(root, source), source);
  return sessionQueries(db, 'one');
}

test('sessions resolves exact IDs first and caps literal fragments per scope', t => {
  const { sessions, recent } = archive(t);
  const exact = sessions({ sessionId: 'one' });
  assert.deepEqual(exact.map(r => [r.source, r.is_invoking]), [['codex', undefined], ['penguin', true]]);
  assert.deepEqual(sessions({ sessionId: '_%', before: '2026-01-01T12:00:00.000Z' }).map(r => r.id),
    Array.from({ length: 10 }, (_, i) => 'one_%' + (11 - i)));
  assert.equal(sessions({ sessionId: 'one', sessions: ['_%', 'one'], source: 'penguin' }).length, 11);
  assert.equal(recent().length, 10);
  assert.deepEqual(recent(2), sessions(2));
  assert.throws(() => sessions(-1), RangeError);
});

test('overview resolves cwd and patterns, keeping totals independent of limits', t => {
  const { overview } = archive(t);
  const result = overview({ limit: 0, projectLimit: 1 });
  assert.equal(result.current.session_id, 'one');
  assert.equal(result.current.project.source, 'cwd_project_path');
  assert.equal(result.current_project.session_total, 13);
  assert.deepEqual(result.current_project.sessions, []);
  assert.deepEqual(result.projects.map(p => p.project), ['-other']);
  assert.equal(result.totals.sessions, 14);
  assert.equal(result.totals.projects, 2);
  assert.equal(result.totals.memories, 0);
  assert.equal(overview('-oth%').current_project.sessions[0].title, 'Other');
  assert.equal(overview('missing').current.project.confidence, 'unknown');
  assert.throws(() => overview({ memoryLimit: -1 }), RangeError);
});

test('summaries uses exact IDs and keeps titles and summary kinds scoped by provider', t => {
  const { summaries } = archive(t);
  assert.deepEqual(summaries('one').map(r => [r.provider, r.source, r.session_title]), [
    ['codex', 'compacted', 'Other'], ['penguin', 'context_summary', 'Local'],
  ]);
  assert.equal(summaries({ project: '-oth%', sessions: ['one'] })[0].content, 'Codex recap');
  assert.deepEqual(summaries({ sessions: [] }), []);
  assert.deepEqual(summaries({ after: '2026-01-01T13:00:00Z', source: 'penguin' }), []);
  assert.equal(summaries(1).length, 1);
});
