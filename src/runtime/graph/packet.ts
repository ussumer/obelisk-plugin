import type { DatabaseSync } from 'node:sqlite';
import { evidenceReader, type Evidence } from '../store/evidence-reader.js';
import { select } from '../types.js';
import { has } from './binding.js';
import type { Unit } from './extractor.js';

// Locations use JSON field paths and UTF-16 offsets in the decoded string.
// Include only content-bearing fields, never cwd, arbitrary metadata or full envelopes.
export function* evidenceUnits(
  history: DatabaseSync,
  graph: DatabaseSync,
  documentScopes = false,
  refs?: string[],
  read?: () => void,
): Generator<Omit<Unit, 'e'>> {
  const workspace = String(graph.prepare('SELECT workspace FROM graph_state').get()!.workspace);
  const reader = evidenceReader(history, workspace, has(history, 'archive_space'));
  const filter = refs ? ' WHERE stable_ref IN (SELECT value FROM json_each(?))' : '';
  const order = graph
    .prepare('PRAGMA table_info(evidence)')
    .all()
    .some((c) => c.name === 'native_start')
    ? 'native_start,stable_ref'
    : 'stable_ref';
  const rows = select<Evidence & { workspace: string }>(
    graph,
    'SELECT * FROM evidence' + filter + ' ORDER BY event_time,source,session,segment,' + order,
  ).iterate(...(refs ? [JSON.stringify(refs)] : []));
  for (const row of rows) {
    read?.();
    const content = reader.fields(row);
    for (const { text: field, path, speaker } of content) {
      const matches = field.matchAll(
        /^[^\S\r\n]*\d+\.[^\S\r\n]+[^\r\n]*|[^\r\n。！？.!?]+(?:[。！？.!?]+(?=\s|$)|[。！？]+|(?=[\r\n]|$))|[^\r\n]+/gmu,
      );
      const note =
        documentScopes &&
        content.length === 1 &&
        Buffer.byteLength(field) <= 2048 &&
        row.ref_type === 'record'
          ? Array.from(matches).filter((m) => m[0].trim())
          : undefined;
      for (const m of note ?? matches) {
        const text = m[0].trim();
        if (!text) continue;
        yield {
          ref: row.stable_ref,
          ...(note && note.length > 1 && ['user', 'assistant', 'unknown'].includes(speaker)
            ? {
                document: {
                  kind: 'message-field' as const,
                  units: note.length,
                },
              }
            : {}),
          source: row.source,
          session: row.session,
          speaker,
          time: row.event_time,
          path,
          start: m.index + m[0].indexOf(text),
          text,
        };
      }
    }
  }
}
