import { relative, isAbsolute, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { adapterFor } from '../adapters/index.js';
import { claude } from '../adapters/claude.js';
import { resolveRef } from '../archive.js';
import { eligibleRecords, visible } from '../primitives.js';
import { prepareRetrieval } from '../semantics.js';
import { toolEvents } from '../tool-events.js';
import { select, type NativeRecord } from '../types.js';
import { sameDirectory, withinWorkspace } from './scope.js';

export type Evidence = {
  source: string;
  session: string;
  segment: string;
  stable_ref: string;
  speaker: string;
  event_time: string | null;
  ref_type: 'record' | 'workflow';
  native_start: number | null;
};
type Located = Evidence & { project_path: string | null; unchecked_raw: Uint8Array<ArrayBuffer> | null };
type Head = Pick<Located, 'source' | 'session' | 'segment' | 'stable_ref' | 'project_path'> & {
  timestamp: string | null;
};

function has(db: DatabaseSync, name: string) {
  return !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
}

// Frozen archives can be verified on a machine where the original paths
// no longer exist. Check lexical containment, not live filesystem aliases.
export function isolatedHistory(db: DatabaseSync, workspace: string) {
  return db
    .prepare('SELECT DISTINCT project_path FROM records')
    .all()
    .every((r) => {
      if (typeof r.project_path !== 'string' || !isAbsolute(r.project_path)) return false;
      const path = relative(workspace, r.project_path);
      return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
    });
}

export function recordPositions(db: DatabaseSync) {
  return select<{ start: number }>(db, 'SELECT start FROM records WHERE stable_ref=?');
}

// Read inside the caller's pinned transaction. The same scope checks apply to
// discovering evidence and following a reference from a previously built view.
export function evidenceReader(db: DatabaseSync, workspace: string, bound: boolean) {
  const belongs = (path: unknown) =>
    typeof path === 'string' && (bound ? withinWorkspace(path, workspace) : sameDirectory(path, workspace));
  const records = `SELECT source,session,segment,start AS native_start,stable_ref,
      coalesce(speaker,'unknown') AS speaker,timestamp AS event_time,'record' AS ref_type,
      project_path,unchecked_raw FROM ${eligibleRecords(prepareRetrieval(db))}`;
  const session = records + ' WHERE source=? AND session=? AND stable_ref IS NOT NULL';
  const all = select<Located>(db, session);
  const added = select<Located>(db, session + ' AND stable_ref IN (SELECT value FROM json_each(?))');
  const record = select<Located>(db, records + ' WHERE stable_ref=?');
  const workflows = has(db, 'workflow_refs') ? workflowReader(db, belongs) : undefined;

  function* forSession(source: string, id: string, appends?: string[]): Generator<Evidence> {
    const rows = appends ? added.iterate(source, id, JSON.stringify(appends)) : all.iterate(source, id);
    for (const row of rows) {
      if (belongs(row.project_path) && visible(row)) yield row;
    }
    if (source === 'claude' && workflows) {
      for (const head of workflows.forSession(id)) {
        resolveRef(db, head.stable_ref); // Verify the exact version before publishing its reference.
        yield head;
      }
    }
  }

  function getRecord(ref: string) {
    const row = record.get(ref);
    return row && belongs(row.project_path) && visible(row) ? row : undefined;
  }

  function fields(row: Evidence & { workspace: string }) {
    const ref = row.stable_ref;
    const origin = row.ref_type === 'workflow' ? workflows?.get(ref) : getRecord(ref);
    if (
      !origin ||
      row.workspace !== workspace ||
      origin.ref_type !== row.ref_type ||
      origin.source !== row.source ||
      origin.session !== row.session ||
      origin.segment !== row.segment ||
      origin.speaker !== row.speaker ||
      origin.event_time !== row.event_time
    )
      throw new Error('Evidence outside the verified logical snapshot: ' + ref);
    return contentFields(row, JSON.parse(resolveRef(db, ref).toString('utf8')));
  }
  return { forSession, fields, workflows };
}

function workflowReader(db: DatabaseSync, belongs: (path: unknown) => boolean) {
  const version = db.prepare(`SELECT session FROM workflow_refs
    JOIN workflow_versions USING(segment,sha256) WHERE stable_ref=?`);
  const heads = `SELECT w.source,w.segment,w.timestamp,w.session,f.stable_ref,s.project_path
    FROM workflow_runs w JOIN workflow_refs f USING(segment,sha256)
    JOIN sessions s ON s.source=w.source AND s.id=w.session`;
  const list = select<Head>(db, heads + ' WHERE w.session=?');
  const find = select<Head>(db, heads + ' WHERE f.stable_ref=?');
  const owners = db.prepare("SELECT DISTINCT project_path FROM records WHERE source='claude' AND session=?");
  const parentPaths = db.prepare(`SELECT DISTINCT json_extract(CAST(raw AS TEXT),'$.cwd') AS cwd
    FROM records WHERE source='claude' AND session=? AND segment=? AND json_type(CAST(raw AS TEXT),'$.cwd')='text'`);

  // A session ID alone cannot establish ownership of a Claude sidecar.
  const ownsSession = (session: string) => owners.all(session).every((r) => belongs(r.project_path));
  function verified(head: Head): Evidence | undefined {
    if (!belongs(head.project_path)) return;
    const proof = parentPaths.all(head.session, claude.ownerFile!(head.segment));
    if (!proof.length || proof.some((r) => !belongs(r.cwd))) return;
    const time = Date.parse(String(head.timestamp));
    return {
      source: head.source,
      session: head.session,
      segment: head.segment,
      stable_ref: head.stable_ref,
      ref_type: 'workflow',
      native_start: null,
      speaker: 'system',
      event_time: Number.isFinite(time) ? new Date(time).toISOString() : null,
    };
  }
  return {
    // Older changes can name a superseded version. Only project the current head.
    matchesVersion: (ref: string, session: string) => version.get(ref)?.session === session,
    *forSession(session: string) {
      if (!ownsSession(session)) return;
      for (const head of list.iterate(session)) {
        const row = verified(head);
        if (row) yield row;
      }
    },
    get(ref: string) {
      const head = find.get(ref);
      return head && ownsSession(head.session) ? verified(head) : undefined;
    },
  };
}

type FieldPath = (string | number)[];
type Field = { text: string; path: FieldPath; speaker: string };
function valueAt(doc: unknown, path: FieldPath) {
  return path.reduce<unknown>(
    (v, key) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined),
    doc,
  );
}

const paths: Record<string, FieldPath[]> = {
  penguin: [
    ['payload', 'text'],
    ['payload', 'output'],
  ],
  codex: [
    ['payload', 'message'],
    ['payload', 'content'],
    ['payload', 'output'],
  ],
  claude: [['message', 'content'], ['summary']],
  dsh: [
    ['data', 'message', 'content'],
    ['data', 'content'],
  ],
};
const workflowPaths = [['workflowName'], ['status'], ['result']];

// Only these original fields can be proposed as evidence. Preserve field paths
// and the speaker of mixed blocks, excluding cwd, metadata and full envelopes.
function contentFields(row: Evidence, doc: unknown) {
  const workflow = row.ref_type === 'workflow';
  const fields: Field[] = [];
  function visit(value: unknown, path: FieldPath, speaker: string) {
    if (typeof value === 'string') fields.push({ text: value, path, speaker });
    else if (Array.isArray(value)) {
      for (const [i, block] of value.entries()) {
        if (typeof block === 'string') visit(block, [...path, i], speaker);
        else if (
          block &&
          [undefined, 'text', 'input_text', 'output_text'].includes(block.type) &&
          typeof block.text === 'string'
        ) {
          const mixed =
            row.source === 'claude' &&
            path.length === 2 &&
            path[0] === 'message' &&
            block.type === 'text' &&
            speaker === 'tool';
          visit(block.text, [...path, i, 'text'], mixed ? 'unknown' : speaker);
        } else if (['tool_result', 'tool-result'].includes(block?.type)) {
          const result = row.source === 'claude' && block.type === 'tool_result';
          visit(block.content, [...path, i, 'content'], result ? 'tool' : speaker);
        }
      }
    } else if (workflow && value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, [...path, k], speaker);
    }
  }
  for (const path of workflow ? workflowPaths : (paths[row.source] ?? []))
    visit(valueAt(doc, path), path, row.speaker);
  return fields;
}

type Reference = Pick<Evidence, 'source' | 'session' | 'segment' | 'stable_ref'>;
type Parent = { session: string; segment: string };
type NativeHeader = {
  parentSession?: string;
  parentSessionId?: string;
  isSidechain?: boolean;
  cwd?: string;
  payload?: {
    cwd?: string;
    workspace?: string;
    forked_from_id?: string;
    parent_session_id?: string;
    source?: { subagent?: { thread_spawn?: { parent_thread_id?: string } } };
  };
};

// The consumer determines which parents and calls belong to its pinned evidence
// set. A historical header by itself cannot make a withdrawn parent eligible.
export function provenanceReader(
  db: DatabaseSync,
  findParent: (source: string, by: keyof Parent, id: string) => Parent | undefined,
  included: (ref: string) => boolean,
) {
  const header = db.prepare('SELECT raw FROM records WHERE source=? AND session=? AND segment=? AND start=0');
  const calls =
    has(db, 'tool_facts') &&
    select<{ stable_ref: string }>(
      db,
      `SELECT r.stable_ref FROM tool_facts f JOIN records r ON r.id=f.record_id
     WHERE f.call_id=? AND f.kind='call' AND r.source=? AND r.session=? AND r.segment=? AND r.start<=?`,
    );
  const positions = calls && recordPositions(db);

  function firstRecord(source: string, session: string, segment: string): NativeHeader | undefined {
    const bytes = header.get(source, session, segment)?.raw;
    if (bytes instanceof Uint8Array) return JSON.parse(Buffer.from(bytes).toString());
  }

  function inspect(c: Reference & { path: string }) {
    const raw: NativeRecord & NativeHeader = JSON.parse(resolveRef(db, c.stable_ref).toString());
    const initial = firstRecord(c.source, c.session, c.segment);
    const visited = new Set<string>();
    let first = initial,
      session = c.session,
      segment = c.segment;
    for (;;) {
      if (visited.has(session)) return;
      visited.add(session);
      const file = adapterFor(c.source).parentTranscript?.(segment);
      const sub = first?.payload?.source?.subagent;
      const parent =
        first?.parentSession ??
        first?.parentSessionId ??
        first?.payload?.forked_from_id ??
        first?.payload?.parent_session_id ??
        sub?.thread_spawn?.parent_thread_id ??
        (session === c.session ? raw.parentSessionId : undefined);
      if (!file && !parent) {
        if (sub || first?.isSidechain || (session === c.session && raw.isSidechain)) return;
        break;
      }
      const ancestor = findParent(c.source, file ? 'segment' : 'session', file || parent!);
      if (!ancestor) return;
      ({ session, segment } = ancestor);
      first = firstRecord(c.source, session, segment);
      if (!first) return;
    }
    return {
      root: session,
      field: valueAt(raw, JSON.parse(c.path)),
      cwd: initial?.payload?.cwd ?? initial?.payload?.workspace ?? initial?.cwd ?? raw.cwd,
      raw,
    };
  }

  function toolProof(c: Reference & { excerpt: string }, raw: NativeRecord) {
    if (!calls || !positions) return;
    const results = toolEvents(c.source, raw).filter(
      (x): x is Extract<typeof x, { kind: 'result' }> & { id: string } =>
        x.kind === 'result' && !!x.id && x.content.includes(c.excerpt),
    );
    if (results.length !== 1) return;
    const outputStart = positions.get(c.stable_ref)?.start;
    if (typeof outputStart !== 'number') return;
    const matches = calls
      .all(results[0].id, c.source, c.session, c.segment, outputStart)
      .filter((r) => included(r.stable_ref));
    if (matches.length !== 1) return;
    const ref = matches[0].stable_ref;
    const events = toolEvents(c.source, JSON.parse(resolveRef(db, ref).toString())).filter(
      (x) => x.kind === 'call' && x.id === results[0].id,
    );
    if (events.length !== 1 || events[0].kind !== 'call') return;
    return { ref, call: events[0], result: results[0] };
  }
  return { inspect, toolProof };
}
