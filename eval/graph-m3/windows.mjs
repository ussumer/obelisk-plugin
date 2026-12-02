// Offline native-import workload. No graph or archive tables are seeded by SQL.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { graphMain } from '../../skills/history-research/scripts/graph/cli.js';

const root = mkdtempSync(join(tmpdir(), 'crystal-window-')),
  work = join(root, 'work');
const env = { ...process.env, OBELISK_DATA_HOME: join(root, 'data') },
  fmt = (x) => JSON.stringify(x) + '\n';
try {
  mkdirSync(work);
  for (const source of ['PENGUIN', 'DSH', 'CLAUDE', 'CODEX']) {
    env['OBELISK_' + source + '_ROOT'] = join(root, source);
    mkdirSync(join(root, source));
  }
  const date = (i) => new Date(Date.UTC(2026, 8, 1 + (i % 91))).toISOString();
  for (const session of ['choice', 'compile', 'wire', 'notes']) {
    let body = fmt({ type: 'session_meta', payload: { session_id: session, workspace: work } });
    for (let i = 0; i < (session === 'notes' ? 20000 : 120); i++) {
      const topic = 'project-' + i;
      function row(payload) {
        body += fmt({ type: 'model_msg', timestamp: date(i), payload });
      }
      if (session === 'notes') row({ type: 'message', role: 'assistant', text: 'Progress note ' + i + '.' });
      else if (session === 'choice')
        row({ type: 'message', role: 'user', text: 'Keep bundle for ' + topic + '.' });
      else {
        row({
          type: 'tool_call',
          name: 'exec_command',
          tool_call_id: String(i),
          arguments: {
            cmd:
              session === 'compile'
                ? 'tsc --noEmit -p ' + topic + '/config.json'
                : 'node --test ' + topic + '/test.mjs',
          },
        });
        row({
          type: 'tool_call_output',
          tool_call_id: String(i),
          output: session + ' verified bundle for ' + topic + '.',
        });
      }
    }
    writeFileSync(join(root, 'PENGUIN', session + '.jsonl'), body);
  }
  const q = join(root, 'q.mjs');
  writeFileSync(q, 'export default ({sql})=>sql("select max(seq) from ingest_changes")');
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../../skills/history-research/scripts/query.mjs', import.meta.url)), q],
    { cwd: work, env },
  );
  const data = join(env.OBELISK_DATA_HOME, 'projects', createHash('sha256').update(work).digest('hex'));
  const args = ['--history', join(data, 'history.sqlite'), '--graph', join(data, 'graph.sqlite')];
  const adapter = {
    recipe: 'm3-window-offline',
    async run(p) {
      return {
        model: 'fixture',
        usage: {},
        raw: JSON.stringify({
          claims: p.evidence
            .filter((u) => u.text.includes('bundle'))
            .map((u, i) => ({
              id: 'c' + i,
              e: u.e,
              quote: u.text,
              anchor: 'bundle',
              topic: u.text.match(/project-\d+/)[0],
              authority: u.speaker === 'user' ? 'user_decision' : 'tool_fact',
              stance: u.speaker === 'user' ? 'adopted' : 'observed',
            })),
          entities: [],
          relations: [],
          dependencies: [],
        }),
      };
    },
  };
  const capture = async (cmd, more = []) => {
    const output = console.log;
    let r;
    try {
      console.log = (s) => {
        r = JSON.parse(s);
      };
      await graphMain(cmd, [...more, ...args], adapter);
      return r;
    } finally {
      console.log = output;
    }
  };
  await capture('build');
  await capture('extract', ['--max-calls', '10000']);
  const first = await capture('crystal', ['sync']);
  const db = new DatabaseSync(args[3], { readOnly: true });
  const counts = Object.fromEntries(
    ['evidence', 'claim_version', 'crystal_version'].map((t) => [
      t,
      db.prepare('SELECT count(*) n FROM ' + t).get().n,
    ]),
  );
  const plans = Object.fromEntries(
    ['evidence', 'claim_version', 'crystal_version'].map((t) => {
      const scope =
        t === 'evidence'
          ? 'workspace=? AND '
          : t === 'crystal_version'
            ? "id IN (SELECT current_id FROM crystal_basis) AND status IN ('confirmed','unreviewed') AND "
            : '';
      const sql =
        'SELECT strftime(?,event_time),count(*) FROM ' +
        t +
        ' WHERE ' +
        scope +
        'event_time>=? AND event_time<? GROUP BY 1 ORDER BY 1';
      return [
        t,
        db
          .prepare('EXPLAIN QUERY PLAN ' + sql)
          .all('%G-W%V', ...(t === 'evidence' ? [work] : []), '2026-10-01', '2026-11-01')
          .map((x) => x.detail),
      ];
    }),
  );
  db.close();
  const windows = {};
  for (const bucket of ['day', 'week', 'month']) {
    const opts = ['--after', '2026-10-01', '--before', '2026-11-01', '--bucket', bucket];
    await capture('status', opts);
    const times = [];
    for (let i = 0; i < 30; i++) {
      const t = performance.now();
      await capture('status', opts);
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    windows[bucket] = { p50_ms: times[14], p95_ms: times[28] };
  }
  console.log(
    JSON.stringify(
      { node: process.version, counts, initial_touched: first.touched.length, plans, windows, samples: 30 },
      null,
      2,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
