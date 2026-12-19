// Run after npm run build. The optional argument is a built f81b7fe checkout.
// Without it, extract and compile just that revision's runtime in a temporary directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const repo = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'obelisk-bench-'));
const traces = join(work, 'traces');

function buildBaseline() {
  const dir = join(work, 'baseline');
  mkdirSync(dir);
  const archive = join(work, 'baseline.tar');
  execFileSync(
    'git',
    [
      'archive',
      '-o',
      archive,
      'f81b7fe',
      'src/runtime',
      'package.json',
      'tsconfig.json',
      'tsconfig.runtime.json',
    ],
    { cwd: repo },
  );
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  execFileSync(
    process.execPath,
    [
      join(repo, 'node_modules/typescript/bin/tsc'),
      '-p',
      'tsconfig.runtime.json',
      '--typeRoots',
      join(repo, 'node_modules/@types'),
    ],
    { cwd: dir },
  );
  return dir;
}

async function runtime(dir) {
  const scripts = join(dir, 'skills/history-research/scripts');
  const { importDirectory } = await import(pathToFileURL(join(scripts, 'store/trace.js')));
  const { primitives } = await import(pathToFileURL(join(scripts, 'primitives.js')));
  return { importDirectory, primitives, cli: join(scripts, 'cli.js') };
}

function writeHistory() {
  mkdirSync(traces);
  for (let session = 0; session < 10; session++) {
    const lines = [];
    function add(type, payload) {
      const timestamp = new Date(Date.UTC(2026, 0, session + 1, 0, 0, lines.length)).toISOString();
      lines.push(JSON.stringify({ type, timestamp, payload }));
    }
    add('session_meta', { session_id: 's' + session, workspace: '/bench' });
    for (let i = 0; i < 100; i++) {
      // Reuse call ids across sessions. A result's native role is intentionally "user".
      const tool_call_id = 'call_' + i;
      add('model_msg', { type: 'text', role: 'user', text: 'Check storage revision ' + i });
      add('model_msg', {
        type: 'tool_call',
        role: 'assistant',
        tool_call_id,
        name: 'shell',
        arguments: '{"cmd":"test"}',
      });
      add('event_msg', { type: 'approval_decision', tool_call_id, decision: 'allow' });
      add('model_msg', {
        type: 'tool_call_output',
        role: 'user',
        tool_call_id,
        output: i % 10 ? 'ok' : 'failed',
      });
      add('model_msg', { type: 'text', role: 'assistant', text: 'Storage status for revision ' + i });
    }
    writeFileSync(join(traces, session + '.jsonl'), lines.join('\n') + '\n');
  }
}

function time(fn) {
  const start = performance.now();
  fn();
  return performance.now() - start;
}
const median = (xs) => Number(xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)].toFixed(3));
function warm(fn) {
  fn();
  return median(Array.from({ length: 11 }, () => time(fn)));
}

function inspect(file, build, baseline) {
  using db = new DatabaseSync(file, { readOnly: true });
  db.exec('BEGIN'); // Same pinned snapshot as the installed query worker.
  const api = build.primitives(db);
  const users = db.prepare(
    baseline
      ? `SELECT r.timestamp, m.body AS text, r.stable_ref FROM logical_records r
       JOIN messages m ON m.rowid=r.id JOIN retrieval_policy p ON p.record_id=r.id
       WHERE r.speaker='user' AND p.visibility='visible' AND p.is_meta=0 ORDER BY r.timestamp DESC LIMIT 20`
      : "SELECT timestamp, text, stable_ref FROM messages WHERE role='user' ORDER BY timestamp DESC LIMIT 20",
  );
  const search = () => api.fts('failed', { limit: 20 });
  const sqlMs = warm(() => users.all());
  const ftsMs = warm(search);
  const chain = api.toolChain('penguin', 's4', 'call_0');
  assert.deepEqual(
    chain.map((r) => r.kind),
    ['tool_call', 'approval_decision', 'tool_call_output'],
  );
  assert.equal(users.all().length, 20);
  assert.equal(search().length, 20);
  const digest = createHash('sha256');
  const rows = db.prepare('SELECT stable_ref FROM records ORDER BY ingest_seq').all();
  assert.equal(rows.length, 5010);
  for (const { stable_ref } of rows) digest.update(stable_ref).update(api.resolve(stable_ref));
  const head = db.prepare('SELECT seq,digest FROM ingest_prefix ORDER BY seq DESC LIMIT 1').get();
  const proof = { digest: digest.digest('hex'), head, users: users.all(), hits: search(), chain };
  // A migration may free pages without shrinking the file. Never VACUUM the
  // comparison databases, so both space on disk and reusable space are visible.
  const freeBytes =
    db.prepare('PRAGMA freelist_count').get().freelist_count * db.prepare('PRAGMA page_size').get().page_size;
  return { proof, sqlMs, ftsMs, bytes: statSync(file).size, freeBytes };
}

try {
  const old = await runtime(process.argv[2] ? resolve(process.argv[2]) : buildBaseline());
  const current = await runtime(repo);
  writeHistory();
  const results = {};
  const builds = { old, current };
  for (let round = 0; round < 3; round++) {
    for (const name of round % 2 ? ['current', 'old'] : ['old', 'current']) {
      const file = join(work, name + round + '.sqlite');
      const result = (results[name] ??= { fresh: [], sync: [] });
      using db = new DatabaseSync(file);
      const sync = () => builds[name].importDirectory(db, traces);
      result.fresh.push(time(() => assert.equal(sync(), 5010)));
      result.sync.push(warm(() => assert.equal(sync(), 0)));
    }
  }
  const migrated = join(work, 'migrated.sqlite');
  copyFileSync(join(work, 'old2.sqlite'), migrated);
  const migrate = () => execFileSync(process.execPath, [current.cli, 'migrate', migrated], { stdio: 'pipe' });
  const migrationMs = time(migrate);
  const report = {};
  let expected;
  for (const name of ['old', 'current', 'migrated']) {
    const file = name === 'migrated' ? migrated : join(work, name + '2.sqlite');
    const { proof, ...stats } = inspect(file, builds[name] ?? current, name === 'old');
    expected ??= proof;
    assert.deepEqual(proof, expected);
    const timings = results[name];
    report[name] = timings
      ? { freshMs: median(timings.fresh), unchangedMs: median(timings.sync), ...stats }
      : { cliMigrationMs: Number(migrationMs.toFixed(3)), ...stats };
  }
  migrate();
  assert.deepEqual(inspect(migrated, current, false).proof, expected);
  console.log(
    JSON.stringify({ node: process.version, records: 5010, sha256: expected.digest, ...report }, null, 2),
  );
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
