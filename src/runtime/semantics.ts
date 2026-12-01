import { logicalView, prepareDshViews } from './dsh-seeds.js';
import { adapterFor } from './adapters/index.js';
import type { Projection } from './adapters/contract.js';
import { select } from './types.js';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

// Keep event identity separate from its text: identical prompts in different
// sessions and repeated real user events are independent evidence.
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function properties({ role, annotation: a }: Projection, body: string) {
  return [
    role,
    a?.form ?? 'record',
    a?.form ? digest(body) : null,
    a?.promptText === undefined ? null : digest(a.promptText),
    Number(!!a?.hidden),
    Number(!!a?.meta),
  ];
}

export function hasSemantics(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_semantics'").get();
}

function retrievalPolicy(schema: 'main' | 'temp') {
  return `CREATE VIEW ${schema}.retrieval_policy AS
      SELECT s.record_id,s.role,
        CASE WHEN s.hidden THEN 'hidden'
          WHEN s.form='response' AND EXISTS (
            SELECT 1 FROM message_semantics e WHERE e.source=s.source AND e.session=s.session
              AND e.role=s.role AND e.form='event' AND e.text_key=s.text_key)
          THEN 'duplicate' ELSE 'visible' END AS visibility,
        (s.meta OR (s.form='response' AND s.role='user'
          AND EXISTS (SELECT 1 FROM message_semantics e WHERE e.source=s.source AND e.session=s.session
            AND e.role='user' AND e.form='event')
          AND NOT EXISTS (SELECT 1 FROM message_semantics e WHERE e.source=s.source AND e.session=s.session
            AND e.role='user' AND e.form='event' AND e.text_key IN (s.text_key,s.prompt_key)))) AS is_meta
      FROM message_semantics s;`;
}

// Prepare compatibility views on the trusted connection before running a query script.
export function prepareRetrieval(db: DatabaseSync) {
  prepareDshViews(db, true);
  const policy = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE name='retrieval_policy' UNION ALL SELECT 1 FROM sqlite_temp_master WHERE name='retrieval_policy' LIMIT 1",
  ).get();
  if (!policy) {
    if (hasSemantics(db)) db.exec(retrievalPolicy('temp'));
    else prepareSemantics(db, true);
  }
  return logicalView(db);
}

// Older read-only indexes receive the same derived data in TEMP for this
// connection. Their raw database and persisted citations remain untouched.
type Classify = (
  id: number | bigint,
  source: string,
  session: string,
  projection: Projection,
  body: string,
) => void;
export function prepareSemantics(db: DatabaseSync, temporary?: false): Classify;
export function prepareSemantics(db: DatabaseSync, temporary: true): Classify | undefined;
export function prepareSemantics(db: DatabaseSync, temporary = false): Classify | undefined {
  const schema = temporary ? 'temp' : 'main';
  const cached = db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='message_semantics'").get();
  if (temporary && cached) return;
  if (cached) db.exec('DROP VIEW temp.retrieval_policy; DROP TABLE temp.message_semantics');
  const fresh = !hasSemantics(db);
  if (fresh) {
    db.exec(`CREATE TABLE ${schema}.message_semantics (
      record_id INTEGER PRIMARY KEY, source TEXT, session TEXT, role TEXT, form TEXT,
      text_key TEXT, prompt_key TEXT, hidden INTEGER, meta INTEGER
    );
    CREATE INDEX ${schema}.event_keys ON message_semantics(source,session,role,form,text_key);
    ${retrievalPolicy(schema)}`);
  }
  const insert = db.prepare(`INSERT INTO ${schema}.message_semantics VALUES(?,?,?,?,?,?,?,?,?)`);
  const add = (id: number | bigint, source: string, session: string, projection: Projection, body: string) =>
    insert.run(id, source, session, ...properties(projection, body));
  if (fresh) {
    for (const r of select<{ id: number; source: string; session: string; raw: Uint8Array; body: string }>(
      db,
      'SELECT r.id,source,session,raw,body FROM messages m JOIN records r ON r.id=m.rowid',
    ).iterate()) {
      add(
        r.id,
        r.source,
        r.session,
        adapterFor(r.source).normalize(JSON.parse(Buffer.from(r.raw).toString())),
        r.body,
      );
    }
  }
  return add;
}
