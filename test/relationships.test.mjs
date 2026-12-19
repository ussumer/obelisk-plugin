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
      payload: {
        type: 'collab_agent_spawn_end', new_thread_id: 'child', call_id: 'spawn1',
        new_agent_nickname: 'Ada', new_agent_role: 'reviewer',
      },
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
  assert.deepEqual(rows.map((r) => [r.description, r.agent_type]), [['Ada', 'reviewer'], [null, null], [null, null]]);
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
  const item = { type: 'workflow_agent', agentId: '42', label: 'audit', state: 'running', model: 'first' };
  const run = { runId: 'r', workflowName: 'Review', workflowProgress: [item] };
  const file = 'a/owner/workflows/run.json';
  write('claude', 'a/owner.jsonl', parent);
  write('claude', 'a/owner/subagents/workflows/r/agent-42.jsonl', parent);
  write('claude', file, run);
  write('claude', 'b/owner/workflows/run.json', { runId: 'r', status: 'pending' });
  load(db, 'claude');
  const original = db.prepare('SELECT * FROM workflow_agents').get();
  const child = db.prepare('SELECT agent_id FROM messages WHERE is_sidechain=1').get();
  assert.equal(child.agent_id, original.agent_session_id);
  assert.equal(original.state, 'running');
  const done = { ...item, state: 'done', phaseTitle: 'Review', model: 'last', durationMs: 12, tokens: 3, toolCalls: 0 };
  write('claude', file, {
    ...run, taskId: 'task', durationMs: 20, totalTokens: 0, workflowProgress: [item, 'skip', done],
  });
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
  assert.deepEqual([a.phase, a.model, a.duration_ms, a.tokens, a.tool_calls], ['Review', 'last', 12, 3, 0]);
  const current = () => db.prepare("SELECT * FROM workflows WHERE project_path='/a'").get();
  const w = current();
  assert.deepEqual([w.task_id, w.agent_count, w.duration_ms, w.total_tokens], ['task', 1, 20, 0]);
  assert.deepEqual(JSON.parse(resolveRef(db, original.stable_ref)), run);
  write('claude', file, run);
  load(db, 'claude');
  assert.deepEqual(db.prepare('SELECT * FROM workflow_agents').get(), original);
  assert.equal(current().total_tokens, null);
});

test('workflow parent requires one paired Workflow result with the complete run ID in its owner', (t) => {
  using db = new DatabaseSync(':memory:');
  const { write, load } = fixture(t);
  const row = (type, block) => ({ type, sessionId: 'owner', cwd: '/a', message: { content: [block] } });
  const pair = (id, run, name = 'Workflow') => [
    row('assistant', { type: 'tool_use', id, name, input: {} }),
    row('user', { type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'Run ID: ' + run }] }),
  ];
  for (const dir of ['a', 'b']) write('claude', dir + '/owner/workflows/run.json', { runId: 'run-1' });
  const rows = [...pair('prefix', 'run-10'), ...pair('unrelated', 'run-1', 'Bash')];
  const parents = () => {
    write('claude', 'a/owner.jsonl', ...rows);
    load(db, 'claude');
    return db.prepare('SELECT parent_tool_use_id FROM workflows ORDER BY segment').all().map(r => r.parent_tool_use_id);
  };
  assert.deepEqual(parents(), [null, null]);
  rows.push(...pair('match', 'run-1'));
  assert.deepEqual(parents(), ['match', null]);
  rows.push(...pair('conflict', 'run-1'));
  assert.deepEqual(parents(), [null, null]);
});
