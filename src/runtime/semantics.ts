import { logicalView, prepareDshViews } from './dsh-seeds.js';
import { adapterFor } from './adapters/index.js';
import type { ParsedTranscript } from './adapters/transcript.js';
import { select } from './types.js';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

// Keep event identity separate from its text: identical prompts in different
// sessions and repeated real user events are independent evidence.
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export function mirrorKeys(p: ParsedTranscript) {
  const a = p.annotation;
  return [
    a?.form ?? 'record',
    a?.form ? digest(p.searchText) : null,
    a?.promptText === undefined ? null : digest(a.promptText),
  ] as const;
}

// Old snapshots keep their FTS5 table under the original name. SQL identifiers
// must come from this fixed pair, never from a query argument.
export function searchTable(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name='messages_fts'").get()
    ? 'messages_fts'
    : 'messages';
}

export function retrievalPolicy(schema: 'main' | 'temp', legacy = false) {
  const rows = legacy ? 'message_semantics' : 'codex_mirrors';
  const same = (legacy ? 'e.source=s.source AND ' : '') + 'e.session=s.session AND e.role=s.role';
  // Keep a single driving table. A join inside this view would make SQLite
  // materialize every message for a single LEFT JOIN by record_id.
  const messages = legacy ? 'message_semantics' : 'transcript_messages';
  const role = legacy ? 'm.role' : '(SELECT native_role FROM record_meta WHERE record_id=m.record_id)';
  return `CREATE VIEW ${schema}.retrieval_policy AS
    SELECT m.record_id,${role} AS role,
      CASE WHEN m.hidden THEN 'hidden'
        WHEN EXISTS (SELECT 1 FROM ${rows} s
          WHERE s.record_id=m.record_id AND s.form='response' AND EXISTS (
            SELECT 1 FROM ${rows} e WHERE ${same} AND e.form='event' AND e.text_key=s.text_key))
        THEN 'duplicate' ELSE 'visible' END AS visibility,
      (m.meta OR EXISTS (SELECT 1 FROM ${rows} s
        WHERE s.record_id=m.record_id AND s.form='response' AND s.role='user'
          AND EXISTS (SELECT 1 FROM ${rows} e WHERE ${same} AND e.form='event')
          AND NOT EXISTS (SELECT 1 FROM ${rows} e WHERE ${same} AND e.form='event'
            AND e.text_key IN (s.text_key,s.prompt_key)))) AS is_meta
    FROM ${messages} m;`;
}

// Only legacy read-only databases can be missing these views. Reconstruct them
// on this connection before the query worker disables writes.
export function prepareRetrieval(db: DatabaseSync) {
  prepareDshViews(db, true);
  const exists = (name: string) =>
    db
      .prepare(
        'SELECT 1 FROM sqlite_master WHERE name=? UNION ALL SELECT 1 FROM sqlite_temp_master WHERE name=? LIMIT 1',
      )
      .get(name, name);
  if (!exists('retrieval_policy')) {
    const legacy = !exists('record_meta');
    if (legacy && !exists('message_semantics')) rebuildLegacySemantics(db);
    db.exec(retrievalPolicy('temp', legacy));
  }
  return logicalView(db);
}

function rebuildLegacySemantics(db: DatabaseSync) {
  db.exec(`CREATE TEMP TABLE message_semantics (
    record_id INTEGER PRIMARY KEY, source TEXT, session TEXT, role TEXT, form TEXT,
    text_key TEXT, prompt_key TEXT, hidden INTEGER, meta INTEGER
  );
  CREATE INDEX temp.event_keys ON message_semantics(source,session,role,form,text_key)`);
  const insert = db.prepare('INSERT INTO temp.message_semantics VALUES(?,?,?,?,?,?,?,?,?)');
  for (const r of select<{ id: number; source: string; session: string; raw: Uint8Array; body: string }>(
    db,
    'SELECT r.id,source,session,raw,body FROM messages m JOIN records r ON r.id=m.rowid',
  ).iterate()) {
    const p = adapterFor(r.source).parse(JSON.parse(Buffer.from(r.raw).toString()));
    const [form, text, prompt] = mirrorKeys({ ...p, searchText: r.body });
    insert.run(r.id, r.source, r.session, p.nativeRole, form, text, prompt, Number(!!p.annotation?.hidden), Number(!!p.annotation?.meta));
  }
}
