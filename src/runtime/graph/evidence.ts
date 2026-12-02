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
  const affected = new Map<string, Change>();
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
      affected.set(JSON.stringify([change.source, change.session]), change);
      cursor = change.seq;
    }
  }
  if (!affected.size) return [];
  const rows =
    history.prepare(`SELECT source,session,segment,stable_ref,speaker,timestamp,project_path,unchecked_raw
    FROM ${eligibleRecords(prepareRetrieval(history))} WHERE source=? AND session=? AND stable_ref IS NOT NULL`);
  const heads =
    workflows &&
    history.prepare(`SELECT w.segment,w.timestamp,w.session,f.stable_ref,s.project_path
    FROM workflow_runs w JOIN workflow_refs f USING(segment,sha256)
    JOIN sessions s ON s.source='claude' AND s.id=w.session WHERE w.session=?`);
  const owners = history.prepare('SELECT DISTINCT project_path FROM records WHERE source=? AND session=?');
  const parentPaths = history.prepare(`SELECT DISTINCT json_extract(CAST(raw AS TEXT),'$.cwd') AS cwd
    FROM records WHERE source='claude' AND session=? AND segment=? AND json_type(CAST(raw AS TEXT),'$.cwd')='text'`);
  const remove = graph.prepare('DELETE FROM evidence WHERE source=? AND session=?');
  const insert =
    graph.prepare(`INSERT INTO evidence(workspace,stable_ref,source,session,segment,speaker,event_time,ref_type)
    VALUES(?,?,?,?,?,?,?,?)`);
  const priorRefs = new Set<string>();
  const referenced =
    has(graph, 'crystal_ref') &&
    graph.prepare(
      'SELECT DISTINCT e.stable_ref FROM evidence e JOIN crystal_ref r USING(stable_ref) WHERE e.source=? AND e.session=?',
    );
  for (const { seq, source, session } of affected.values()) {
    try {
      if (referenced)
        for (const r of referenced.iterate(source, session)) priorRefs.add(String(r.stable_ref));
      remove.run(source, session);
      for (const row of rows.iterate(source, session)) {
        if (!belongs(row.project_path) || !visible(row)) continue;
        insert.run(
          workspace,
          row.stable_ref,
          source,
          session,
          row.segment,
          row.speaker ?? 'unknown',
          row.timestamp,
          'record',
        );
      }
      if (source !== 'claude' || !heads) continue;
      // A session ID alone cannot attribute a sidecar in an ambiguous shared archive.
      if (owners.all(source, session).some((r) => !belongs(r.project_path))) continue;
      for (const row of heads.iterate(session)) {
        if (!belongs(row.project_path)) continue;
        const parent = claude.ownerFile!(String(row.segment));
        const proof = parentPaths.all(session, parent);
        if (!proof.length || proof.some((r) => !belongs(r.cwd))) continue;
        resolveRef(history, String(row.stable_ref)); // Verify this exact version's bytes and digest.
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
        );
      }
    } catch (cause) {
      throw new Error(`Cannot project ${source}/${session} (last change seq ${seq})`, { cause });
    }
  }
  return [...priorRefs];
}
