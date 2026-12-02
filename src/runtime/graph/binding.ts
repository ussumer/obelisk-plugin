import { prefixSeed } from '../store/prefix.js';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { sources } from '../store/sources.js';
import { select } from '../types.js';

export const has = (db: DatabaseSync, table: string) =>
  !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table);

export interface Coverage {
  source: string;
  root: string | null;
  status: string;
  diagnostic: string | null;
}
interface Snapshot {
  sha256: string;
  H: number;
  phase: string;
  sources: Record<string, string>;
}

export function fileDigest(path: string) {
  const fd = openSync(path, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let length;
    while ((length = readSync(fd, buffer))) hash.update(buffer.subarray(0, length));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

// Hash the immutable ordered change log, including null refs on attribution events.
export function historyPrefix(
  db: DatabaseSync,
  through: number,
  expected?: unknown,
): { digest: string; extendTo: (end: number) => string } {
  if ((expected == null || String(expected).startsWith('chain1:')) && has(db, 'ingest_prefix')) {
    const lookup = db.prepare('SELECT digest FROM ingest_prefix WHERE seq=?');
    const at = (end: number) => {
      if (!end) return prefixSeed;
      const value = lookup.get(end)?.digest;
      if (typeof value !== 'string') throw Error('prefix_mismatch');
      return value;
    };
    return { digest: at(through), extendTo: at };
  }
  if (has(db, 'ingest_prefix') && typeof expected === 'string') {
    const previous =
      through === 0
        ? createHash('sha256').digest('hex')
        : db.prepare('SELECT legacy FROM ingest_prefix WHERE seq=?').get(through)?.legacy;
    if (typeof previous === 'string')
      return {
        digest: previous,
        extendTo: (end: number): string => historyPrefix(db, end).digest,
      };
  }
  const hash = createHash('sha256');
  const events = select<{ event: string }>(
    db,
    `SELECT json_array(seq,kind,stable_ref,source,session,project_path) AS event
    FROM ingest_changes WHERE seq>? AND seq<=? ORDER BY seq`,
  );
  function extend(after: number, end: number) {
    for (const row of events.iterate(after, end)) hash.update(row.event).update('\n');
  }
  extend(0, through);
  return {
    digest: hash.copy().digest('hex'),
    extendTo(end: number) {
      extend(through, end);
      return hash.digest('hex');
    },
  };
}

export function binding(
  db: DatabaseSync,
  path: string,
  project?: string,
  manifest?: string,
  pair?: { generation: string; phase: string; coverage: Coverage[] },
) {
  const bound = has(db, 'archive_space')
    ? db.prepare('SELECT * FROM archive_space WHERE singleton=1').get()
    : null;
  const workspace = project ?? bound?.workspace;
  if (typeof workspace !== 'string' || !workspace || (bound && bound.workspace !== workspace))
    throw new Error('Expected the bound workspace or an explicit project for a multi-project archive');
  if (!has(db, 'ingest_changes')) throw new Error('History needs explicit Stage 1 migration');
  const head = Number(db.prepare('SELECT coalesce(max(seq),0) AS h FROM ingest_changes').get()!.h);
  let generation = bound?.archive_generation;
  let snapshot: Snapshot | undefined;
  if (manifest) {
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete')
      throw new Error('Frozen manifest requires a checkpointed single-file DELETE-mode archive');
    const digest = fileDigest(path);
    const entries: Snapshot[] = JSON.parse(readFileSync(manifest, 'utf8')).snapshots;
    const matches = entries.filter((entry) => entry.sha256 === digest && entry.H === head);
    if (matches.length !== 1) throw new Error('Frozen archive digest/watermark does not match manifest');
    snapshot = matches[0];
    generation = 'sha256:' + digest;
  }
  if (pair) {
    if (generation && !pair.generation.startsWith('sha256:') && generation !== pair.generation)
      throw Error('Frozen history generation mismatch');
    generation = pair.generation;
  }
  if (typeof generation !== 'string' || !generation)
    throw new Error('History needs explicit migration or a frozen SHA-256 manifest');
  const scans =
    bound && has(db, 'workspace_scans')
      ? select<Coverage>(db, 'SELECT source,root,status,diagnostic FROM workspace_scans').all()
      : [];
  const coverage = sources.map((source) => {
    const archived = scans.find((row) => row.source === source);
    const status = snapshot?.sources[source] ?? archived?.status ?? 'unknown';
    const report: Coverage = {
      source,
      root: archived?.root ?? null,
      status,
      diagnostic: archived?.diagnostic ?? null,
    };
    if (bound && has(db, 'import_issues')) {
      const issue = db
        .prepare('SELECT root,message FROM import_issues WHERE source=? ORDER BY root,segment LIMIT 1')
        .get(source);
      if (issue)
        Object.assign(report, { status: 'read-failed', root: issue.root, diagnostic: issue.message });
    }
    return report;
  });
  return {
    workspace,
    bound: !!bound,
    generation,
    head,
    phase: pair?.phase ?? snapshot?.phase ?? null,
    coverage: pair?.coverage ?? coverage,
  };
}
