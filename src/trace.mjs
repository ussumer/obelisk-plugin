import { sources, segments, readSegment, sessionId, lines, project } from './sources.mjs';
import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';

const hash = raw => createHash('sha256').update(raw).digest('hex');
const fields = 'source, session, segment, start, end, sha256';

export function importDirectory(db, root, source = 'penguin') {
  if (!sources.includes(source)) throw new Error(`Unknown source: ${source}`);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS records (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, session TEXT NOT NULL,
        segment TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
        sha256 TEXT NOT NULL, timestamp TEXT, envelope TEXT, kind TEXT, call_id TEXT,
        raw BLOB NOT NULL, UNIQUE(source, session, segment, start)
      );
      CREATE INDEX IF NOT EXISTS calls ON records(source, session, call_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages USING fts5(body);
      CREATE TABLE IF NOT EXISTS record_calls (
        record_id INTEGER NOT NULL, call_id TEXT NOT NULL, kind TEXT NOT NULL,
        PRIMARY KEY(record_id,call_id,kind)
      );
      CREATE INDEX IF NOT EXISTS call_ids ON record_calls(call_id,record_id);
      CREATE TABLE IF NOT EXISTS dsh_current (session TEXT PRIMARY KEY, segment TEXT NOT NULL);
      CREATE VIEW IF NOT EXISTS visible_records AS
        SELECT r.* FROM records r WHERE source != 'dsh' OR EXISTS (
          SELECT 1 FROM dsh_current d WHERE d.session=r.session AND d.segment=r.segment
        );
    `);
    const existing = db.prepare('SELECT sha256 FROM records WHERE source=? AND session=? AND segment=? AND start=?');
    const insert = db.prepare('INSERT INTO records(source,session,segment,start,end,sha256,timestamp,envelope,kind,call_id,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const index = db.prepare('INSERT INTO messages(rowid,body) VALUES(?,?)');
    const addLink = db.prepare('INSERT OR IGNORE INTO record_calls VALUES(?,?,?)');
    const activate = db.prepare('INSERT INTO dsh_current VALUES(?,?) ON CONFLICT(session) DO UPDATE SET segment=excluded.segment');
    let added = 0;
    for (const file of segments(root, source)) {
      const path = relative(root, file).split(sep).join('/');
      const segment = source === 'codex' ? path.replace(/\.zst$/, '') : path;
      try {
        const bytes = readSegment(file);
        const session = sessionId(source, segment, bytes);
        if (!session) continue;
        for (const { row, start, raw } of lines(bytes)) {
          const digest = hash(raw);
          const key = [source, session, segment, start];
          const prior = existing.get(...key);
          if (prior) {
            if (prior.sha256 !== digest) throw new Error(`Trace changed at byte ${start}`);
            continue;
          }
          const { kind, timestamp, links, body } = project(source, row);
          const penguinCall = source === 'penguin' ? row.payload?.tool_call_id : null;
          const { lastInsertRowid } = insert.run(...key, start + raw.length, digest, timestamp ?? null,
            row.type ?? null, kind ?? null, penguinCall ?? null, raw);
          if (source !== 'penguin') {
            for (const { id, kind } of links) addLink.run(lastInsertRowid, id, kind);
          }
          if (body) index.run(lastInsertRowid, body);
          added++;
        }
        if (source === 'dsh') activate.run(session, segment);
      } catch (error) {
        throw new Error(`${segment}: ${error.message}`, { cause: error });
      }
    }
    db.exec('COMMIT');
    return added;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function recordsView(db) {
  // A Penguin-only database can be opened read-only before its next import.
  return db.prepare("SELECT 1 FROM sqlite_master WHERE name='visible_records'").get() ? 'visible_records' : 'records';
}

export function search(db, phrase, source = null) {
  return db.prepare(`SELECT ${fields}, kind, body FROM messages JOIN ${recordsView(db)} r ON r.id=messages.rowid
    WHERE messages MATCH ? AND (? IS NULL OR source=?) ORDER BY rank, source, session, segment, start`)
    .all('"' + phrase.replaceAll('"', '""') + '"', source, source);
}

export function callRecords(db, session, callId, source = 'penguin') {
  if (source === 'penguin') {
    return db.prepare(`SELECT ${fields}, kind FROM records WHERE source=? AND session=? AND call_id=?
      ORDER BY segment,start`).all(source, session, callId);
  }
  if (recordsView(db) === 'records') return [];
  return db.prepare(`SELECT ${fields}, c.kind FROM visible_records r JOIN record_calls c ON r.id=c.record_id
    WHERE r.source=? AND r.session=? AND c.call_id=? ORDER BY segment,start,c.kind`).all(source, session, callId);
}

export function resolve(db, { source, session, segment, start, end, sha256 }) {
  const row = db.prepare('SELECT raw FROM records WHERE source=? AND session=? AND segment=? AND start=? AND end=? AND sha256=?')
    .get(source, session, segment, start, end, sha256);
  if (!row || hash(row.raw) !== sha256) throw new Error('Invalid trace citation');
  return Buffer.from(row.raw);
}
