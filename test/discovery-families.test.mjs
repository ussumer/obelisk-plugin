import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { claude } from '../skills/history-research/scripts/adapters/claude.js';
import { dsh } from '../skills/history-research/scripts/adapters/dsh.js';
import { syncWorkspace } from '../skills/history-research/scripts/store/project.js';
import { importDirectory } from '../skills/history-research/scripts/store/trace.js';

function fixture(t, adapter) {
  const root = mkdtempSync(join(tmpdir(), 'obelisk-discover-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function put(segment, bytes = '') {
    const path = join(root, segment);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  }
  function discover(paths) {
    const changedPaths = paths?.map((path) => join(root, path));
    const units = [...adapter.discover({
      root, changedPaths, reportIncompleteInventory: assert.fail,
    })];
    return units.map((unit) => unit.segment);
  }
  return { root, put, discover };
}

test('Claude changed paths find exact owners, late children and workflow agents in one project', (t) => {
  const { put, discover } = fixture(t, claude);
  const parent = 'a/id.jsonl';
  const child = 'a/id/subagents/agent-one.jsonl';
  const meta = 'a/id/subagents/agent-one.meta.json';
  const workflow = 'a/id/workflows/report.json';
  const agent = 'a/id/subagents/workflows/r/agent-two.jsonl';
  const ignored = 'a/id/tool-results/output.jsonl';
  const family = [parent, child, workflow, agent];
  const others = ['a/other.jsonl', 'b/id.jsonl', 'a/id/misc/log.jsonl', 'a/id/subagents/extra/log.jsonl'];
  for (const path of [...family, meta, ignored, ...others]) put(path);
  assert.deepEqual(discover([]), []);
  assert.deepEqual(discover([meta]), [parent, child]);
  assert.deepEqual(discover([agent]), [parent, agent]);
  assert.deepEqual(discover(['a/id/subagents/workflows/r']), [parent, agent]);
  assert.deepEqual(discover([workflow]), [parent, workflow, agent]);
  assert.deepEqual(discover([ignored]), []);
  for (const paths of [[parent], [child, workflow, parent, meta]]) {
    const found = discover(paths);
    assert.equal(found[0], parent);
    assert.deepEqual(found.sort(), [...family].sort());
  }
  assert.deepEqual(discover().sort(), [...family, ...others].sort());
});

test('Windows hints use the same spelling as full discovery', { skip: process.platform !== 'win32' }, (t) => {
  const { put, discover } = fixture(t, claude);
  put('Project/Session.jsonl');
  assert.deepEqual(discover(['project/session.jsonl']), discover());
});

for (const [scenario, expected, failed] of [
  ['local first', 'done', false],
  ['local second', 'running', false],
  ['both local', 'done', true],
  ['broken first', 'running', true],
]) {
  test('duplicate Claude workflow paths across roots: ' + scenario, (t) => {
    const { root, put } = fixture(t, claude);
    const workspace = join(root, 'workspace');
    const other = join(root, 'other');
    mkdirSync(workspace);
    mkdirSync(other);
    const env = process.env;
    t.after(() => { process.env = env; });
    process.env = { ...env, OBELISK_DATA_HOME: join(root, 'data'),
      OBELISK_CLAUDE_ROOTS: JSON.stringify(['first', 'second'].map((dir) => join(root, dir))) };
    delete process.env.OBELISK_CLAUDE_ROOT;

    function workflow(dir, cwd, status) {
      put(dir + '/p/id.jsonl', JSON.stringify({ type: 'user', sessionId: 'id', cwd }) + '\n');
      return put(dir + '/p/id/workflows/run.json', JSON.stringify({ runId: 'run', status }));
    }
    workflow('first', scenario === 'local second' ? other : workspace, 'done');
    const second = workflow('second', scenario === 'local first' ? other : workspace, 'running');
    if (scenario === 'broken first') put('first/p/id.jsonl', 'invalid\n');
    for (const changedPaths of [undefined, [second], undefined]) {
      using db = new DatabaseSync(syncWorkspace(workspace, { source: 'claude', changedPaths }));
      assert.deepEqual(db.prepare('SELECT status FROM workflow_runs').all().map((r) => r.status), [expected]);
      assert.equal(db.prepare("SELECT count(*) AS n FROM ingest_changes WHERE kind='workflow-head'").get().n, 1);
      assert.equal(db.prepare("SELECT status FROM workspace_scans WHERE source='claude'").get().status,
        failed ? 'read-failed' : changedPaths ? 'partial' : 'scanned');
    }
  });
}

test('a late Claude parent alone admits its pending child into the workspace', (t) => {
  using db = new DatabaseSync(':memory:');
  const { root, put } = fixture(t, claude);
  const row = (cwd) => JSON.stringify({ type: 'user', sessionId: 'id', cwd }) + '\n';
  const child = put('p/id/subagents/agent-one.jsonl', row());
  const refresh = (path) => importDirectory(db, root, 'claude', { warn: assert.fail, workspace: root, changedPaths: [path] });
  assert.equal(refresh(child), 0);
  const parent = put('p/id.jsonl', row(root));
  put('unrelated/id.jsonl', row(root));
  assert.equal(refresh(parent), 2);
  assert.equal(refresh(child), 0);
  assert.deepEqual(
    db.prepare('SELECT session FROM records ORDER BY session').all().map((r) => r.session),
    ['id', 'id/agent-one'],
  );
});

test('DSH local discovery resolves twins and activates only ready, supported generations', (t) => {
  using db = new DatabaseSync(':memory:');
  const { root, put, discover } = fixture(t, dsh);
  const line = (row) => JSON.stringify(row) + '\n';
  const header = (version, extra) => line({ type: 'session', id: 's', version, ...extra });
  const old = 'child/session.v3.jsonl';
  const next = 'child/session.v4.jsonl';
  const future = 'child/session.v5.jsonl';
  put(old, 'invalid twin\n');
  put(old + '.zstd', zstdCompressSync(Buffer.from(header(3))));
  const path = put(next, header(4, { parentSession: 'p', isSeeded: true }));
  put(future, header(5));
  put('other/session.v4.jsonl', header(4));
  assert.deepEqual(discover([old]), [old + '.zstd', next, future]);
  assert.deepEqual(discover(['child/unrelated.json']), []);
  const warnings = [];
  const refresh = () => importDirectory(db, root, 'dsh', { warn: (warning) => warnings.push(warning), changedPaths: [path] });
  const active = () => db.prepare('SELECT segment FROM dsh_current').get().segment;
  assert.equal(refresh(), 2);
  assert.equal(active(), old + '.zstd');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Unsupported or inconsistent DSH format generation/);
  appendFileSync(path, line({ type: 'session/end-seed', seq: 1, data: { inherited: true } }));
  assert.equal(refresh(), 1);
  assert.equal(active(), next);
});
