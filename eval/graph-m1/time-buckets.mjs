// Reproduce the M1 time-window measurement on a disposable local archive.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'graph-window-')),
  work = join(root, 'work');
const cli = fileURLToPath(new URL('../../trace.mjs', import.meta.url));
const skill = fileURLToPath(new URL('../../skills/history-research/scripts/query.mjs', import.meta.url));
const env = { ...process.env, OBELISK_DATA_HOME: join(root, 'data') };
const archive = join(root, 'data', 'projects', createHash('sha256').update(work).digest('hex'));
const run = (...args) =>
  execFileSync(process.execPath, args, { env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
try {
  mkdirSync(work);
  for (const source of ['CLAUDE', 'PENGUIN', 'CODEX', 'DSH'])
    env['OBELISK_' + source + '_ROOT'] = join(root, source);
  mkdirSync(env.OBELISK_PENGUIN_ROOT);
  const rows = [{ type: 'session_meta', payload: { session_id: 'bench', workspace: work } }];
  for (let i = 0; i < 32000; i++)
    rows.push({
      type: 'model_msg',
      timestamp: new Date(Date.UTC(2026, 0, 1) + i * 900000).toISOString(),
      payload: { type: 'message', role: 'user', text: 'timed observation ' + i },
    });
  writeFileSync(
    join(env.OBELISK_PENGUIN_ROOT, 'bench.jsonl'),
    rows.map((r) => JSON.stringify(r) + '\n').join(''),
  );
  const script = join(root, 'count.mjs');
  writeFileSync(script, 'export default ({sql})=>sql("SELECT max(seq) AS h FROM ingest_changes")');
  assert.equal(JSON.parse(run(skill, script))[0].h, 32001);
  const start = performance.now();
  run(cli, 'graph', 'build');
  const build_ms = performance.now() - start;
  const graph = join(archive, 'graph.sqlite');
  const db = new DatabaseSync(graph, { readOnly: true });
  try {
    const after = '2026-02-01T00:00:00.000Z',
      before = '2026-03-01T00:00:00.000Z';
    const sql =
      'SELECT strftime(?,event_time) AS bucket,count(*) AS count FROM evidence WHERE workspace=? AND event_time IS NOT NULL AND event_time>=? AND event_time<? GROUP BY 1 ORDER BY 1';
    const args = ['%Y-%m-%d', work, after, before];
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
    const query = db.prepare(sql);
    function sample(n, fn) {
      fn(); // Prime this consumer; exclude the warm-up.
      const times = [];
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        const buckets = fn();
        times.push(performance.now() - t);
        assert.equal(buckets.length, 28);
        assert.equal(
          buckets.reduce((sum, r) => sum + r.count, 0),
          2688,
        );
      }
      times.sort((a, b) => a - b);
      return { n, p50_ms: times[Math.ceil(n * 0.5) - 1], p95_ms: times[Math.ceil(n * 0.95) - 1] };
    }
    const bucket_sql = sample(100, () => query.all(...args));
    const cli_status = sample(
      20,
      () => JSON.parse(run(cli, 'graph', 'status', '--after', after, '--before', before)).buckets,
    );
    console.log(
      JSON.stringify(
        {
          node: process.version,
          cpu: cpus()[0].model,
          rows: 32001,
          build_ms,
          history_bytes: statSync(join(archive, 'history.sqlite')).size,
          graph_bytes: statSync(graph).size,
          plan,
          bucket_sql,
          cli_status,
        },
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
