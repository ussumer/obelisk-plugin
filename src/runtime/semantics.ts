import { type NativeRecord, select } from './types.js';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

// Keep event identity separate from its text: identical prompts in different
// sessions and repeated real user events are independent evidence.
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function properties(source: string, row: NativeRecord, body: string) {
  const payload = row.payload ?? {};
  let role = row.message?.role ?? null;
  if (source === 'penguin') role = payload.role ?? null;
  if (source === 'dsh') role = row.data?.message?.role ?? row.data?.role ?? null;
  let form = 'record';
  let key = null;
  let promptKey = null;
  let hidden = false;
  if (source === 'codex') {
    if (row.type === 'event_msg' && ['agent_message', 'user_message'].includes(payload.type ?? '')) {
      form = 'event';
      role = payload.type === 'user_message' ? 'user' : 'assistant';
    } else if (row.type === 'response_item' && payload.type === 'message') {
      form = 'response';
      role = payload.role ?? null;
      if (Array.isArray(payload.content)) {
        promptKey = digest(payload.content.map((b) => b?.text ?? '').join(''));
      }
    }
    if (form !== 'record') {
      key = digest(body);
      const text = body.trim();
      hidden =
        role === 'developer' ||
        (role === 'user' &&
          ['environment_context', 'codex_internal_context'].some((tag) =>
            new RegExp('^<' + tag + '(?:\\s[^>]*)?>[\\s\\S]*</' + tag + '>$').test(text)
          ));
    }
  }
  let meta = false;
  if (source === 'claude' || source === 'codex') {
    const content = row.message?.content;
    const text =
      source === 'codex'
        ? body.trimStart()
        : (typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content
                  .filter((block) => block?.type === 'text')
                  .map((block) => block.text)
                  .join('\n')
              : ''
          ).trimStart();
    meta =
      hidden ||
      row.isMeta === true ||
      row.message?.isMeta === true ||
      row.isCompactSummary === true ||
      typeof row.interruptedMessageId === 'string' ||
      /^<(system-reminder\b|task-notification\b|local-command\b|command-name>[^<]+<\/command-name>)/.test(
        text
      ) ||
      /^\[Request interrupted by user(?: for tool use)?\]\s*$/.test(text) ||
      (source === 'codex' && role === 'user' && /^Base directory for this skill(?:\s*:|\s*\n)/.test(text));
  }
  return [role ?? null, form, key, promptKey, Number(hidden), Number(meta)];
}

export function hasSemantics(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_semantics'").get();
}

// Older read-only indexes receive the same derived data in TEMP for this
// connection. Their raw database and persisted citations remain untouched.
type Classify = (
  id: number | bigint,
  source: string,
  session: string,
  row: NativeRecord,
  body: string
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
    CREATE VIEW ${schema}.retrieval_policy AS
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
      FROM message_semantics s;`);
  }
  const insert = db.prepare(`INSERT INTO ${schema}.message_semantics VALUES(?,?,?,?,?,?,?,?,?)`);
  const add = (id: number | bigint, source: string, session: string, row: NativeRecord, body: string) =>
    insert.run(id, source, session, ...properties(source, row, body));
  if (fresh) {
    for (const r of select<{ id: number; source: string; session: string; raw: Uint8Array; body: string }>(
      db,
      'SELECT r.id,source,session,raw,body FROM messages m JOIN records r ON r.id=m.rowid'
    ).iterate()) {
      add(r.id, r.source, r.session, JSON.parse(Buffer.from(r.raw).toString()), r.body);
    }
  }
  return add;
}
