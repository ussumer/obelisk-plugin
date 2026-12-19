import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { resolveRef } from '../skills/history-research/scripts/archive.js';
import { importDirectory } from '../src/trace.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'obelisk-relations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(source, segment, ...rows) {
    const file = join(root, source, segment);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  }
  return { write, load: (db, source) => importDirectory(db, join(root, source), source) };
}

test('subagents cites the spawn, deduplicates Codex observations and scopes child lookups', (t) => {
  using db = new DatabaseSync(':memory:');
  const { write, load } = fixture(t);
  const penguin = (session_id, workspace) => ({ type: 'session_meta', payload: { session_id, workspace } });
  const spawn = { type: 'event_msg', payload: { type: 'subagent', session_id: 'child' } };
  write('penguin', 'parent.jsonl', penguin('parent', '/a'), spawn);
  load(db, 'penguin');
  const edge = () => db.prepare("SELECT * FROM subagents WHERE source='penguin'").get();
  assert.equal(edge().indexed, 0);
  assert.deepEqual(JSON.parse(resolveRef(db, edge().stable_ref)), spawn);
  write('penguin', 'child.jsonl', penguin('child', '/b'));
  load(db, 'penguin');
  write(
    'codex',
    'parent.jsonl',
    { type: 'session_meta', payload: { id: 'parent', cwd: '/a' } },
    {
      type: 'event_msg',
      payload: { type: 'collab_agent_spawn_end', new_thread_id: 'child', call_id: 'spawn1' },
    },
  );
  write('codex', 'child.jsonl', {
    type: 'session_meta',
    payload: {
      id: 'child',
      cwd: '/a',
      source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } },
    },
  });
  load(db, 'codex');
  write('dsh', 'session.v4.jsonl', { type: 'session', id: 'child', version: 4, parentSession: 'parent' });
  load(db, 'dsh');
  const rows = db.prepare("SELECT * FROM subagents WHERE session_id='parent' ORDER BY source").all();
  assert.deepEqual(
    rows.map((r) => [r.source, r.agent_id, r.indexed, r.parent_tool_use_id]),
    [
      ['codex', 'child', 1, 'spawn1'],
      ['dsh', 'child', 1, null],
      ['penguin', 'child', 0, null],
    ],
  );
});

test('workflow views expose the current head and latest agent state without borrowing another owner', (t) => {
  using db = new DatabaseSync(':memory:');
  const { write, load } = fixture(t);
  const parent = { type: 'assistant', sessionId: 'owner', cwd: '/a', message: { content: 'checking' } };
  const item = { type: 'workflow_agent', agentId: '42', label: 'audit', state: 'running' };
  const run = { runId: 'r', workflowName: 'Review', workflowProgress: [item] };
  const file = 'a/owner/workflows/run.json';
  write('claude', 'a/owner.jsonl', parent);
  write('claude', 'a/owner/subagents/workflows/r/agent-42.jsonl', parent);
  write('claude', file, run);
  write('claude', 'b/owner/workflows/run.json', { runId: 'r', status: 'pending' });
  load(db, 'claude');
  const original = db.prepare('SELECT * FROM workflow_agents').get();
  assert.equal(original.state, 'running');
  write('claude', file, { ...run, workflowProgress: [item, { ...item, state: 'done' }] });
  load(db, 'claude');
  assert.equal(db.prepare('SELECT count(*) AS n FROM workflows WHERE project_path IS NULL').get().n, 1);
  const agents = db
    .prepare(
      `SELECT a.*,w.workflow_name,s.indexed FROM workflow_agents a
    JOIN workflows w USING(stable_ref)
    JOIN subagents s ON s.source=a.source AND s.session_id=a.session_id AND s.agent_id=a.agent_session_id
      AND s.project_path=a.project_path`,
    )
    .all();
  assert.equal(agents.length, 1);
  const [a] = agents;
  assert.deepEqual(
    [a.source, a.session_id, a.run_id, a.agent_id, a.workflow_name, a.state, a.indexed],
    ['claude', 'owner', 'r', '42', 'Review', 'done', 1],
  );
  assert.notEqual(a.stable_ref, original.stable_ref);
  assert.deepEqual(JSON.parse(resolveRef(db, original.stable_ref)), run);
});
