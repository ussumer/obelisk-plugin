import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';
import { evidenceQueries } from '../skills/history-research/scripts/query-evidence.js';

const time = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const message = (n, role, content) => ({
  type: role, sessionId: 'owner', cwd: '/work', timestamp: time(n), message: { role, content },
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'query-evidence-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, { force: true, recursive: true }); });
  function write(source, file, rows) {
    const dir = join(root, source);
    const path = join(dir, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''));
    importDirectory(db, dir, source);
  }
  return { write, api: evidenceQueries(db) };
}

test('workflow agents count their own messages and subagents overlap the time window', t => {
  const { write, api } = fixture(t);
  write('claude', 'owner.jsonl', [message(0, 'user', 'review')]);
  write('claude', 'owner/workflows/run.json', [{
    runId: 'run', result: { ok: true }, timestamp: time(1),
    workflowProgress: [{ type: 'workflow_agent', agentId: 'a' }],
  }]);
  write('claude', 'owner/subagents/workflows/run/agent-a.jsonl', [
    message(2, 'assistant', 'start'), message(6, 'assistant', 'done'),
  ]);
  assert.equal(api.workflows('owner')[0].run_id, 'run');
  assert.deepEqual(api.workflows({ source: 'codex' }), []);
  assert.equal(api.workflowTree('absent'), null);
  const tree = api.workflowTree('run');
  assert.deepEqual(tree.result, { ok: true });
  assert.equal(tree.agents[0].messageCount, 2);
  assert.equal(tree.stable_ref, tree.agents[0].stable_ref);
  assert.equal(api.subagents('owner')[0].messageCount, 2);
  assert.equal(api.subagents({ project: '-wor%', after: time(3), before: time(4) }).length, 1);
  assert.deepEqual(api.subagents({ after: time(7) }), []);
  assert.deepEqual(api.subagents({ before: time(1) }), []);
});

test('file history and failure context keep sources separate, including orphan results', t => {
  const { write, api } = fixture(t);
  const file = '/work/log';
  const call = name => ({ type: 'tool_use', id: name, name, input: { file_path: file } });
  write('claude', 'owner.jsonl', [
    message(1, 'assistant', [call('Read'), call('Edit')]),
    message(2, 'user', [{ type: 'tool_result', tool_use_id: 'Edit', content: 'denied', is_error: true }]),
    ...[3, 4, 5, 6].map(n => message(n, 'assistant', String(n))),
  ]);
  write('codex', 'other.jsonl', [
    { type: 'session_meta', payload: { id: 'owner', cwd: '/other' } },
    { type: 'response_item', timestamp: time(3),
      payload: { type: 'function_call_output', call_id: 'Edit', output: 'Exit code 7' } },
  ]);
  const history = api.fileHistory(file);
  assert.deepEqual(history.map(h => h.toolCall.name), ['Read', 'Edit']);
  assert.equal(history[0].session.project, '-work');
  assert.deepEqual(api.fileHistory(file, { source: 'codex' }), []);
  assert.deepEqual(api.fileHistory(file, { limit: 0 }), []);
  const [orphan, failed] = api.failures('owner');
  assert.equal(orphan.toolCall, null);
  assert.equal(orphan.session.source, 'codex');
  assert.deepEqual(orphan.nextMessages, []);
  assert.ok(failed.result.stable_ref);
  assert.equal(failed.toolCall.stable_ref, history[1].toolCall.stable_ref);
  assert.deepEqual(failed.nextMessages.map(m => m.text), ['3', '4', '5']);
  assert.deepEqual(api.failures({ project: '-work', after: time(2) }), []);
  assert.throws(() => api.failures({ limit: -1 }), /limit/);
});
