import type { DatabaseSync } from 'node:sqlite';
import { adapterFor } from './adapters/index.js';
import type { ParsedTranscript } from './adapters/transcript.js';
import type { NativeRecord } from './types.js';

export function toolEvents(source: string, row: NativeRecord) {
  return adapterFor(source).parse(row).records.filter(
    (r) => r.kind === 'tool_call' || r.kind === 'tool_result',
  );
}

function has(db: DatabaseSync, name: string) {
  return !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
}

// Native call IDs repeat across sessions and occasionally within one trace.
// Prefer the last preceding call in the same segment, including an earlier
// ordinal of a combined dispatch. Only Penguin rolls a session across files.
// A cross-file match must be unique and must precede the output.
const pairedCall = `coalesce(
    (SELECT c.id FROM tool_calls c
     WHERE c.call_id=t.call_id AND c.source=r.source AND c.session_id=r.session
       AND c.project_path IS r.project_path AND c.segment=r.segment
       AND (c.start,c.ordinal)<(r.start,t.ordinal)
     ORDER BY c.start DESC,c.ordinal DESC LIMIT 1),
    CASE WHEN r.source='penguin' THEN (
      SELECT CASE WHEN count(*)=1 THEN min(c.id) END FROM tool_calls c
      WHERE c.call_id=t.call_id AND c.source=r.source AND c.session_id=r.session
        AND c.project_path IS r.project_path AND c.segment<>r.segment
        AND c.timestamp IS NOT NULL AND c.timestamp<=r.timestamp
    ) END)`;

const eventColumns = `t.id,t.call_id,t.record_id,t.ordinal,t.path,
    r.source,r.session AS session_id,r.project_path,r.timestamp,r.stable_ref,r.segment,r.start,
    (SELECT m.uuid FROM transcript_messages m CROSS JOIN messages_fts f ON f.rowid=m.record_id
      WHERE m.record_id=t.record_id) AS message_uuid`;
// Keep call_id probes on the event index before checking visibility and
// generation. A result without a visible matching call is still evidence.
const visibleEvents = `FROM tool_events t CROSS JOIN logical_records r ON r.id=t.record_id
    LEFT JOIN retrieval_policy p ON p.record_id=r.id
    WHERE coalesce(p.visibility,'visible')='visible' AND coalesce(p.is_meta,0)=0`;

const schema = `
  CREATE TABLE IF NOT EXISTS tool_events (
    id INTEGER PRIMARY KEY, record_id INTEGER NOT NULL REFERENCES raw_records(id), ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('call','result','link')), call_id TEXT NOT NULL,
    name TEXT, file_path TEXT, failed INTEGER, payload TEXT, link_kind TEXT, path TEXT,
    CHECK((kind='link') = (link_kind IS NOT NULL)),
    UNIQUE(record_id,ordinal)
  );
  CREATE INDEX IF NOT EXISTS event_calls ON tool_events(call_id,kind);
  CREATE INDEX IF NOT EXISTS event_failures ON tool_events(record_id) WHERE failed=1;
  CREATE INDEX IF NOT EXISTS event_files ON tool_events(file_path) WHERE file_path IS NOT NULL;

  CREATE VIEW IF NOT EXISTS record_calls AS
    SELECT DISTINCT record_id,call_id,
      CASE kind WHEN 'call' THEN 'tool_call' WHEN 'result' THEN 'tool_call_output' ELSE link_kind END AS kind
    FROM tool_events;
  CREATE VIEW IF NOT EXISTS tool_facts AS
    SELECT record_id,ordinal,kind,call_id,name,file_path,failed FROM tool_events WHERE kind IN ('call','result');

  DROP VIEW IF EXISTS tool_approvals;
  DROP VIEW IF EXISTS tool_results;
  DROP VIEW IF EXISTS tool_calls;
  CREATE VIEW tool_calls AS
    SELECT ${eventColumns},t.name,t.payload AS input_json,t.file_path
    ${visibleEvents} AND t.kind='call';
  CREATE VIEW tool_results AS
    SELECT result.*,tool_call_id AS tool_use_id,
      (SELECT file_path FROM tool_events WHERE id=result.tool_call_id) AS file_path
    FROM (
      SELECT ${eventColumns},${pairedCall} AS tool_call_id,t.failed AS is_error,
        coalesce(t.payload,(SELECT body FROM messages_fts WHERE rowid=t.record_id)) AS content
      ${visibleEvents} AND t.kind='result'
    ) result;
  CREATE VIEW tool_approvals AS
    SELECT ${eventColumns},${pairedCall} AS tool_call_id,t.payload AS decision
    ${visibleEvents} AND t.link_kind='approval_decision';`;

// Ordinals count native tool blocks, including an unpairable block without
// an ID. A message or a subagent observation never changes those positions.
export function toolWriter(db: DatabaseSync, mode: 'insert' | 'upgrade' = 'insert') {
  const insert = db.prepare(
    'INSERT INTO tool_events(record_id,ordinal,kind,call_id,name,file_path,failed,payload,link_kind,path) VALUES(?,?,?,?,?,?,?,?,?,?)',
  );
  const updatePath = mode === 'upgrade' && db.prepare(
    'UPDATE tool_events SET path=? WHERE record_id=? AND ordinal=? AND call_id=? AND kind=?',
  );
  // v1 read only top-level output blocks, so nested output can change both
  // the stored text and the derived exit status. Preserve the event's ID.
  const updateResult = mode === 'upgrade' && db.prepare(
    `UPDATE tool_events SET path=?,payload=?,failed=?
     WHERE record_id=? AND ordinal=? AND call_id=? AND kind='result'`,
  );
  return (recordId: number | bigint, parsed: ParsedTranscript) => {
    let ordinal = 0;
    for (const event of parsed.records) {
      if (event.kind !== 'tool_call' && event.kind !== 'tool_result' &&
          event.kind !== 'tool_approval' && event.kind !== 'tool_link') continue;
      const index = ordinal++;
      if (typeof event.id !== 'string' || !event.id) continue;
      const path = 'path' in event && event.path ? JSON.stringify(event.path) : null;
      if (event.kind === 'tool_result') {
        // Only omit the payload when the FTS row can restore it exactly.
        const content = event.content && event.content === parsed.searchText ? null : event.content;
        const failed = Number(event.failed);
        if (updateResult) updateResult.run(path, content, failed, recordId, index, event.id);
        else insert.run(recordId, index, 'result', event.id, null, null, failed, content, null, path);
      } else if (updatePath) {
        if (path) updatePath.run(path, recordId, index, event.id, event.kind === 'tool_call' ? 'call' : 'link');
      } else if (event.kind === 'tool_call') {
        insert.run(recordId, index, 'call', event.id, event.name, event.filePath, 0,
          JSON.stringify(event.input), null, path);
      } else {
        const decision = event.kind === 'tool_approval' && typeof event.decision === 'string' ? event.decision : null;
        insert.run(recordId, index, 'link', event.id, null, null, null, decision,
          event.kind === 'tool_approval' ? 'approval_decision' : event.linkKind, path);
      }
    }
  };
}

export function installTools(db: DatabaseSync) {
  db.exec(schema);
}

// Keep facts from adapters that archived opaque bytes or no longer exist.
export function migrateTools(db: DatabaseSync) {
  if (has(db, 'legacy_tool_facts')) {
    db.exec(`INSERT OR IGNORE INTO tool_events(record_id,ordinal,kind,call_id,name,file_path,failed)
      SELECT record_id,ordinal,kind,call_id,name,file_path,failed FROM legacy_tool_facts;
      DROP TABLE legacy_tool_facts`);
  }
  const oldLinks = has(db, 'legacy_record_calls');
  const links = oldLinks
    ? 'SELECT record_id,call_id,kind FROM legacy_record_calls'
    : `SELECT id,call_id,kind FROM legacy_records r WHERE call_id IS NOT NULL AND kind IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM tool_events e WHERE e.record_id=r.id AND e.call_id=r.call_id)`;
  db.exec(`WITH links(record_id,call_id,kind) AS (${links}),
    missing AS (
      SELECT * FROM links EXCEPT SELECT record_id,call_id,kind FROM record_calls
    )
    INSERT INTO tool_events(record_id,ordinal,kind,call_id,link_kind)
      SELECT m.record_id,coalesce((SELECT max(ordinal) FROM tool_events e WHERE e.record_id=m.record_id),-1)
        + row_number() OVER (PARTITION BY m.record_id ORDER BY m.call_id,m.kind),'link',m.call_id,m.kind
      FROM missing m`);
  if (oldLinks) db.exec('DROP TABLE legacy_record_calls');
}
