import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseWorkflow } from '../skills/history-research/scripts/adapters/parse-workflow.js';
import { installWorkflows, prepareWorkflows } from '../skills/history-research/scripts/store/claude-workflows.js';
import { prepareHistory } from '../skills/history-research/scripts/store/schema.js';
import { resolveRef } from '../skills/history-research/scripts/archive.js';

test('workflow sidecars require a nonempty string run ID', () => {
  for (const input of [null, [], {}, '{"runId":"r"}', { runId: '' }, { runId: 42 }]) {
    assert.equal(parseWorkflow(input), null);
  }
});

test('v3 upgrade keeps one final state per agent and version and can republish an old head', (t) => {
  using db = new DatabaseSync(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'workflow-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'owner', 'workflows'), { recursive: true });
  const segment = 'owner/workflows/check.json';
  const file = join(root, segment);
  db.exec('BEGIN');
  prepareHistory(db);
  db.exec('COMMIT');
  const load = prepareWorkflows(db);
  const agent = { type: 'workflow_agent', agentId: 'a', state: 'running' };
  const original = JSON.stringify({
    runId: 'r',
    workflowName: 'Review',
    workflowProgress: [agent, null, { ...agent, state: 'done' }],
  });
  writeFileSync(file, original);
  assert.equal(load(file, segment), 1);
  const first = db.prepare('SELECT * FROM workflow_agents').get();
  assert.equal(first.state, 'done');
  assert.equal(first.agent_session_id, 'owner/agent-a');
  writeFileSync(file, JSON.stringify({ runId: 'r' }));
  assert.equal(load(file, segment), 1);
  // Reproduce the v3 progress table for the superseded snapshot.
  db.exec(`BEGIN;
    DROP VIEW workflow_agents;
    DROP TABLE workflow_agent_states;
    CREATE TABLE workflow_agent_observations (
      segment TEXT, sha256 TEXT, step INTEGER, agent_id TEXT, label TEXT, state TEXT,
      PRIMARY KEY(segment,sha256,step));
    INSERT INTO workflow_agent_observations
      SELECT segment,sha256,0,'a',NULL,'running' FROM workflow_meta WHERE name='Review'
      UNION ALL SELECT segment,sha256,2,'a',NULL,'done' FROM workflow_meta WHERE name='Review';`);
  installWorkflows(db);
  db.exec('COMMIT');
  const reload = prepareWorkflows(db);
  assert.equal(db.prepare('SELECT name FROM workflow_runs').get().name, null);
  assert.equal(db.prepare('SELECT * FROM workflow_agents').get(), undefined);
  const count = () => db.prepare('SELECT count(*) n FROM workflow_agent_states').get().n;
  assert.equal(count(), 1);
  assert.equal(resolveRef(db, first.stable_ref).toString(), original);
  writeFileSync(file, original);
  assert.equal(reload(file, segment), 0);
  assert.equal(reload(file, segment), 0);
  assert.deepEqual(db.prepare('SELECT * FROM workflow_agents').get(), first);
  assert.equal(db.prepare('SELECT name FROM workflow_runs').get().name, 'Review');
  assert.equal(count(), 1);
  const refs = db.prepare('SELECT stable_ref FROM ingest_changes ORDER BY rowid').all();
  assert.equal(refs.length, 3);
  assert.equal(refs[0].stable_ref, first.stable_ref);
  assert.equal(refs[2].stable_ref, first.stable_ref);

  writeFileSync(file, JSON.stringify({ runId: 'r', workflowProgress: [agent] }));
  assert.equal(reload(file, segment), 1);
  assert.equal(db.prepare('SELECT state FROM workflow_agents').get().state, 'running');
  assert.equal(count(), 2);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('workflow metadata survives missing or non-array progress', () => {
  for (const workflowProgress of [undefined, null, { type: 'workflow_agent', agentId: 'a' }]) {
    assert.deepEqual(parseWorkflow({ runId: 'r', workflowName: 42, workflowProgress }), {
      runId: 'r',
      name: null,
      status: null,
      timestamp: null,
      agents: new Map(),
    });
  }
});

test('workflow progress keeps the last valid entry for each agent', () => {
  const agent = { type: 'workflow_agent', agentId: 'a', label: 'Review', state: 'running' };
  const timestamp = '2026-01-01T00:00:00Z';
  const run = {
    runId: 'r',
    workflowName: 'Checks',
    status: 'done',
    timestamp,
    workflowProgress: [
      null,
      agent,
      { ...agent, type: 'other' },
      { ...agent, agentId: '' },
      { ...agent, agentId: 42 },
      { ...agent, agentId: 'b', label: false, state: {}, durationMs: -1, tokens: '2', toolCalls: 1.2 },
      { ...agent, label: undefined, state: 'done', phaseTitle: 'Read', model: 'M', durationMs: 2, tokens: 5, toolCalls: 0 },
    ],
  };
  assert.deepEqual(parseWorkflow(run), {
    runId: 'r',
    name: 'Checks',
    status: 'done',
    timestamp,
    agents: new Map([
      ['a', { label: null, state: 'done', phase: 'Read', model: 'M', durationMs: 2, tokens: 5, toolCalls: 0 }],
      ['b', { label: null, state: null, phase: null, model: null, durationMs: null, tokens: null, toolCalls: null }],
    ]),
  });
});
