import { readDelta, type Cursor } from './delta.js';
import { prepareHistory } from './schema.js';
import { messageUuid, recordWriter, normalizedProject } from './foundation.js';
import { adapterFor } from '../adapters/index.js';
import { lines } from '../adapters/contract.js';
import { regularFile } from '../adapters/discovery.js';
import { workspaceHint, type ParsedTranscript } from '../adapters/transcript.js';
import { subagentWriter } from './relationships.js';
import { type NativeRecord, select } from '../types.js';
import type { DatabaseSync } from 'node:sqlite';
import { prepareDshViews, logicalView } from '../dsh-seeds.js';
import { toolWriter } from '../tool-events.js';
import { prepareRetrieval, searchTable } from '../semantics.js';
import { fileProject, resolvedOwner, sameDirectory, sameWorkspace, withinWorkspace } from './scope.js';
import { planDiscovery, type ImportOptions } from './discovery.js';
import { lstatSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve as absolute } from 'node:path';

const hash = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
const fields = 'source, session, segment, start, end, sha256';

export function importDirectory(
  db: DatabaseSync, root: string, source = 'penguin', options: ImportOptions = {},
) {
  if (arguments.length > 4 || typeof options !== 'object')
    throw Error('Pass import settings as one options object, including workspace and changedPaths');
  const { warn = console.warn, cache, force, earlierRoots } = options;
  if (force && options.changedPaths) throw Error('Cannot force a partial scan');
  let { workspace } = options;
  const adapter = adapterFor(source);
  root = absolute(root);

  function ownsFile(workspace: string, file: string, key: string, observed?: BigIntStats) {
    const { ownerFile } = adapter;
    if (ownerFile && ownerFile(file) !== file) {
      // The same relative workflow path can occur in unrelated projects.
      // Check earlier roots even on a notification for only the later copy.
      const owns = (dir: string) => {
        const candidate = absolute(dir, key);
        const parent = ownerFile(candidate);
        try {
          return regularFile(dir, candidate) && regularFile(dir, parent) &&
            sameWorkspace(fileProject(adapter, parent), workspace);
        } catch {
          // A broken transcript cannot reserve this path for its root.
          warn('Skipped unreadable history with unverified workspace');
          return false;
        }
      };
      if (!owns(root)) return false;
      if (!earlierRoots?.some(owns)) return true;
      warn('Conflicting ' + source + ' sidecar in multiple roots, keeping the first root');
      return false;
    }
    const cwd = fileProject(adapter, file);
    const canonical = resolvedOwner(cwd);
    if (canonical && sameDirectory(canonical, workspace)) return true;
    if (cache && observed && cwd && canonical) cache.remember(source, file, observed, cwd);
    return false;
  }

  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT trace_import' : 'BEGIN IMMEDIATE');
  try {
    prepareHistory(db);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='archive_space'").get()) {
      const bound = select<{ workspace: string }>(
        db,
        'SELECT workspace FROM archive_space WHERE singleton=1',
      ).get()!.workspace;
      if (workspace && workspace !== bound) throw new Error('Mismatched workspace');
      workspace = bound;
    }
    const write = recordWriter(db);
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
    const clearIssue = db.prepare('DELETE FROM import_issues WHERE root=? AND source=? AND segment=?');
    const writeTools = toolWriter(db);
    const writeAgents = subagentWriter(db);
    const existing = db.prepare(
      'SELECT sha256 FROM raw_records WHERE source=? AND session=? AND segment=? AND start=?',
    );
    const headers = adapter.evidenceSegment && select<{ segment: string; end: number; sha256: string }>(db,
      'SELECT segment,end,sha256 FROM raw_records WHERE source=? AND session=? AND start=0');
    function evidence(session: string, segment: string) {
      if (!headers || !adapter.evidenceSegment) return { segment };
      const prior = headers.all(source, session);
      const name = adapter.evidenceSegment(root, segment, prior.map((row) => row.segment));
      return { segment: name, header: prior.find((row) => row.segment === name) };
    }
    const index = db.prepare('INSERT INTO messages_fts(rowid,body) VALUES(?,?)');
    const knownSpace = db.prepare('SELECT project_path FROM session_index WHERE source=? AND id=?');
    const seenSegment = db.prepare(
      'SELECT 1 FROM records WHERE source=? AND session=? AND segment=? AND project_path IS NOT NULL LIMIT 1',
    );
    const archivedInRange = db.prepare(
      'SELECT 1 FROM records WHERE source=? AND session=? AND segment=? AND start>=? AND start<? LIMIT 1',
    );
    const acceptedParent = db.prepare(
      `SELECT 1 FROM file_offsets f WHERE root=? AND source=? AND segment=?
       AND NOT EXISTS (SELECT 1 FROM import_issues i
         WHERE i.root=f.root AND i.source=f.source AND i.segment=f.segment)`,
    );
    const hooks = adapter.prepare?.(db);
    // Each RELEASE below commits that file when the caller has no enclosing transaction.
    if (!nested) db.exec('COMMIT');
    const units = planDiscovery(db, adapter, root, { ...options, workspace });
    let added = 0;
    function ingest(
      session: string, segment: string, start: number, raw: Buffer, row: NativeRecord,
      parsed: ParsedTranscript, inherited?: string,
    ) {
      let owner = workspaceHint(parsed);
      if (workspace && owner && !withinWorkspace(owner, workspace))
        throw new Error('Record belongs to another workspace');
      if (workspace && owner) owner = workspace;
      owner ??= inherited ?? null;
      // An explicit archive may receive two unrelated sessions with the same native ID.
      // Detect that ambiguity even if the first colliding raw line is byte-identical.
      if (owner) {
        const known = knownSpace.get(source, session)?.project_path;
        if (typeof known === 'string' && withinWorkspace(owner, known))
          owner = known;
        if (
          typeof known === 'string' &&
          normalizedProject(owner) !== known &&
          (start === 0 || !seenSegment.get(source, session, segment))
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
      const id = write({ source, session, segment, start, sha256: digest }, raw, row.type ?? null, parsed, owner);
      if (parsed.searchText) index.run(id, parsed.searchText);
      writeTools(id, parsed);
      writeAgents(id, session, parsed);
      added++;
    }
    for (const unit of units) {
      const { path: file, key, observed } = unit;
      db.exec('SAVEPOINT trace_file');
      const priorAdded = added;
      let authorized = !workspace;
      const retry = clearIssue.run(root, source, key);
      try {
        if (adapter.nativeRecords) {
          // Each native row carries its own workspace and immutable native coordinate.
          for (const item of adapter.nativeRecords(file, unit)) {
            const parsed = adapter.parse(item.row, item);
            if (workspace && !sameWorkspace(workspaceHint(parsed), workspace)) continue;
            ingest(item.session, unit.segment + '/' + item.segment, item.start, item.raw, item.row, parsed);
          }
          db.exec('RELEASE trace_file');
          continue;
        }
        // Discovery may race another writer. Only a cursor read in this
        // savepoint can authorize resuming or advancing a checkpoint.
        const cursor = cursorFor.get(root, source, key);
        let inherited: string | undefined;
        if (workspace) {
          const parent = adapter.parentTranscript?.(key);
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
          if (!cursor && !inherited && !ownsFile(workspace, file, key, observed)) {
            db.exec('ROLLBACK TO trace_file; RELEASE trace_file');
            continue;
          }
        }
        authorized = true;
        const sidecar = hooks?.sidecar?.(file, unit.segment);
        if (sidecar !== undefined) {
          added += sidecar;
          db.exec('RELEASE trace_file');
          continue;
        }
        const previous = cursor && evidence(cursor.session, unit.segment);
        // A failed full verification cannot be cleared by a matching tail.
        const delta = readDelta(file, cursor, force || !!retry.changes, previous?.header);
        if (!delta) {
          db.exec('RELEASE trace_file');
          continue;
        }
        const { bytes, base, localOffset, end } = delta;
        if (!cursor && oldCursor) {
          const previous = oldCursor.get(root, source, key);
          if (
            previous &&
            (end < previous.byte_end || hash(bytes.subarray(0, previous.byte_end)) !== previous.prefix_sha256)
          ) {
            throw new Error('Previously imported trace prefix changed (legacy cursor)');
          }
        }
        const session = cursor?.session ?? adapter.sessionId?.(unit.segment, bytes);
        if (!session) {
          db.exec('RELEASE trace_file');
          continue;
        }
        const segment = previous?.segment ?? evidence(session, unit.segment).segment;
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
          ingest(session, segment, start, raw, row, adapter.parse(row, { session, start }), inherited);
        }
        checkpoint.run(
          root,
          source,
          key,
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
          key,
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
  const current = db.prepare('SELECT body FROM messages_fts WHERE rowid=?');
  const index = db.prepare('INSERT OR REPLACE INTO messages_fts(rowid,body) VALUES(?,?)');
  const calls = select<{ id: number; source: string; session: string; segment: string; start: number; raw: Uint8Array }>(
    db,
    "SELECT id,source,session,segment,start,raw FROM records WHERE source='penguin' AND kind='tool_call'",
  );
  for (const key of calls.iterate()) {
    const { id, raw } = key;
    const row = JSON.parse(Buffer.from(raw).toString());
    const parsed = adapter.parse(row);
    if (!parsed.records.some((r) => r.kind === 'tool_call' && r.name)) continue;
    const prior = current.get(id);
    if (prior?.body === parsed.searchText) continue;
    index.run(id, parsed.searchText);
    if (!prior) db.prepare(`INSERT OR IGNORE INTO transcript_messages(record_id,hidden,meta,cwd,content_kind,uuid)
      VALUES(?,0,0,?,'tool_call',?)`).run(id, parsed.cwd, messageUuid(key));
  }
}

export function search(db: DatabaseSync, phrase: string, source: string | null = null) {
  const view = prepareRetrieval(db);
  const literal = /\p{Script=Han}/u.test(phrase);
  const table = searchTable(db);
  const match = literal ? 'instr(body,?)>0' : `${table} MATCH ?`;
  const order = literal ? '' : 'rank,';
  return db.prepare(
    `SELECT ${fields}, kind, body FROM ${table} JOIN ${view} r ON r.id=${table}.rowid
     JOIN retrieval_policy p ON p.record_id=r.id
     WHERE ${match} AND p.visibility='visible' AND p.is_meta=0 AND (? IS NULL OR source=?)
     ORDER BY ${order} source, session, segment, start`,
  ).all(literal ? phrase : '"' + phrase.replaceAll('"', '""') + '"', source, source);
}

export function callRecords(db: DatabaseSync, session: string, callId: string, source = 'penguin') {
  prepareDshViews(db, true);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='record_calls'").get())
    return db
      .prepare(
        `SELECT ${fields},kind FROM records WHERE source=? AND session=? AND call_id=? ORDER BY segment,start`,
      )
      .all(source, session, callId);
  return db
    .prepare(
      `SELECT ${fields}, c.kind FROM ${logicalView(db)} r JOIN record_calls c ON r.id=c.record_id
    WHERE r.source=? AND r.session=? AND c.call_id=? ORDER BY segment,start,c.kind`,
    )
    .all(source, session, callId);
}

export { resolve } from '../archive.js';
