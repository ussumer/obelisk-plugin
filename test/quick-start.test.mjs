import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const skill = join(import.meta.dirname, '../skills/history-research');

test('recent sessions respect workspace, active session, message visibility and chronology', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'obelisk-recent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'workspace');
  mkdirSync(cwd);
  const env = { ...process.env, OBELISK_DATA_HOME: join(home, 'data'), PENGUIN_SESSION_ID: 'active' };
  for (const source of ['PENGUIN', 'CODEX', 'CLAUDE', 'DSH']) {
    env['OBELISK_' + source + '_ROOT'] = join(home, source);
  }
  const run = () => JSON.parse(execFileSync(process.execPath, [
    join(skill, 'scripts/query.mjs'), join(skill, 'examples/recent.mjs'),
  ], { env, cwd, stdio: 'pipe' }));
  const empty = run();
  assert.deepEqual(empty.sessions, []);
  assert.equal(empty.currentSessionExcluded, false);
  assert.equal(empty.scans.length, 4);
  assert.ok(empty.scans.every((row) => row.status === 'unscanned-missing-root'));

  const messages = (source, id, rows) => {
    const dir = join(home, source);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id + '.jsonl'), rows.map((r) => JSON.stringify(r) + '\n').join(''));
  };
  const prompt = (day, text) => ({
    timestamp: `2026-01-0${day}T12:00:00Z`, type: 'model_msg', payload: { type: 'text', role: 'user', text },
  });
  const penguin = (id, space, ...rows) => messages('PENGUIN', id, [
    { type: 'session_meta', payload: { session_id: id, workspace: space } }, ...rows,
  ]);
  penguin('other', home, prompt(9, 'foreign'));
  penguin('active', cwd, prompt(8, 'current'));
  penguin('old', cwd, prompt(1, 'too old'));
  penguin('two', cwd, prompt(2, 'second'));
  penguin('shared', cwd, prompt(4, '中'.repeat(241)), prompt(3, 'earlier'));
  messages('CODEX', 'shared', [
    { type: 'session_meta', payload: { id: 'shared', cwd } },
    { timestamp: '2026-01-05T12:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'latest' } },
    { timestamp: '2026-01-06T12:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: '<environment_context>hidden</environment_context>' } },
  ]);
  const result = run();
  assert.equal(result.currentSessionExcluded, true);
  assert.deepEqual(result.sessions.map((r) => [r.source, r.session, r.excerpt]), [
    ['codex', 'shared', 'latest'], ['penguin', 'shared', '中'.repeat(240)], ['penguin', 'two', 'second'],
  ]);
  assert.equal(result.sessions[1].truncated, 1);
  assert.ok(result.sessions.every((r) => r.stable_ref.startsWith('obelisk://record/')));
});
