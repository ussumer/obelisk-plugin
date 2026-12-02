import { DatabaseSync } from 'node:sqlite';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { openHistory } from '../store/database.js';
import { workspaceDatabase } from '../store/project.js';
import { binding, has, historyPrefix } from './binding.js';
import { clearExtraction, extract, validatorVersion } from './extraction.js';
import { fathompeak, type Extractor } from './extractor.js';
import { consume } from './evidence.js';

const buildId = 'stage1-logical-evidence-v1';
const schema = `
  CREATE TABLE graph_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),workspace TEXT NOT NULL,
    archive_generation TEXT NOT NULL, schema_version INTEGER NOT NULL,build_id TEXT NOT NULL,processed_seq INTEGER NOT NULL,phase TEXT,processed_prefix TEXT NOT NULL);
  CREATE TABLE evidence(workspace TEXT NOT NULL,stable_ref TEXT PRIMARY KEY,source TEXT NOT NULL,
    session TEXT NOT NULL,segment TEXT NOT NULL,speaker TEXT NOT NULL,event_time TEXT,ref_type TEXT NOT NULL);
  CREATE INDEX evidence_time ON evidence(workspace,event_time);
  CREATE INDEX evidence_session ON evidence(source,session);
  CREATE TABLE scan_coverage(source TEXT PRIMARY KEY,root TEXT,status TEXT NOT NULL,diagnostic TEXT);`;

function instant(value?: string) {
  if (!value) return null;
  if (!/^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/i.test(value) || !Number.isFinite(Date.parse(value)))
    throw new Error('Expected a UTC date or a timestamp with timezone');
  return new Date(value).toISOString();
}

export async function graphMain(command: string, args: string[], adapter: Extractor = fathompeak) {
  if (!['build', 'refresh', 'status', 'extract'].includes(command))
    throw new Error('Expected graph build|refresh|status|extract');
  const flags = new Map<string, string>();
  const valid = [
    '--history',
    '--graph',
    '--workspace',
    '--manifest',
    '--after',
    '--before',
    '--bucket',
    '--max-calls',
  ];
  for (let i = 0; i < args.length; i += 2) {
    if (!valid.includes(args[i]) || !args[i + 1] || flags.has(args[i]))
      throw new Error('Invalid graph option: ' + args[i]);
    flags.set(args[i], args[i + 1]);
  }
  const historyFile = realpathSync(flags.get('--history') ?? workspaceDatabase(realpathSync(process.cwd())));
  const graphFile = resolve(flags.get('--graph') ?? join(dirname(historyFile), 'graph.sqlite'));
  const original = statSync(historyFile, { bigint: true });
  const target = statSync(graphFile, { bigint: true, throwIfNoEntry: false });
  const canonicalGraph = target
    ? realpathSync(graphFile)
    : join(realpathSync(dirname(graphFile)), basename(graphFile));
  const sidecars = ['', '-wal', '-shm', '-journal'];
  if (
    sidecars.some(
      (suffix) => canonicalGraph === historyFile + suffix || historyFile === canonicalGraph + suffix,
    ) ||
    (target && original.dev === target.dev && original.ino === target.ino)
  )
    throw new Error('Graph must be separate from history and its SQLite sidecars');
  const after = instant(flags.get('--after')),
    before = instant(flags.get('--before'));
  if (after && before && after >= before) throw new Error('Expected after < before');
  const bucket = flags.get('--bucket') ?? 'day';
  const formats = new Map([
    ['day', '%Y-%m-%d'],
    ['week', '%G-W%V'],
    ['month', '%Y-%m'],
  ]);
  const format = formats.get(bucket);
  if (!format) throw new Error('Expected day|week|month');
  const maxCalls = Number(flags.get('--max-calls'));
  if (command === 'extract' && (!flags.has('--max-calls') || !Number.isSafeInteger(maxCalls) || maxCalls < 0))
    throw new Error('graph extract requires --max-calls N');
  const writing = command !== 'status';
  if (!target && command === 'refresh') throw new Error('Missing graph: run graph build');
  const graph =
    target || writing ? new DatabaseSync(graphFile, { readOnly: !writing, timeout: 10000 }) : null;
  try {
    // Serialize writers *before* acquiring H. A delayed writer must see the winner's commit.
    graph?.exec(writing ? 'BEGIN IMMEDIATE' : 'BEGIN');
    if (!writing) graph?.prepare('SELECT count(*) FROM sqlite_master').get();
    const history = openHistory(historyFile, 'read');
    try {
      history.exec('BEGIN');
      const selected =
        flags.get('--workspace') ?? (flags.has('--history') ? undefined : realpathSync(process.cwd()));
      const raw = binding(history, historyFile, selected, flags.get('--manifest'));
      if (!graph) {
        console.log(
          JSON.stringify({
            status: 'missing',
            workspace: raw.workspace,
            archive_generation: raw.generation,
            head: raw.head,
          }),
        );
        return;
      }
      if (!has(graph, 'graph_state')) {
        if (command !== 'build' || graph.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get())
          throw new Error('Not an initialized Graph View database');
        graph.exec(schema);
      }
      const state = graph.prepare('SELECT * FROM graph_state WHERE singleton=1').get();
      if (state?.schema_version === 1 && command === 'build') {
        graph.exec('ALTER TABLE graph_state ADD COLUMN processed_prefix TEXT');
      } else if (state && state.schema_version !== 2) {
        throw new Error('Unsupported graph schema: rebuild a v1 graph with graph build');
      }
      const matches =
        state &&
        state.workspace === raw.workspace &&
        state.archive_generation === raw.generation &&
        state.build_id === buildId;
      if (matches && Number(state.processed_seq) > raw.head)
        throw new Error('Refusing to rewind this graph to an older watermark of the same archive');
      if (!matches && command !== 'build')
        throw new Error('Graph binding, build or watermark mismatch: run graph build');
      const start = command === 'build' ? 0 : Number(state!.processed_seq);
      const prefix = historyPrefix(history, start);
      if (command !== 'build' && prefix.digest !== state!.processed_prefix)
        throw new Error('History prefix mismatch at seq ' + start + ': run graph build');
      const saved = () =>
        graph.prepare('SELECT source,root,status,diagnostic FROM scan_coverage ORDER BY source').all();
      const coverage = raw.coverage.sort((a, b) => a.source.localeCompare(b.source));
      const checkFile = () => {
        const now = statSync(historyFile, { bigint: true });
        if (now.ino !== original.ino || now.dev !== original.dev)
          throw new Error('History replaced during graph operation');
      };
      if (command === 'extract') {
        if (start !== raw.head || JSON.stringify(coverage) !== JSON.stringify(saved()))
          throw new Error('Refresh graph evidence before extraction');
        const result = await extract(history, graph, adapter, maxCalls, checkFile);
        checkFile();
        graph.exec('COMMIT');
        console.log(JSON.stringify(result));
        return;
      }
      if (writing) {
        if (has(graph, 'extraction_state')) {
          const diverged =
            command === 'build' &&
            (!matches ||
              historyPrefix(history, Number(state!.processed_seq)).digest !== state!.processed_prefix);
          if (diverged) clearExtraction(graph, true);
        }
        if (command === 'build') graph.exec('DELETE FROM evidence; DELETE FROM scan_coverage');
        consume(history, graph, raw.workspace, start, raw.head, raw.bound);
        if (
          has(graph, 'extraction_state') &&
          graph
            .prepare(
              `SELECT 1 FROM
          (SELECT stable_ref FROM support UNION ALL SELECT stable_ref FROM mention) s
          WHERE NOT EXISTS(SELECT 1 FROM evidence e WHERE e.stable_ref=s.stable_ref) LIMIT 1`,
            )
            .get()
        )
          clearExtraction(graph, false);
        const put = graph.prepare(
          'INSERT OR REPLACE INTO scan_coverage(source,root,status,diagnostic) VALUES(?,?,?,?)',
        );
        if (JSON.stringify(coverage) !== JSON.stringify(saved()))
          for (const row of coverage) put.run(row.source, row.root, row.status, row.diagnostic);
        if (!matches || start !== raw.head || command === 'build')
          graph
            .prepare(
              `INSERT OR REPLACE INTO graph_state(singleton,workspace,archive_generation,schema_version,build_id,processed_seq,phase,processed_prefix)
            VALUES(1,?,?,2,?,?,?,?)`,
            )
            .run(raw.workspace, raw.generation, buildId, raw.head, raw.phase, prefix.extendTo(raw.head));
      }
      const processed = writing ? raw.head : start;
      const stored = saved();
      const coverageLagging = JSON.stringify(coverage) !== JSON.stringify(stored);
      const lag = processed !== raw.head || coverageLagging;
      const where = ['workspace=?', 'event_time IS NOT NULL'];
      const params = [raw.workspace];
      if (after) {
        where.push('event_time>=?');
        params.push(after);
      }
      if (before) {
        where.push('event_time<?');
        params.push(before);
      }
      const buckets = graph
        .prepare(
          `SELECT strftime(?,event_time) AS bucket,count(*) AS count
        FROM evidence WHERE ${where.join(' AND ')} GROUP BY 1 ORDER BY 1`,
        )
        .all(format, ...params);
      const counts = graph
        .prepare(
          `SELECT source,count(*) AS evidence_count,
        count(*) FILTER(WHERE event_time IS NULL) AS unknown_time FROM evidence GROUP BY source`,
        )
        .all();
      const extraction =
        has(graph, 'extraction_state') &&
        graph.prepare('SELECT * FROM extraction_state WHERE singleton=1').get();
      const report = {
        status: lag ? 'lagging' : 'current',
        workspace: raw.workspace,
        archive_generation: raw.generation,
        build_id: buildId,
        processed_seq: processed,
        head: raw.head,
        coverage_lagging: coverageLagging,
        extraction: extraction
          ? {
              recipe: extraction.recipe,
              H: extraction.H,
              ...(extraction.validator === validatorVersion ? {} : { status: 'requires-revalidation' }),
            }
          : null,
        phase: writing ? raw.phase : state?.phase,
        coverage: stored.map((row) => ({
          ...row,
          evidence_count: counts.find((c) => c.source === row.source)?.evidence_count ?? 0,
        })),
        after,
        before,
        bucket,
        buckets,
        unknown_time: counts.reduce((sum, c) => sum + Number(c.unknown_time), 0),
      };
      checkFile();
      graph.exec('COMMIT');
      console.log(JSON.stringify(report));
    } finally {
      history.close();
    }
  } finally {
    graph?.close(); // Open write transaction rolls back on every failure.
  }
}
