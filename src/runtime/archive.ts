import { type Citation, type Locator, type MessageRef, type RunRef, select } from './types.js';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

// Legacy archives keep the original bytes in the records table.
function rawTable(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='raw_records'").get()
    ? 'raw_records'
    : 'records';
}

type Original = { raw: Uint8Array; sha256: string };
function checkedBytes(row: Original | undefined) {
  if (!row || createHash('sha256').update(row.raw).digest('hex') !== row.sha256)
    throw new Error('Invalid trace citation');
  return Buffer.from(row.raw);
}

export function message(row: Locator): MessageRef {
  const { source, session, segment, start, end, sha256 } = row;
  if (
    ![source, session, segment, sha256].every((v) => typeof v === 'string' && v) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end <= start ||
    start < 0
  ) {
    throw new Error('Incomplete evidence locator; select source,session,segment,start,end,sha256');
  }
  return { type: 'message', source, session, segment, start, end, sha256 };
}

export function resolve(db: DatabaseSync, row: Locator) {
  const { source, session, segment, start, end, sha256 } = message(row);
  const record = select<Original>(
    db,
    `SELECT raw,sha256 FROM ${rawTable(db)} WHERE source=? AND session=? AND segment=? AND start=? AND end=? AND sha256=?`,
  ).get(source, session, segment, start, end, sha256);
  return checkedBytes(record);
}

export function runBytes(db: DatabaseSync, ref: RunRef) {
  const row = select<{ raw: Uint8Array }>(
    db,
    'SELECT raw FROM workflow_versions WHERE session=? AND run_id=? AND segment=? AND sha256=?',
  ).get(ref.session, ref.runId, ref.segment, ref.sha256);
  if (ref.source !== 'claude' || !row || createHash('sha256').update(row.raw).digest('hex') !== ref.sha256) {
    throw new Error('Invalid workflow run citation');
  }
  return Buffer.from(row.raw);
}

export function* expand(db: DatabaseSync, ref: Citation) {
  if (ref.type === 'workflow-run') {
    yield runBytes(db, ref);
    return;
  }
  if (ref.type === 'message' || ref.type === undefined) {
    yield resolve(db, ref);
    return;
  }
  const sessionRef = ref.type === 'session';
  if (!sessionRef && ref.type !== 'workflow') throw new Error('Unknown evidence type');
  const members = sessionRef ? ref.ends : ref.members;
  if (!Array.isArray(members) || !members.length) throw new Error('Empty evidence');
  for (const member of members) {
    if (member.source !== ref.source || member.session !== ref.session)
      throw new Error('Mixed session evidence');
    const bytes = resolve(db, member);
    if (!sessionRef) {
      yield bytes;
      continue;
    }
    for (const row of select<Original>(
      db,
      `SELECT raw,sha256 FROM ${rawTable(db)} WHERE source=? AND session=? AND segment=? AND end<=?
        ORDER BY start`,
    ).iterate(member.source, member.session, member.segment, member.end))
      yield checkedBytes(row);
  }
}
export function resolveRef(db: DatabaseSync, ref: string) {
  if (ref.startsWith('obelisk://workflow/')) {
    const hit = select<{ raw: Uint8Array; sha256: string }>(
      db,
      `SELECT v.raw,v.sha256 FROM workflow_refs f
        JOIN workflow_versions v USING(segment,sha256) WHERE f.stable_ref=?`,
    ).get(ref);
    if (!hit || createHash('sha256').update(hit.raw).digest('hex') !== hit.sha256)
      throw new Error('Invalid workflow evidence');
    return Buffer.from(hit.raw);
  }
  const row = select<Original>(db, `SELECT raw,sha256 FROM ${rawTable(db)} WHERE stable_ref=?`).get(ref);
  if (!row) throw new Error('Unknown evidence reference');
  return checkedBytes(row);
}
