import type { DatabaseSync } from 'node:sqlite';
import { eligibleRecords, visible } from '../primitives.js';
import { prepareRetrieval } from '../semantics.js';
import { sameDirectory, withinWorkspace } from '../store/scope.js';
import { has } from './binding.js';
import { resolveRef } from '../archive.js';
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
  const bound = has(history, 'archive_space');
  const owns = (v: unknown) =>
    typeof v === 'string' && (bound ? withinWorkspace(v, workspace) : sameDirectory(v, workspace));
  const record = history.prepare(
    'SELECT source,session,segment,speaker,timestamp,project_path,unchecked_raw FROM ' +
      eligibleRecords(prepareRetrieval(history)) +
      ' WHERE stable_ref=?',
  );
  const workflow =
    has(history, 'workflow_refs') &&
    history.prepare(`SELECT w.source,w.session,w.segment,s.project_path
    FROM workflow_runs w JOIN workflow_refs f USING(segment,sha256)
    JOIN sessions s ON s.source=w.source AND s.id=w.session WHERE f.stable_ref=?`);
  const filter = refs ? ' WHERE stable_ref IN (SELECT value FROM json_each(?))' : '';
  const order = graph
    .prepare('PRAGMA table_info(evidence)')
    .all()
    .some((c) => c.name === 'native_start')
    ? 'native_start,stable_ref'
    : 'stable_ref';
  const rows = graph
    .prepare('SELECT * FROM evidence' + filter + ' ORDER BY event_time,source,session,segment,' + order)
    .iterate(...(refs ? [JSON.stringify(refs)] : []));
  for (const row of rows) {
    read?.();
    const ref = String(row.stable_ref),
      source = String(row.source);
    const origin = row.ref_type === 'workflow' ? workflow && workflow.get(ref) : record.get(ref);
    if (
      !origin ||
      row.workspace !== workspace ||
      !owns(origin.project_path) ||
      origin.source !== source ||
      origin.session !== row.session ||
      origin.segment !== row.segment ||
      (row.ref_type === 'record' &&
        (!visible(origin) || origin.speaker !== row.speaker || origin.timestamp !== row.event_time))
    )
      throw new Error('Evidence outside the verified logical snapshot: ' + ref);
    const raw = resolveRef(history, ref);
    const doc = JSON.parse(raw.toString('utf8'));
    const paths: (string | number)[][] =
      row.ref_type === 'workflow'
        ? [['workflowName'], ['status'], ['result']]
        : source === 'penguin'
          ? [
              ['payload', 'text'],
              ['payload', 'output'],
            ]
          : source === 'codex'
            ? [
                ['payload', 'message'],
                ['payload', 'content'],
                ['payload', 'output'],
              ]
            : source === 'claude'
              ? [['message', 'content'], ['summary']]
              : [
                  ['data', 'message', 'content'],
                  ['data', 'content'],
                ];
    function* fields(value: unknown, path: (string | number)[]): Generator<[string, (string | number)[]]> {
      if (typeof value === 'string') yield [value, path];
      else if (Array.isArray(value)) {
        for (const [i, part] of value.entries()) {
          if (typeof part === 'string') yield [part, [...path, i]];
          else if (
            part &&
            [undefined, 'text', 'input_text', 'output_text'].includes(part.type) &&
            typeof part.text === 'string'
          )
            yield [part.text, [...path, i, 'text']];
          else if (['tool_result', 'tool-result'].includes(part?.type))
            yield* fields(part.content, [...path, i, 'content']);
        }
      } else if (row.ref_type === 'workflow' && value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) yield* fields(v, [...path, k]);
      }
    }
    const content = paths.flatMap((path) => [
      ...fields(
        path.reduce((v, k) => v?.[k], doc),
        path,
      ),
    ]);
    for (const [field, locator] of content) {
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
        // Mixed Claude envelopes can include a user's own text beside tool_result blocks.
        const block =
          source === 'claude' && locator[0] === 'message' && typeof locator[2] === 'number'
            ? doc.message?.content?.[locator[2]]
            : undefined;
        const speaker =
          block?.type === 'tool_result'
            ? 'tool'
            : block?.type === 'text' && row.speaker === 'tool'
              ? 'unknown'
              : String(row.speaker);
        yield {
          ref,
          ...(note && note.length > 1 && ['user', 'assistant', 'unknown'].includes(speaker)
            ? {
                document: {
                  kind: 'message-field' as const,
                  units: note.length,
                },
              }
            : {}),
          source,
          session: String(row.session),
          speaker,
          time: row.event_time as string | null,
          path: locator,
          start: m.index + m[0].indexOf(text),
          text,
        };
      }
    }
  }
}
