import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseWorkflow } from '../skills/history-research/scripts/adapters/parse-workflow.js';
import {
  installWorkflowAgents,
  installWorkflows,
  prepareWorkflows,
} from '../skills/history-research/scripts/store/claude-workflows.js';

test('workflow sidecars require a nonempty string run ID', () => {
  for (const input of [null, [], {}, '{"runId":"r"}', { runId: '' }, { runId: 42 }]) {
    assert.equal(parseWorkflow(input), null);
  }
});

test('workflow migration indexes all versions and republishes old heads without duplicate facts', (t) => {
  using db = new DatabaseSync(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'workflow-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'owner', 'workflows'), { recursive: true });
  const segment = 'owner/workflows/check.json';
  const file = join(root, segment);
  db.exec(`
    CREATE TABLE sessions (source TEXT,id TEXT,project_path TEXT);
    CREATE TABLE ingest_changes (kind TEXT,stable_ref TEXT,source TEXT,session TEXT,project_path TEXT);
  `);
  function install() {
    db.exec('BEGIN');
    installWorkflows(db);
    db.exec(`CREATE VIEW workflows AS SELECT source,session AS session_id,NULL AS project_path,
      run_id,segment,sha256,stable_ref FROM workflow_runs JOIN workflow_refs USING(segment,sha256)`);
    installWorkflowAgents(db);
    db.exec('COMMIT');
    return prepareWorkflows(db);
  }
  const load = install();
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
  db.exec(`DROP VIEW workflow_agents;
    DROP VIEW workflows;
    DROP VIEW workflow_runs;
    DROP TABLE workflow_meta;
    DROP TABLE workflow_agent_observations;
    DROP TABLE workflow_refs;`);
  const reload = install();
  assert.equal(db.prepare('SELECT name FROM workflow_runs').get().name, null);
  assert.equal(db.prepare('SELECT * FROM workflow_agents').get(), undefined);
  const steps = () => db.prepare('SELECT step FROM workflow_agent_observations ORDER BY step').all();
  assert.deepEqual(steps().map((r) => r.step), [0, 2]);
  writeFileSync(file, original);
  assert.equal(reload(file, segment), 0);
  assert.equal(reload(file, segment), 0);
  assert.deepEqual(db.prepare('SELECT * FROM workflow_agents').get(), first);
  assert.equal(db.prepare('SELECT name FROM workflow_runs').get().name, 'Review');
  assert.equal(steps().length, 2);
  const refs = db.prepare('SELECT stable_ref FROM ingest_changes ORDER BY rowid').all();
  assert.equal(refs.length, 3);
  assert.equal(refs[0].stable_ref, first.stable_ref);
  assert.equal(refs[2].stable_ref, first.stable_ref);
});

test('workflow metadata survives missing or non-array progress', () => {
  for (const workflowProgress of [undefined, null, { type: 'workflow_agent', agentId: 'a' }]) {
    assert.deepEqual(parseWorkflow({ runId: 'r', workflowName: 42, workflowProgress }), {
      kind: 'workflow',
      runId: 'r',
      name: null,
      status: null,
      timestamp: null,
      agents: [],
    });
  }
});

test('workflow agent observations retain their original progress offsets and order', () => {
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
      { ...agent, agentId: 'b', label: false, state: {} },
      { ...agent, state: 'done' },
    ],
  };
  assert.deepEqual(parseWorkflow(run), {
    kind: 'workflow',
    runId: 'r',
    name: 'Checks',
    status: 'done',
    timestamp,
    agents: [
      { kind: 'workflow_agent', agentId: 'a', label: 'Review', state: 'running', step: 1 },
      { kind: 'workflow_agent', agentId: 'b', label: null, state: null, step: 5 },
      { kind: 'workflow_agent', agentId: 'a', label: 'Review', state: 'done', step: 6 },
    ],
  });
});
