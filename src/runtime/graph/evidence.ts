import type { DatabaseSync } from 'node:sqlite';
import { evidenceReader, recordPositions } from '../store/evidence-reader.js';
import { select } from '../types.js';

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
  const position = recordPositions(history);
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
  const reader = evidenceReader(history, workspace, bound);
  const page = select<Change>(
    history,
    `SELECT seq,kind,source,session,stable_ref FROM ingest_changes
    WHERE seq>? AND seq<=? ORDER BY seq LIMIT 256`,
  );
  const affected = new Map<string, { last: Change; appends?: string[] }>();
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
          !reader.workflows?.matchesVersion(change.stable_ref, change.session))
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
      for (const row of reader.forSession(source, session, appends)) {
        absent.delete(row.stable_ref);
        insert.run(
          workspace,
          row.stable_ref,
          row.source,
          row.session,
          row.segment,
          row.speaker,
          row.event_time,
          row.ref_type,
          row.native_start,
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
