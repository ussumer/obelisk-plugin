import type { WorkspaceCache } from './workspace-cache.js';
import { matchesCursor, readDelta, type Cursor } from './delta.js';
import { foundation, normalizedProject } from './foundation.js';
import { adapterFor } from '../adapters/index.js';
import type { Projection } from '../adapters/contract.js';
import { type NativeRecord, select } from '../types.js';
import type { DatabaseSync } from 'node:sqlite';
import { setupDshViews, prepareDshViews, logicalView } from '../dsh-seeds.js';
import { prepareToolFacts } from '../tool-events.js';
import { prepareRetrieval, prepareSemantics } from '../semantics.js';
import { fileProject, resolvedOwner, sameDirectory, sameWorkspace, withinWorkspace } from './scope.js';
import { segments, lines } from './sources.js';
import { lstatSync, statSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve as absolute, relative, sep } from 'node:path';

const hash = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
const fields = 'source, session, segment, start, end, sha256';

export function importDirectory(
  db: DatabaseSync,
  root: string,
  source = 'penguin',
  warn: (message: string) => void = console.warn,
  workspace?: string,
  files?: Iterable<string>,
  cache?: WorkspaceCache,
  scanCounts?: { files: number },
) {
  const adapter = adapterFor(source);
  root = absolute(root);
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT trace_import' : 'BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS file_offsets (
        root TEXT,source TEXT,segment TEXT,session TEXT,byte_end INTEGER,tail_hash TEXT,file_size INTEGER,modified TEXT,identity TEXT,
        PRIMARY KEY(root,source,segment));
      CREATE TABLE IF NOT EXISTS import_issues (
        root TEXT, source TEXT, segment TEXT, message TEXT NOT NULL,
        PRIMARY KEY(root,source,segment));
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
    `);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='archive_space'").get()) {
      const bound = select<{ workspace: string }>(
        db,
        'SELECT workspace FROM archive_space WHERE singleton=1',
      ).get()!.workspace;
      if (workspace && workspace !== bound) throw new Error('Mismatched workspace');
      workspace = bound;
    }
    const materialize = foundation(db);
    setupDshViews(db);
    const cursorFor = select<Cursor>(
      db,
      'SELECT * FROM file_offsets WHERE root=? AND source=? AND segment=?',
    );
    const oldCursor = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='import_cursors'")
      .get()
      ? select<{ byte_end: number; prefix_sha256: string }>(
          db,
          'SELECT byte_end,prefix_sha256 FROM import_cursors WHERE root=? AND source=? AND segment=?',
        )
      : null;
    const checkpoint = db.prepare('INSERT OR REPLACE INTO file_offsets VALUES(?,?,?,?,?,?,?,?,?)');
    const addToolFacts = prepareToolFacts(db);
    const classify = prepareSemantics(db);
    const existing = db.prepare(
      'SELECT sha256 FROM records WHERE source=? AND session=? AND segment=? AND start=?',
    );
    const insert = db.prepare(
      'INSERT INTO records(source,session,segment,start,end,sha256,timestamp,envelope,kind,call_id,raw) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    );
    const index = db.prepare('INSERT INTO messages(rowid,body) VALUES(?,?)');
    const addLink = db.prepare('INSERT OR IGNORE INTO record_calls VALUES(?,?,?)');
    const knownSpace = db.prepare('SELECT project_path FROM sessions WHERE source=? AND id=?');
    const seenSegment = db.prepare(
      'SELECT 1 FROM records WHERE source=? AND session=? AND segment=? AND project_path IS NOT NULL LIMIT 1',
    );
    const archivedInRange = db.prepare(
      'SELECT 1 FROM records WHERE source=? AND session=? AND segment=? AND start>=? AND start<? LIMIT 1',
    );
    const pendingIssue = db.prepare('SELECT 1 FROM import_issues WHERE root=? AND source=? AND segment=?');
    const acceptedParent = db.prepare(
      `SELECT 1 FROM file_offsets f WHERE root=? AND source=? AND segment=?
       AND NOT EXISTS (SELECT 1 FROM import_issues i
         WHERE i.root=f.root AND i.source=f.source AND i.segment=f.segment)`,
    );
    const hooks = adapter.prepare?.(db);
    // Each RELEASE below commits that file when the caller has no enclosing transaction.
    if (!nested) db.exec('COMMIT');
    // Full discovery checks each candidate against a read-only snapshot of the existing
    // metadata. The slow path reads the live cursor again inside its file transaction.
    const scanning = cache && !files && !adapter.nativeRecords;
    const cursors = scanning ? new Map(
      select<Cursor & { segment: string }>(db, 'SELECT * FROM file_offsets WHERE root=? AND source=?')
        .all(root, source).map(row => [row.segment, row]),
    ) : undefined;
    const issues = scanning ? new Set(
      select<{ segment: string }>(db, 'SELECT segment FROM import_issues WHERE root=? AND source=?')
        .all(root, source).map(row => row.segment),
    ) : undefined;
    let added = 0;
    function ingest(
      session: string, segment: string, start: number, raw: Buffer, row: NativeRecord,
      projection: Projection, inherited?: string,
    ) {
      if (workspace && projection.projectPath && !withinWorkspace(projection.projectPath, workspace))
        throw new Error('Record belongs to another workspace');
      if (workspace && projection.projectPath) projection.projectPath = workspace;
      projection.projectPath ??= inherited ?? null;
      // An explicit archive may receive two unrelated sessions with the same native ID.
      // Detect that ambiguity even if the first colliding raw line is byte-identical.
      if (projection.projectPath) {
        const known = knownSpace.get(source, session)?.project_path;
        if (typeof known === 'string' && withinWorkspace(projection.projectPath, known))
          projection.projectPath = known;
        if (
          typeof known === 'string' &&
          normalizedProject(projection.projectPath) !== known &&
          !seenSegment.get(source, session, segment)
        )
          throw new Error('Conflicting workspace for native session ID; use a separate project archive');
      }
      const digest = hash(raw);
      const key = [source, session, segment, start];
      const prior = existing.get(...key);
      if (prior) {
        if (prior.sha256 !== digest) throw new Error(`Trace changed at byte ${start}`);
        return;
      }
      const { kind, timestamp, links, body } = projection;
      const { lastInsertRowid } = insert.run(
        ...key,
        start + raw.length,
        digest,
        timestamp ?? null,
        row.type ?? null,
        kind ?? null,
        links[0]?.id ?? null,
        raw,
      );
      materialize({ id: lastInsertRowid, source, session, segment, start, sha256: digest }, projection);
      addToolFacts(lastInsertRowid, source, row);
      for (const { id, kind } of links) addLink.run(lastInsertRowid, id, kind);
      if (body) {
        index.run(lastInsertRowid, body);
        classify(lastInsertRowid, source, session, projection, body);
      }
      added++;
    }
    for (const file of files ?? segments(root, source)) {
      if (scanCounts) scanCounts.files++;
      const path = relative(root, file).split(sep).join('/');
      const segment = adapter.segmentName?.(path) ?? path;
      let observed: BigIntStats | undefined;
      // A parent transcript, workflow sidecar or native store needs its own discovery rules.
      if (cache && workspace && !adapter.nativeRecords && !adapter.parentTranscript?.(path) &&
          (adapter.ownerFile?.(file) ?? file) === file &&
          !(issues ? issues.has(segment) : pendingIssue.get(root, source, segment))) {
        try {
          observed = statSync(file, { bigint: true });
        } catch {
          // The authoritative import path handles disappearance and permission errors.
        }
        if (observed) {
          const cursor = cursors ? cursors.get(segment) : cursorFor.get(root, source, segment);
          if (cursor && matchesCursor(observed, cursor)) continue;
          if (!cursor && scanning && cache.excludes(source, file, observed, workspace)) continue;
        }
      }
      db.exec('SAVEPOINT trace_file');
      const priorAdded = added;
      let authorized = !workspace;
      db.prepare('DELETE FROM import_issues WHERE root=? AND source=? AND segment=?').run(
        root,
        source,
        segment,
      );
      try {
        if (adapter.nativeRecords) {
          // Each native row carries its own workspace and immutable native coordinate.
          for (const item of adapter.nativeRecords(file)) {
            const projection = adapter.normalize(item.row);
            if (workspace && !sameWorkspace(projection.projectPath, workspace)) continue;
            ingest(item.session, path + '/' + item.segment, item.start, item.raw, item.row, projection);
          }
          db.exec('RELEASE trace_file');
          continue;
        }
        const cursor = cursorFor.get(root, source, segment);
        let inherited: string | undefined;
        if (workspace) {
          const parent = adapter.parentTranscript?.(path);
          // A parent can arrive after a child has already established its own cursor.
          // Discovery visits the main transcript before descending into its subagents.
          // Only a successfully imported file at this exact location can vouch for a child.
          if (parent) {
            const parentFile = absolute(root, parent);
            const stat = lstatSync(parentFile, { throwIfNoEntry: false });
            if (stat?.isFile() && acceptedParent.get(root, source, parent)) inherited = workspace;
            else if (stat && (!stat.isFile() || fileProject(adapter, parentFile))) {
              db.exec('ROLLBACK TO trace_file; RELEASE trace_file');
              continue;
            }
          }
          if (!cursor && !inherited) {
            const owner = fileProject(adapter, adapter.ownerFile?.(file) ?? file);
            const canonical = resolvedOwner(owner);
            if (!canonical || !sameDirectory(canonical, workspace)) {
              // Cache only a stable file with a positively resolved foreign owner.
              if (scanning && cache && observed && owner && canonical)
                cache.remember(source, file, observed, owner);
              db.exec('ROLLBACK TO trace_file; RELEASE trace_file');
              continue;
            }
          }
        }
        authorized = true;
        const sidecar = hooks?.sidecar?.(file, segment);
        if (sidecar !== undefined) {
          added += sidecar;
          db.exec('RELEASE trace_file');
          continue;
        }
        const delta = readDelta(file, cursor);
        if (!delta) {
          db.exec('RELEASE trace_file');
          continue;
        }
        const { bytes, base, localOffset, end } = delta;
        if (!cursor && oldCursor) {
          const previous = oldCursor.get(root, source, segment);
          if (
            previous &&
            (end < previous.byte_end || hash(bytes.subarray(0, previous.byte_end)) !== previous.prefix_sha256)
          ) {
            throw new Error('Previously imported trace prefix changed (legacy cursor)');
          }
        }
        const session = cursor?.session ?? adapter.sessionId?.(segment, bytes);
        if (!session) {
          db.exec('RELEASE trace_file');
          continue;
        }
        const from = delta.fullCheck ? 0 : localOffset;
        const entries =
          adapter.readLines?.(bytes, from, (localStart, localEnd, blank) => {
            const start = base + localStart;
            const stop = base + localEnd;
            // A replacement may have turned an already archived line into malformed JSON or whitespace.
            if (
              delta.fullCheck &&
              localStart < localOffset &&
              archivedInRange.get(source, session, segment, start, stop)
            )
              throw new Error(`Trace changed at byte ${start}`);
            if (blank) return;
            if (!seenSegment.get(source, session, segment))
              throw new Error(`Invalid record at byte ${start} before workspace attribution`);
            warn(`Skipped malformed record in ${file} at bytes [${start}, ${stop})`);
          }) ?? lines(bytes, from);
        for (const entry of entries) {
          const { row, raw } = entry;
          const start = base + entry.start;
          ingest(session, segment, start, raw, row, adapter.normalize(row), inherited);
        }
        checkpoint.run(
          root,
          source,
          segment,
          session,
          base + end,
          delta.tailHash,
          delta.size,
          delta.modified,
          delta.identity,
        );
        hooks?.finish?.(session, segment);
        db.exec('RELEASE trace_file');
      } catch (error) {
        db.exec('ROLLBACK TO trace_file; RELEASE trace_file');
        added = priorAdded;
        if (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE'))
          throw error;
        if (!authorized) {
          warn('Skipped unreadable history with unverified workspace');
          continue;
        }
        db.prepare('INSERT OR REPLACE INTO import_issues VALUES(?,?,?,?)').run(
          root,
          source,
          segment,
          String(error),
        );
        warn(`Skipped ${file}: ${String(error)}`);
      }
    }
    if (nested) db.exec('RELEASE trace_import');
    return added;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO trace_import; RELEASE trace_import' : 'ROLLBACK');
    throw error;
  }
}

// Called inside the explicit migrate transaction, including when the source logs are gone.
export function migratePenguinToolNames(db: DatabaseSync) {
  const adapter = adapterFor('penguin');
  const classify = prepareSemantics(db);
  const current = db.prepare('SELECT body FROM messages WHERE rowid=?');
  const index = db.prepare('INSERT OR REPLACE INTO messages(rowid,body) VALUES(?,?)');
  const calls = select<{ id: number; session: string; raw: Uint8Array }>(
    db,
    "SELECT id, session, raw FROM records WHERE source='penguin' AND kind='tool_call'",
  );
  for (const { id, session, raw } of calls.iterate()) {
    const row = JSON.parse(Buffer.from(raw).toString());
    if (row.payload?.type !== 'tool_call' || typeof row.payload.name !== 'string' || !row.payload.name) continue;
    const projection = adapter.normalize(row);
    const prior = current.get(id);
    if (prior?.body === projection.body) continue;
    index.run(id, projection.body);
    // A name-only call previously had neither an FTS row nor a retrieval-policy entry.
    if (!prior) classify(id, 'penguin', session, projection, projection.body);
  }
}

export function search(db: DatabaseSync, phrase: string, source: string | null = null) {
  const view = prepareRetrieval(db);
  const literal = /\p{Script=Han}/u.test(phrase);
  const match = literal ? 'instr(body,?)>0' : 'messages MATCH ?';
  const order = literal ? '' : 'rank,';
  return db.prepare(
    `SELECT ${fields}, kind, body FROM messages JOIN ${view} r ON r.id=messages.rowid
     JOIN retrieval_policy p ON p.record_id=r.id
     WHERE ${match} AND p.visibility='visible' AND p.is_meta=0 AND (? IS NULL OR source=?)
     ORDER BY ${order} source, session, segment, start`,
  ).all(literal ? phrase : '"' + phrase.replaceAll('"', '""') + '"', source, source);
}

export function callRecords(db: DatabaseSync, session: string, callId: string, source = 'penguin') {
  prepareDshViews(db, true);
  if (
    logicalView(db) === 'records' ||
    !db.prepare("SELECT 1 FROM sqlite_master WHERE name='record_calls'").get()
  )
    return db
      .prepare(
        `SELECT ${fields},kind FROM records WHERE source=? AND session=? AND call_id=? ORDER BY segment,start`,
      )
      .all(source, session, callId);
  return db
    .prepare(
      `SELECT ${fields}, c.kind FROM logical_records r JOIN record_calls c ON r.id=c.record_id
    WHERE r.source=? AND r.session=? AND c.call_id=? ORDER BY segment,start,c.kind`,
    )
    .all(source, session, callId);
}

export { resolve } from '../archive.js';
