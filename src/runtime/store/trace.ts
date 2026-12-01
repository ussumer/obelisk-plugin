import { select } from '../types.js';
import type { DatabaseSync } from 'node:sqlite';
import { prepareDshViews, logicalView } from '../dsh-seeds.js';
import { prepareToolFacts } from '../tool-events.js';
import { hasSemantics, prepareSemantics } from '../semantics.js';
import { prepareWorkflows } from './claude-workflows.js';
import { sources, segments, readSegment, sessionId, lines, project } from './sources.js';
import { createHash } from 'node:crypto';
import { resolve as absolute, relative, sep } from 'node:path';

const hash = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
const fields = 'source, session, segment, start, end, sha256';

export function importDirectory(db: DatabaseSync, root: string, source = 'penguin') {
  if (!sources.includes(source)) throw new Error(`Unknown source: ${source}`);
  root = absolute(root);
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT trace_import' : 'BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS import_cursors (
        root TEXT NOT NULL, source TEXT NOT NULL, segment TEXT NOT NULL, session TEXT NOT NULL,
        byte_end INTEGER NOT NULL, prefix_sha256 TEXT NOT NULL, PRIMARY KEY(root,source,segment)
      );
      CREATE TABLE IF NOT EXISTS records (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, session TEXT NOT NULL,
        segment TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
        sha256 TEXT NOT NULL, timestamp TEXT, envelope TEXT, kind TEXT, call_id TEXT,
        raw BLOB NOT NULL, UNIQUE(source, session, segment, start)
      );
      CREATE INDEX IF NOT EXISTS claude_uuid ON records(session,json_extract(CAST(raw AS TEXT),'$.uuid')) WHERE source='claude';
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
    prepareDshViews(db);
    const cursorFor = select<{ session: string; byte_end: number; prefix_sha256: string }>(
      db,
      'SELECT * FROM import_cursors WHERE root=? AND source=? AND segment=?'
    );
    const checkpoint =
      db.prepare(`INSERT INTO import_cursors VALUES(?,?,?,?,?,?) ON CONFLICT(root,source,segment)
      DO UPDATE SET session=excluded.session,byte_end=excluded.byte_end,prefix_sha256=excluded.prefix_sha256`);
    const addToolFacts = prepareToolFacts(db);
    const classify = prepareSemantics(db);
    const existing = db.prepare(
      'SELECT sha256 FROM records WHERE source=? AND session=? AND segment=? AND start=?'
    );
    const insert = db.prepare(
      'INSERT INTO records(source,session,segment,start,end,sha256,timestamp,envelope,kind,call_id,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    );
    const index = db.prepare('INSERT INTO messages(rowid,body) VALUES(?,?)');
    const addLink = db.prepare('INSERT OR IGNORE INTO record_calls VALUES(?,?,?)');
    const activate = db.prepare(
      'INSERT INTO dsh_current VALUES(?,?) ON CONFLICT(session) DO UPDATE SET segment=excluded.segment'
    );
    const importWorkflow = source === 'claude' ? prepareWorkflows(db) : null;
    let added = 0;
    for (const file of segments(root, source)) {
      const path = relative(root, file).split(sep).join('/');
      const segment = source === 'codex' ? path.replace(/\.zst$/, '') : path;
      try {
        if (importWorkflow && segment.endsWith('.json')) {
          added += importWorkflow(file, segment);
          continue;
        }
        const bytes = readSegment(file);
        const cursor = cursorFor.get(root, source, segment);
        const offset = cursor?.byte_end ?? 0;
        const prefix = createHash('sha256').update(bytes.subarray(0, offset));
        if (cursor && (bytes.length < offset || prefix.copy().digest('hex') !== cursor.prefix_sha256)) {
          throw new Error('Previously imported trace prefix changed');
        }
        const end = bytes.lastIndexOf(10) + 1;
        // Recheck the physical prefix, then parse only newly committed JSONL lines.
        if (end === offset && source !== 'dsh') continue;
        const session = cursor?.session ?? sessionId(source, segment, bytes);
        if (!session) continue;
        for (const { row, start, raw } of lines(bytes, offset)) {
          const digest = hash(raw);
          const key = [source, session, segment, start];
          const prior = existing.get(...key);
          if (prior) {
            if (prior.sha256 !== digest) throw new Error(`Trace changed at byte ${start}`);
            continue;
          }
          const { kind, timestamp, links, body } = project(source, row);
          const penguinCall = source === 'penguin' ? row.payload?.tool_call_id : null;
          const { lastInsertRowid } = insert.run(
            ...key,
            start + raw.length,
            digest,
            timestamp ?? null,
            row.type ?? null,
            kind ?? null,
            penguinCall ?? null,
            raw
          );
          addToolFacts(lastInsertRowid, source, row);
          if (source !== 'penguin') {
            for (const { id, kind } of links) addLink.run(lastInsertRowid, id, kind);
          }
          if (body) {
            index.run(lastInsertRowid, body);
            classify(lastInsertRowid, source, session, row, body);
          }
          added++;
        }
        if (end > offset)
          checkpoint.run(
            root,
            source,
            segment,
            session,
            end,
            prefix.update(bytes.subarray(offset, end)).digest('hex')
          );
        if (source === 'dsh') {
          if (
            db
              .prepare(
                'SELECT 1 FROM dsh_seed_bounds WHERE session=? AND segment=? AND first_native_seq IS NULL'
              )
              .get(session, segment)
          ) {
            throw new Error('Seeded child is waiting for its end-seed record');
          }
          activate.run(session, segment);
        }
      } catch (error) {
        throw new Error(`${segment}: ${String(error)}`, { cause: error });
      }
    }
    db.exec(nested ? 'RELEASE trace_import' : 'COMMIT');
    return added;
  } catch (error) {
    db.exec(nested ? 'ROLLBACK TO trace_import; RELEASE trace_import' : 'ROLLBACK');
    throw error;
  }
}

export function search(db: DatabaseSync, phrase: string, source: string | null = null) {
  prepareDshViews(db, true);
  if (!hasSemantics(db)) prepareSemantics(db, true);
  return db
    .prepare(
      `SELECT ${fields}, kind, body FROM messages JOIN ${logicalView(db)} r ON r.id=messages.rowid
    JOIN retrieval_policy p ON p.record_id=r.id
    WHERE messages MATCH ? AND p.visibility='visible' AND p.is_meta=0 AND (? IS NULL OR source=?) ORDER BY rank, source, session, segment, start`
    )
    .all('"' + phrase.replaceAll('"', '""') + '"', source, source);
}

export function callRecords(db: DatabaseSync, session: string, callId: string, source = 'penguin') {
  if (source === 'penguin') {
    return db
      .prepare(
        `SELECT ${fields}, kind FROM records WHERE source=? AND session=? AND call_id=?
      ORDER BY segment,start`
      )
      .all(source, session, callId);
  }
  prepareDshViews(db, true);
  if (logicalView(db) === 'records') return [];
  return db
    .prepare(
      `SELECT ${fields}, c.kind FROM logical_records r JOIN record_calls c ON r.id=c.record_id
    WHERE r.source=? AND r.session=? AND c.call_id=? ORDER BY segment,start,c.kind`
    )
    .all(source, session, callId);
}

export { resolve } from '../evidence.js';
