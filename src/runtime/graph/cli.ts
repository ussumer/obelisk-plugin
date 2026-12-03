import { freeze, frozenPair } from './freeze.js';
import {
  synthesizeCrystals,
  currentSourceRules,
  inspectCrystals,
  reevaluateCrystal,
  reconcileCrystals,
  invalidateCrystals,
  reviewCrystal,
} from './crystals.js';
import { DatabaseSync } from 'node:sqlite';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { openHistory } from '../store/database.js';
import { workspaceDatabase } from '../store/project.js';
import { binding, has, historyPrefix } from './binding.js';
import { clearExtraction, extract, validatorVersion } from './extraction.js';
import { configuredExtractor, type Extractor } from './extractor.js';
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

export async function graphMain(command: string, args: string[], adapter: Extractor = configuredExtractor) {
  if (command === 'crystal') {
    command = 'crystal-' + (args[0] ?? 'list');
    args = args.slice(1);
  }
  const crystalWrite = [
    'crystal-synthesize',
    'crystal-sync',
    'crystal-confirm',
    'crystal-dismiss',
    'crystal-reevaluate',
  ].includes(command);
  const crystalRead = command === 'crystal-list' || command === 'crystal-show';
  if (
    !crystalRead &&
    !crystalWrite &&
    command !== 'freeze' &&
    !['build', 'refresh', 'status', 'extract'].includes(command)
  )
    throw new Error(
      'Expected graph build|refresh|status|extract|freeze or crystal sync|list|show|confirm|dismiss|reevaluate',
    );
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
    '--id',
    '--text',
    '--include',
    '--out',
    '--phase',
    '--snapshot',
  ];
  for (let i = 0; i < args.length; i += 2) {
    if (!valid.includes(args[i]) || !args[i + 1] || flags.has(args[i]))
      throw new Error('Invalid graph option: ' + args[i]);
    flags.set(args[i], args[i + 1]);
  }
  const scopedOptions: Record<string, string[]> = {
    '--id': ['crystal-show', 'crystal-confirm', 'crystal-dismiss', 'crystal-reevaluate'],
    '--text': ['crystal-confirm', 'crystal-dismiss'],
    '--include': ['crystal-list'],
    '--out': ['freeze'],
    '--phase': ['freeze'],
  };
  for (const [key, commands] of Object.entries(scopedOptions)) {
    if (flags.has(key) && !commands.includes(command)) throw Error('Invalid ' + key + ' for ' + command);
  }
  if (flags.has('--include') && flags.get('--include') !== 'all') throw Error('Expected --include all');
  const directory = flags.get('--snapshot');
  if (
    directory &&
    (!(command === 'status' || crystalRead) ||
      ['--history', '--graph', '--workspace', '--manifest'].some((k) => flags.has(k)))
  )
    throw Error('Use the frozen pair alone for read-only commands');
  const pair = directory ? frozenPair(directory) : undefined;
  const historyFile = realpathSync(
    (directory ? join(directory, 'history.sqlite') : undefined) ??
      flags.get('--history') ??
      workspaceDatabase(realpathSync(process.cwd())),
  );
  const graphFile = resolve(
    (directory ? join(directory, 'graph.sqlite') : undefined) ??
      flags.get('--graph') ??
      join(dirname(historyFile), 'graph.sqlite'),
  );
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
  if (
    (command === 'extract' || command === 'crystal-synthesize') &&
    (!flags.has('--max-calls') || !Number.isSafeInteger(maxCalls) || maxCalls < 0)
  )
    throw new Error('graph extract requires --max-calls N');
  const writing = ['refresh', 'build', 'extract'].includes(command) || crystalWrite;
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
        pair?.workspace ??
        flags.get('--workspace') ??
        (flags.has('--history') ? undefined : realpathSync(process.cwd()));
      const raw = binding(history, historyFile, selected, flags.get('--manifest'), pair);
      if (!graph) {
        if (command !== 'status') throw Error('Missing graph: run graph build');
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
      const frozen = has(graph, 'frozen_phase') && graph.prepare('SELECT * FROM frozen_phase').get();
      if (frozen && writing) throw Error('Frozen graph is read-only');
      if (
        pair &&
        (!frozen || pair.phase !== frozen.phase || pair.H !== frozen.H || pair.recipe !== frozen.recipe)
      )
        throw Error('Frozen phase does not match graph');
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
      const prefix = historyPrefix(history, start, command === 'build' ? undefined : state!.processed_prefix);
      if (command !== 'build' && prefix.digest !== state!.processed_prefix)
        throw new Error('History prefix mismatch at seq ' + start + ': run graph build');
      const saved = () =>
        graph.prepare('SELECT source,root,status,diagnostic FROM scan_coverage ORDER BY source').all();
      const coverage = raw.coverage.sort((a, b) => a.source.localeCompare(b.source));
      const checkFile = () => {
        if (pair && directory && JSON.stringify(frozenPair(directory)) !== JSON.stringify(pair))
          throw Error('Frozen phase changed during query');
        const now = statSync(historyFile, { bigint: true });
        if (now.ino !== original.ino || now.dev !== original.dev)
          throw new Error('History replaced during graph operation');
      };
      if (
        pair &&
        (raw.head !== pair.H ||
          state?.processed_prefix !== pair.prefix ||
          (pair.crystal_identity !== undefined &&
            graph.prepare('SELECT identity FROM crystal_watermark').get()?.identity !==
              pair.crystal_identity) ||
          graph.prepare('SELECT recipe FROM extraction_state').get()?.recipe !== pair.recipe)
      )
        throw Error('Frozen graph watermark or recipe mismatch');
      const current = start === raw.head && JSON.stringify(coverage) === JSON.stringify(saved());
      const graphIdentity = statSync(graphFile, { bigint: true });
      const recheck = () => {
        checkFile();
        const file = statSync(graphFile, { bigint: true });
        if (file.ino !== graphIdentity.ino || file.dev !== graphIdentity.dev)
          throw Error('Graph replaced during extraction');
        const fresh = binding(history, historyFile, selected, flags.get('--manifest'), pair);
        if (
          fresh.workspace !== raw.workspace ||
          fresh.generation !== raw.generation ||
          fresh.head !== raw.head ||
          historyPrefix(history, start, state!.processed_prefix).digest !== prefix.digest
        )
          throw Error('History snapshot changed during extraction');
      };
      if (crystalRead || crystalWrite || command === 'freeze') {
        const id = flags.get('--id');
        let result: unknown;
        if (crystalRead) {
          if (!pair && has(graph, 'crystal_watermark') && !currentSourceRules(graph))
            throw Error('Source rule upgrade requires graph crystal sync');
          if (!current) throw Error('Refresh graph evidence before inspecting crystals');
          if (command === 'crystal-show' && !id) throw Error('Expected --id');
          result = inspectCrystals(graph, id, flags.get('--include') === 'all', after, before);
        } else {
          if (
            !current ||
            !has(graph, 'extraction_state') ||
            !graph
              .prepare('SELECT 1 FROM extraction_state WHERE H=? AND prefix=? AND validator=?')
              .get(raw.head, state!.processed_prefix, validatorVersion)
          )
            throw Error('Current graph evidence and M2 extraction required');
          if (command === 'freeze') {
            const out = flags.get('--out'),
              phase = flags.get('--phase');
            if (
              !out ||
              !phase ||
              !currentSourceRules(graph) ||
              !graph
                .prepare(
                  'SELECT 1 FROM crystal_watermark w JOIN extraction_state x ON w.H=x.H AND w.recipe=x.recipe',
                )
                .get()
            )
              throw Error('Sync crystals and specify --out and --phase');
            result = await freeze(
              out,
              history,
              graph,
              {
                phase,
                workspace: raw.workspace,
                generation: raw.generation,
                H: raw.head,
                prefix: String(state!.processed_prefix),
                recipe: String(graph.prepare('SELECT recipe FROM extraction_state').get()!.recipe),
                crystal_identity: String(
                  graph.prepare('SELECT identity FROM crystal_watermark').get()!.identity,
                ),
                coverage,
              },
              checkFile,
            );
          } else {
            const sync = reconcileCrystals(history, graph, raw.head);
            if (command === 'crystal-synthesize')
              result = await synthesizeCrystals(history, graph, raw.head, maxCalls, recheck);
            else if (command === 'crystal-sync') result = sync;
            else if (!id) throw Error('Expected --id');
            else if (command === 'crystal-reevaluate') result = reevaluateCrystal(graph, id, raw.head);
            else result = reviewCrystal(graph, id, command.slice(8), flags.get('--text'), raw.head);
          }
        }
        checkFile();
        graph.exec('COMMIT');
        console.log(JSON.stringify(result));
        return;
      }
      if (command === 'extract') {
        if (start !== raw.head || JSON.stringify(coverage) !== JSON.stringify(saved()))
          throw new Error('Refresh graph evidence before extraction');
        const result = await extract(history, graph, adapter, maxCalls, recheck);
        const crystals = has(graph, 'crystal_basis')
          ? reconcileCrystals(history, graph, raw.head)
          : undefined;
        checkFile();
        graph.exec('COMMIT');
        console.log(JSON.stringify({ ...result, crystals }));
        return;
      }
      if (writing) {
        if (has(graph, 'extraction_state')) {
          const diverged =
            command === 'build' &&
            (!matches ||
              historyPrefix(history, Number(state!.processed_seq), state!.processed_prefix).digest !==
                state!.processed_prefix);
          if (diverged) {
            clearExtraction(graph, true);
            for (const table of [
              'crystal_watermark',
              'crystal_basis',
              'crystal_ref',
              'crystal_version',
              'crystal_member',
              'crystal_review',
            ])
              if (has(graph, table)) graph.exec('DELETE FROM ' + table);
          }
        }
        if (command === 'build') graph.exec('DELETE FROM evidence; DELETE FROM scan_coverage');
        const oldRefs = consume(history, graph, raw.workspace, start, raw.head, raw.bound);
        invalidateCrystals(graph, raw.head, command === 'build' ? undefined : oldRefs);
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
        count(*) FILTER(WHERE event_time IS NULL) AS unknown_time FROM evidence WHERE workspace=? GROUP BY source`,
        )
        .all(raw.workspace);
      const extraction =
        has(graph, 'extraction_state') &&
        graph.prepare('SELECT * FROM extraction_state WHERE singleton=1').get();
      const temporal = (table: 'claim_version' | 'crystal_version') => {
        if (!has(graph, table)) return { buckets: [], unknown_time: 0 };
        const current =
          table === 'crystal_version'
            ? "id IN (SELECT current_id FROM crystal_basis) AND status IN ('confirmed','unreviewed')"
            : '1';
        const window = [
          'event_time IS NOT NULL',
          ...(after ? ['event_time>=?'] : []),
          ...(before ? ['event_time<?'] : []),
        ].join(' AND ');
        return {
          buckets: graph
            .prepare(
              'SELECT strftime(?,event_time) AS bucket,count(*) AS count FROM ' +
                table +
                ' WHERE ' +
                current +
                ' AND ' +
                window +
                ' GROUP BY 1 ORDER BY 1',
            )
            .all(format, ...params.slice(1)),
          unknown_time: graph
            .prepare('SELECT count(*) AS n FROM ' + table + ' WHERE ' + current + ' AND event_time IS NULL')
            .get()!.n,
        };
      };
      const crystalState =
        has(graph, 'crystal_watermark') && graph.prepare('SELECT H,recipe FROM crystal_watermark').get();
      const report = {
        crystal_state: crystalState
          ? {
              ...crystalState,
              current:
                (!!pair || currentSourceRules(graph)) &&
                !!extraction &&
                extraction.H === raw.head &&
                crystalState.H === raw.head &&
                crystalState.recipe === extraction.recipe,
            }
          : null,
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
        phase: pair?.phase ?? (writing ? raw.phase : state?.phase),
        coverage: stored.map((row) => ({
          ...row,
          evidence_count: counts.find((c) => c.source === row.source)?.evidence_count ?? 0,
        })),
        after,
        before,
        bucket,
        buckets,
        claims: temporal('claim_version'),
        crystals: temporal('crystal_version'),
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
