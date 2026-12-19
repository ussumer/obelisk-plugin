import { posix, win32 } from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withinWorkspace } from './scope.js';
import { workspaceHint, type ParsedTranscript } from '../adapters/transcript.js';
import { mirrorKeys } from '../semantics.js';

type Key = {
  id?: number;
  source: string;
  session: string;
  segment: string;
  start: number;
  sha256: string;
};

export function normalizedProject(nativePath: string | null) {
  return nativePath && (/^[A-Za-z]:[\\/]/.test(nativePath) || nativePath.startsWith('\\\\'))
    ? win32.normalize(nativePath)
    : nativePath
      ? posix.normalize(nativePath)
      : null;
}

export function stableReference({ source, session, segment, start, sha256 }: Key) {
  const digest = createHash('sha256')
    .update(JSON.stringify([source, session, segment, start, sha256]))
    .digest('base64url');
  return 'obelisk://record/' + digest;
}

// Keep a separate string only where searchable content differs from the
// message. A pure invocation is searchable but has no conversational text.
export function transcriptFields(parsed: ParsedTranscript) {
  const identity = [parsed.cwd, parsed.nativeId ?? null, parsed.parentId ?? null];
  let kind = parsed.records[0]?.kind ?? null;
  let output: string | undefined;
  for (const event of parsed.records) {
    if (event.kind === 'message' || event.kind === 'summary')
      return [...identity, event.kind, event.text === parsed.searchText ? null : event.text];
    if (event.kind === 'tool_call') kind = 'tool_call';
    if (event.kind === 'tool_result')
      output = output === undefined ? event.content : output + '\n' + event.content;
  }
  return [...identity, output === undefined ? kind : 'tool_result',
    output === undefined || output === parsed.searchText ? null : output];
}

// A message is addressed by its source coordinate, independent of the
// database rowid and of the digest used to verify the archived evidence.
export function messageUuid({ source, session, segment, start }: Pick<Key, 'source' | 'session' | 'segment' | 'start'>) {
  const bytes = createHash('sha256').update(JSON.stringify([source, session, segment, start])).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80; // UUIDv8
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.toString('hex', 0, 16);
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}

export function usageFields(p?: ParsedTranscript) {
  const { model, inputTokens, outputTokens } = p?.usage ?? {};
  const usageId = inputTokens != null || outputTokens != null ? p?.usageId : null;
  return [model ?? null, inputTokens ?? null, outputTokens ?? null, usageId || null, Number(!!p?.sidechain)];
}

// No message row for a header or approval. Bodyless control records still
// need their policy flags so they stay out of context windows and tool views.
export function transcriptWriter(db: DatabaseSync) {
  const message = db.prepare(`INSERT INTO transcript_messages
    (record_id,hidden,meta,cwd,native_id,parent_id,content_kind,text_override,
     uuid,model,input_tokens,output_tokens,usage_id,sidechain)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const mirror = db.prepare(`INSERT INTO codex_mirrors
    (record_id,session,role,form,text_key,prompt_key) VALUES(?,?,?,?,?,?)`);
  return (id: number | bigint, key: Key, p: ParsedTranscript) => {
    const { source, session } = key;
    const a = p.annotation;
    if (!p.searchText && !a?.hidden && !a?.meta) return;
    message.run(id, Number(!!a?.hidden), Number(!!a?.meta), ...transcriptFields(p), messageUuid(key), ...usageFields(p));
    if (source === 'codex' && a?.form && p.nativeRole)
      mirror.run(id, session, p.nativeRole, ...mirrorKeys(p));
  };
}

// Called inside the same savepoint as the FTS and tool projections. Never
// update raw_records, even when the session's workspace arrives later.
export function recordWriter(db: DatabaseSync) {
  const insert = db.prepare(`INSERT INTO raw_records
    (id,source,session,segment,start,end,sha256,raw,stable_ref) VALUES(?,?,?,?,?,?,?,?,?)`);
  const meta = db.prepare(`INSERT INTO record_meta
    (record_id,ingest_seq,project_path,timestamp,envelope,kind,native_role,role)
    VALUES(?,?,?,?,?,?,?,?)`);
  const transcript = transcriptWriter(db);
  const session = db.prepare(`INSERT INTO session_index VALUES(?,?,?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET
    project_path=coalesce(session_index.project_path,excluded.project_path),git_branch=coalesce(excluded.git_branch,session_index.git_branch),
    started_at=coalesce(min(session_index.started_at,excluded.started_at),session_index.started_at,excluded.started_at),
    ended_at=coalesce(max(session_index.ended_at,excluded.ended_at),session_index.ended_at,excluded.ended_at) RETURNING project_path`);
  const change = db.prepare(
    'INSERT INTO ingest_changes(kind,stable_ref,source,session,project_path) VALUES(?,?,?,?,?)',
  );
  const known = db.prepare('SELECT project_path FROM session_index WHERE source=? AND id=?');
  const assign = db.prepare(`UPDATE record_meta SET project_path=? WHERE project_path IS NULL
    AND record_id IN (SELECT id FROM raw_records WHERE source=? AND session=?)`);
  return (key: Key, raw: Uint8Array, envelope: string | null, p: ParsedTranscript, owner = workspaceHint(p)) => {
    const { source, session: id, segment, start, sha256 } = key;
    const ref = stableReference(key);
    const ms = Date.parse(p.timestamp ?? '');
    const time = Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    const project = normalizedProject(owner);
    const late = project && known.get(source, id)?.project_path === null;
    const path = session.get(source, id, project, p.gitBranch, time, time)!.project_path;
    if (late && assign.run(path, source, id).changes)
      change.run('session-attributed', null, source, id, path);
    const space =
      project && typeof path === 'string' && withinWorkspace(project, path) ? path : (project ?? path);
    const seq = change.run('record', ref, source, id, space).lastInsertRowid;
    const record = insert.run(
      key.id ?? null,
      source,
      id,
      segment,
      start,
      start + raw.length,
      sha256,
      raw,
      ref,
    ).lastInsertRowid;
    meta.run(record, seq, space, time, envelope, p.nativeType ?? null, p.nativeRole, p.speaker);
    transcript(record, key, p);
    return record;
  };
}
