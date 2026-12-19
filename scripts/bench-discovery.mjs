// After building, run node scripts/bench-discovery.mjs [built-checkout].
// Add --legacy to exercise the previous single-file sync API on a baseline checkout.
// Use --local for a second workload with no files from other workspaces.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { legacy: { type: 'boolean' }, local: { type: 'boolean' } },
  allowPositionals: true,
});
const repo = resolve(positionals[0] ?? join(import.meta.dirname, '..'));
const work = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'obelisk-discovery-bench-')));
const workspace = join(work, 'project');
const other = join(work, 'other');
const root = join(work, 'sessions');
const sessions = 1200;
const file = (i) => join(root, '2026', '01', String(1 + i % 30).padStart(2, '0'), `rollout-${i}.jsonl`);
const line = (type, payload) => JSON.stringify({ timestamp: '2026-01-01T00:00:00Z', type, payload }) + '\n';
const message = (text) => line('event_msg', { type: 'user_message', message: text });

// Count JS fs calls under the synthetic source root only. Exclude SQLite and fixture I/O.
let counters;
const opened = new Set();
const checked = new Set();
const originals = new Map();
const realpath = fs.realpathSync.native;
function instrument(name, metric) {
  const original = fs[name];
  originals.set(name, original);
  fs[name] = function (path, ...args) {
    if (counters && typeof path === 'string' && (path === root || path.startsWith(root + sep))) {
      counters[metric]++;
      if (metric === 'open') opened.add(path);
      if (metric === 'stat' && path.endsWith('.jsonl')) checked.add(path);
    }
    return original.call(this, path, ...args);
  };
}

try {
  process.env.OBELISK_DATA_HOME = join(work, 'data');
  for (const source of ['PENGUIN', 'CLAUDE', 'DSH', 'CODEX']) {
    delete process.env[`OBELISK_${source}_ROOTS`];
    process.env[`OBELISK_${source}_ROOT`] = source === 'CODEX' ? root : join(work, source);
  }
  fs.mkdirSync(workspace);
  fs.mkdirSync(other);
  const expected = new Map();
  for (let i = 0; i < sessions; i++) {
    const cwd = values.local || i % 10 === 0 ? workspace : other;
    if (cwd === workspace) expected.set(`s${i}`, 2);
    fs.mkdirSync(dirname(file(i)), { recursive: true });
    fs.writeFileSync(file(i), line('session_meta', { id: `s${i}`, cwd }) + message(`initial ${i}`));
  }

  instrument('readdirSync', 'readdir');
  instrument('statSync', 'stat');
  instrument('lstatSync', 'stat');
  instrument('openSync', 'open');
  fs.realpathSync.native = function (path, ...args) {
    if (counters && path === other) counters.foreignLookups++;
    return realpath.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  const { syncWorkspace } = await import(pathToFileURL(join(repo, 'skills/history-research/scripts/store/project.js')));
  const results = [];
  let previous = 0;
  function measure(phase, expectedAdded, changed = [], partial = false) {
    opened.clear();
    checked.clear();
    counters = { readdir: 0, stat: 0, open: 0, foreignLookups: 0 };
    const requests = !partial ? [undefined] : values.legacy
      ? changed.map((file) => ({ source: 'codex', root, file }))
      : [{ source: 'codex', root, changedPaths: changed }];
    let database;
    const start = performance.now();
    for (const request of requests) database = syncWorkspace(workspace, request);
    const ms = Number((performance.now() - start).toFixed(2));
    const calls = counters;
    counters = undefined;
    using db = new DatabaseSync(database, { readOnly: true });
    const { total } = db.prepare('SELECT count(*) AS total FROM records').get();
    const added = total - previous;
    previous = total;
    results.push({ phase, ms, ...calls, filesOpened: opened.size, added });
    assert.equal(added, expectedAdded, phase);
    const rows = db.prepare('SELECT session, count(*) AS n FROM records GROUP BY session').all();
    assert.deepEqual(new Map(rows.map(({ session, n }) => [session, n])), expected, phase);
    if (phase === 'cold') assert.equal(opened.size, sessions);
    else assert.deepEqual(opened, new Set(changed), phase);
    if (partial) {
      assert.equal(calls.readdir, 0, phase);
      assert.deepEqual(checked, new Set(changed), phase);
    }
  }

  const localSessions = expected.size;
  measure('cold', 2 * localSessions);
  measure('warm', 0);
  fs.appendFileSync(file(0), message('hinted'));
  expected.set('s0', 3);
  measure('partial', 1, [file(0)], true);
  const batch = [];
  for (let i = 20; i < 220; i += 10) {
    fs.appendFileSync(file(i), message('batch'));
    expected.set(`s${i}`, 3);
    batch.push(file(i));
  }
  measure('batch', batch.length, batch, true);
  measure('reconcile', 0);
  fs.appendFileSync(file(10), message('missed'));
  expected.set('s10', 3);
  measure('missed hint', 1, [file(10)]);
  measure('settled', 0);
  console.log(JSON.stringify({ node: process.version, sessions, localSessions, legacy: !!values.legacy, results }, null, 2));
} finally {
  fs.realpathSync.native = realpath;
  for (const [name, original] of originals) fs[name] = original;
  syncBuiltinESMExports();
  fs.rmSync(work, { recursive: true, force: true });
}
