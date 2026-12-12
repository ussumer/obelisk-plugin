import type { DatabaseSync } from 'node:sqlite';
import { claude } from '../adapters/claude.js';
import { resolveRef } from '../archive.js';
import { eligibleRecords, visible } from '../primitives.js';
import { prepareRetrieval } from '../semantics.js';
import { sameDirectory, withinWorkspace } from '../store/scope.js';
import { select } from '../types.js';
import { has } from './binding.js';

interface Change {
  seq: number;
  kind: string;
  source: string;
  session: string;
  stable_ref: string | null;
}
// Existing v2 files have no native offset. Upgrade on an explicit write only,
// so replay of an old snapshot still uses the order recorded by its producer.
export function preparePositions(history: DatabaseSync, graph: DatabaseSync) {
  if (
    graph
      .prepare('PRAGMA table_info(evidence)')
      .all()
      .some((c) => c.name === 'native_start')
  )
    return;
  graph.exec('ALTER TABLE evidence ADD COLUMN native_start INTEGER');
  const position = history.prepare('SELECT start FROM records WHERE stable_ref=?');
  const save = graph.prepare('UPDATE evidence SET native_start=? WHERE stable_ref=?');
  for (const { stable_ref } of graph
    .prepare("SELECT stable_ref FROM evidence WHERE ref_type='record'")
    .all()) {
    const row = position.get(stable_ref);
    if (row) save.run(row.start, stable_ref);
  }
}
export function consume(
  history: DatabaseSync,
  graph: DatabaseSync,
  workspace: string,
  start: number,
  head: number,
  bound: boolean,
) {
  // Bound imports canonicalize a session's cwd. Shared archives retain distinct project roots.
  const belongs = (path: unknown) =>
    typeof path === 'string' && (bound ? withinWorkspace(path, workspace) : sameDirectory(path, workspace));
  const page = select<Change>(
    history,
    `SELECT seq,kind,source,session,stable_ref FROM ingest_changes
    WHERE seq>? AND seq<=? ORDER BY seq LIMIT 256`,
  );
  const affected = new Map<string, { last: Change; appends?: string[] }>();
  const workflows = has(history, 'workflow_refs');
  const version =
    workflows &&
    history.prepare(`SELECT session FROM workflow_refs
    JOIN workflow_versions USING(segment,sha256) WHERE stable_ref=?`);
  for (let cursor = start; cursor < head; ) {
    const changes = page.all(cursor, head);
    if (!changes.length) throw new Error('Missing ingest changes after ' + cursor);
    for (const change of changes) {
      if (!['record', 'session-attributed', 'active-segment', 'workflow-head'].includes(change.kind))
        throw new Error('Unknown ingest event ' + change.kind + ' at seq ' + change.seq);
      if (
        change.kind === 'workflow-head' &&
        (change.source !== 'claude' ||
          !change.stable_ref ||
          !version ||
          version.get(change.stable_ref)?.session !== change.session)
      )
        throw new Error('Invalid workflow reference at seq ' + change.seq);
      const key = JSON.stringify([change.source, change.session]);
      // Penguin has no cross-record mirror suppression or active-segment
      // rotation. Its ownership backfill has its own session-attributed event.
      const item = affected.get(key) ?? { last: change, appends: [] as string[] };
      item.last = change;
      if (start && change.source === 'penguin' && change.kind === 'record' && change.stable_ref)
        item.appends?.push(change.stable_ref);
      else item.appends = undefined;
      affected.set(key, item);
      cursor = change.seq;
    }
  }
  if (!affected.size) return [];
  const eligible = `SELECT source,session,segment,start,stable_ref,speaker,timestamp,project_path,unchecked_raw
    FROM ${eligibleRecords(prepareRetrieval(history))} WHERE source=? AND session=? AND stable_ref IS NOT NULL`;
  const rows = history.prepare(eligible);
  const added = history.prepare(eligible + ' AND stable_ref IN (SELECT value FROM json_each(?))');
  const heads =
    workflows &&
    history.prepare(`SELECT w.segment,w.timestamp,w.session,f.stable_ref,s.project_path
    FROM workflow_runs w JOIN workflow_refs f USING(segment,sha256)
    JOIN sessions s ON s.source='claude' AND s.id=w.session WHERE w.session=?`);
  const owners = history.prepare('SELECT DISTINCT project_path FROM records WHERE source=? AND session=?');
  const parentPaths = history.prepare(`SELECT DISTINCT json_extract(CAST(raw AS TEXT),'$.cwd') AS cwd
    FROM records WHERE source='claude' AND session=? AND segment=? AND json_type(CAST(raw AS TEXT),'$.cwd')='text'`);
  const previous = graph.prepare('SELECT stable_ref FROM evidence WHERE source=? AND session=?');
  const remove = graph.prepare('DELETE FROM evidence WHERE stable_ref=?');
  const insert =
    graph.prepare(`INSERT INTO evidence(workspace,stable_ref,source,session,segment,speaker,event_time,ref_type,native_start)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(stable_ref) DO UPDATE SET
    speaker=excluded.speaker,event_time=excluded.event_time,native_start=excluded.native_start
    WHERE speaker IS NOT excluded.speaker OR event_time IS NOT excluded.event_time
      OR native_start IS NOT excluded.native_start`);
  const withdrawn: string[] = [];
  for (const {
    last: { seq, source, session },
    appends,
  } of affected.values()) {
    try {
      // Re-evaluate the session's visibility (including late mirrors), but
      // write only its delta. Unchanged evidence must keep its identity.
      const absent = new Set(appends ? [] : previous.all(source, session).map((r) => String(r.stable_ref)));
      const candidates = appends
        ? added.iterate(source, session, JSON.stringify(appends))
        : rows.iterate(source, session);
      for (const row of candidates) {
        if (!belongs(row.project_path) || !visible(row)) continue;
        absent.delete(String(row.stable_ref));
        insert.run(
          workspace,
          row.stable_ref,
          source,
          session,
          row.segment,
          row.speaker ?? 'unknown',
          row.timestamp,
          'record',
          row.start,
        );
      }
      // A session ID alone cannot attribute a sidecar in an ambiguous shared archive.
      const allowed =
        source === 'claude' && heads && owners.all(source, session).every((r) => belongs(r.project_path));
      for (const row of allowed && heads ? heads.iterate(session) : []) {
        if (!belongs(row.project_path)) continue;
        const parent = claude.ownerFile!(String(row.segment));
        const proof = parentPaths.all(session, parent);
        if (!proof.length || proof.some((r) => !belongs(r.cwd))) continue;
        resolveRef(history, String(row.stable_ref)); // Verify this exact version's bytes and digest.
        absent.delete(String(row.stable_ref));
        const time = Date.parse(String(row.timestamp));
        insert.run(
          workspace,
          row.stable_ref,
          source,
          session,
          row.segment,
          'system',
          Number.isFinite(time) ? new Date(time).toISOString() : null,
          'workflow',
          null,
        );
      }
      for (const ref of absent) {
        remove.run(ref);
        withdrawn.push(ref);
      }
    } catch (cause) {
      throw new Error(`Cannot project ${source}/${session} (last change seq ${seq})`, { cause });
    }
  }
  return withdrawn;
}
