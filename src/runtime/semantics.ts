import { logicalView, prepareDshViews } from './dsh-seeds.js';
import { adapterFor } from './adapters/index.js';
import type { ParsedTranscript } from './adapters/transcript.js';
import { select } from './types.js';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

// Keep event identity separate from its text: identical prompts in different
// sessions and repeated real user events are independent evidence.
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export function messageFlags(source: string, session: string, p: ParsedTranscript) {
  const a = p.annotation;
  return [
    // A bodyless tool result can still be hidden or marked as metadata.
    p.searchText || a?.hidden || a?.meta ? (a?.form ?? 'record') : null,
    a?.form && p.nativeRole ? JSON.stringify([source, session, p.nativeRole]) : null,
    a?.form ? digest(p.searchText) : null,
    a?.promptText === undefined ? null : digest(a.promptText),
    Number(!!a?.hidden),
    Number(!!a?.meta),
  ];
}

// Old snapshots keep their FTS5 table under the original name. SQL identifiers
// must come from this fixed pair, never from a query argument.
export function searchTable(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name='messages_fts'").get()
    ? 'messages_fts'
    : 'messages';
}

export function retrievalPolicy(schema: 'main' | 'temp', legacy = false) {
  const rows = legacy ? 'message_semantics' : 'record_meta';
  const same = legacy
    ? 'e.source=s.source AND e.session=s.session AND e.role=s.role'
    : 'e.event_group=s.event_group';
  const role = legacy ? 's.role' : 's.native_role';
  return `CREATE VIEW ${schema}.retrieval_policy AS
    SELECT s.record_id,${role} AS role,
      CASE WHEN s.hidden THEN 'hidden'
        WHEN s.form='response' AND EXISTS (
          SELECT 1 FROM ${rows} e WHERE ${same} AND e.form='event' AND e.text_key=s.text_key)
        THEN 'duplicate' ELSE 'visible' END AS visibility,
      (s.meta OR (s.form='response' AND ${role}='user'
        AND EXISTS (SELECT 1 FROM ${rows} e WHERE ${same} AND e.form='event')
        AND NOT EXISTS (SELECT 1 FROM ${rows} e WHERE ${same} AND e.form='event'
          AND e.text_key IN (s.text_key,s.prompt_key)))) AS is_meta
    FROM ${rows} s WHERE s.form IS NOT NULL;`;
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
    const [form, , text, prompt, hidden, meta] = messageFlags(r.source, r.session, { ...p, searchText: r.body });
    insert.run(r.id, r.source, r.session, p.nativeRole, form, text, prompt, hidden, meta);
  }
}
