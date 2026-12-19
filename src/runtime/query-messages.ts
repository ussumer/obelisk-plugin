import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { timeBound } from './query-filters.js';
import { select } from './types.js';

type Cursor = { timestamp: string | null; uuid: string };
type Owner = { source: string; project_path: string | null };
type Message = Record<string, SQLOutputValue> & Cursor & Owner & {
  session_id: string; stable_ref: string; parent_uuid: string | null;
  agent_id: string | null; visibility: string; content_type: string;
};
type Flags = { includeInactive?: boolean; includeMeta?: boolean; source?: string; projectPath?: string };
type Options = Flags & {
  uuid?: string; around?: string; sessionId?: string; includeSession?: boolean;
  beforeCount?: number; afterCount?: number; relation?: 'timeline' | 'parents';
  before?: string; after?: string; limit?: number; agentId?: string | null;
  cursor?: Cursor; contentTypes?: string[];
};
const nonempty = (s: unknown) => typeof s === 'string' && s.trim().length > 0;
const time = "coalesce(timestamp,'')";
export const messageColumns = `uuid,parent_uuid,session_id,agent_id,timestamp,role,type,content_type,text,model,cwd,
  input_tokens,output_tokens,is_meta,is_sidechain,visibility,source,stable_ref,project_path,native_id`;

function validate(o: Options) {
  const modes = (['sessionId', 'around', 'uuid'] as const).filter(key => Object.hasOwn(o, key));
  if (modes.length !== 1) throw TypeError('messages requires exactly one of uuid, around or sessionId');
  const mode = modes[0];
  const extra = mode === 'sessionId' ? ['before', 'after', 'limit', 'cursor', 'source', 'projectPath', 'agentId']
    : mode === 'around' ? ['beforeCount', 'afterCount', 'relation'] : [];
  const flags = ['includeSession', 'includeMeta', 'includeInactive'] as const;
  const allowed = new Set([mode, ...extra, ...flags, 'contentTypes']);
  for (const key of Object.keys(o))
    if (!allowed.has(key)) throw TypeError(`Unsupported messages option ${key} for ${mode}`);
  for (const key of flags)
    if (o[key] !== undefined && typeof o[key] !== 'boolean') throw TypeError(`${key} must be boolean`);
  for (const key of [mode, 'before', 'after', 'source', 'projectPath'] as const)
    if ((key === mode || o[key] !== undefined) && !nonempty(o[key])) throw TypeError(`Invalid ${key}`);
  const { contentTypes, cursor, agentId, relation = 'timeline' } = o;
  if (contentTypes !== undefined && (!Array.isArray(contentTypes) || !contentTypes.length || !contentTypes.every(nonempty)))
    throw TypeError('Expected nonempty contentTypes array of strings');
  if (cursor !== undefined && (!cursor || !nonempty(cursor.uuid) ||
    (cursor.timestamp !== null && typeof cursor.timestamp !== 'string'))) throw TypeError('Invalid messages cursor');
  if (agentId != null && typeof agentId !== 'string') throw TypeError('Invalid agentId');
  if (relation !== 'timeline' && relation !== 'parents') throw TypeError('Invalid relation');
  const { beforeCount = 3, afterCount = relation === 'parents' ? 0 : 3, limit = 20 } = o;
  for (const [key, n] of Object.entries({ beforeCount, afterCount, limit }))
    if (!Number.isInteger(n) || n < 0 || n > 500) throw RangeError(`messages ${key} must be an integer from 0 to 500, got ${n}`);
  if (relation === 'parents' && afterCount) throw RangeError('parents requires afterCount 0');
  if (beforeCount + afterCount >= 500) throw RangeError('Window including anchor exceeds 500 messages');
  return { beforeCount, afterCount, limit };
}

export function messageQueries(db: DatabaseSync, resolve: (ref: string) => Buffer, opened?: Set<string>) {
  function lookup(ref: string, opts: Flags) {
    const key = ref.startsWith('obelisk://record/') ? 'stable_ref' : 'uuid';
    const row = select<Message>(db, `SELECT ${messageColumns} FROM all_messages WHERE ${key}=?`).get(ref);
    return row && visible(row, opts) ? row : null;
  }

  function visible(row: Message, opts: Flags) {
    return row.visibility === 'visible' || (opts.includeInactive === true && row.visibility === 'inactive');
  }

  function session(id: string, owner: Owner) {
    return db.prepare('SELECT * FROM sessions WHERE source=? AND id=? AND project_path IS ?')
      .get(owner.source, id, owner.project_path) ?? null;
  }

  function ownerFor(id: string, opts: Flags) {
    const where = ['session=?'];
    const args = [id];
    if (opts.source) { where.push('source=?'); args.push(opts.source); }
    if (opts.projectPath) { where.push('project_path=?'); args.push(opts.projectPath); }
    const matches = select<Owner>(db, `SELECT DISTINCT source,project_path FROM logical_records
      WHERE ${where.join(' AND ')} LIMIT 2`).all(...args);
    if (matches.length > 1) throw Error('Ambiguous sessionId, specify source and projectPath');
    return matches[0];
  }

  function timeline(id: string, owner: Owner, o: Options, limit: number, previous = false) {
    const where = ['source=?', 'session_id=?', 'project_path IS ?',
      o.includeInactive === true ? "visibility IN ('visible','inactive')" : "visibility='visible'"];
    const args: SQLInputValue[] = [owner.source, id, owner.project_path];
    function add(condition: string, ...values: SQLInputValue[]) {
      where.push(condition);
      args.push(...values);
    }
    if (!o.includeMeta) add('is_meta=0');
    if (o.contentTypes) add('content_type IN (SELECT value FROM json_each(?))', JSON.stringify(o.contentTypes));
    if (o.agentId !== undefined) add('agent_id IS ?', o.agentId);
    if (o.after) add('timestamp>?', timeBound(o.after));
    if (o.before) add('timestamp<?', timeBound(o.before));
    if (o.cursor) add(`(${time},uuid) ${previous ? '<' : '>'} (?,?)`, o.cursor.timestamp ?? '', o.cursor.uuid);
    const order = previous ? 'DESC' : 'ASC';
    // Sort narrow keys first so the full body and parent lookup are only
    // needed for the requested page.
    const sort = `${time} ${order},uuid ${order}`;
    return select<Message>(db, `SELECT ${messageColumns} FROM (
      SELECT record_id FROM all_messages WHERE ${where.join(' AND ')} ORDER BY ${sort} LIMIT ?
    ) CROSS JOIN all_messages USING(record_id) ORDER BY ${sort}`).all(...args, limit);
  }

  // Compatibility walks tolerate cycles. Bounded walks must prove whether
  // another eligible ancestor exists, even across filtered bridge records.
  function ancestors(anchor: Message, o: Options, count?: number) {
    const rows: Message[] = [];
    const seen = new Set([anchor.uuid]);
    const parent = select<Message>(db, `SELECT ${messageColumns} FROM all_messages WHERE uuid=?`);
    let id = anchor.parent_uuid;
    while (id) {
      if (seen.has(id)) {
        if (count !== undefined) throw Error('Cyclic parent path');
        break;
      }
      const row = parent.get(id);
      if (!row) break;
      if (count !== undefined && seen.size > 10000) throw Error('Parent traversal exceeded 10000 records');
      seen.add(id);
      id = row.parent_uuid;
      if (!visible(row, o) || (!o.includeMeta && row.is_meta) ||
          (o.contentTypes && !o.contentTypes.includes(row.content_type))) continue;
      rows.push(row);
      if (count !== undefined && rows.length > count) break;
    }
    return rows;
  }

  function messages(input: string | Options) {
    const o = typeof input === 'string' ? { uuid: input } : { ...input };
    const { beforeCount, afterCount, limit } = validate(o);
    if (o.sessionId) {
      const owner = ownerFor(o.sessionId, o);
      const rows = owner ? timeline(o.sessionId, owner, o, limit + 1) : [];
      const hasMore = rows.length > limit;
      if (hasMore) rows.pop();
      const last = rows.at(-1);
      return {
        anchor: null, messages: rows, hasMore,
        session: owner && o.includeSession ? session(o.sessionId, owner) : null,
        nextCursor: hasMore && last ? { timestamp: last.timestamp, uuid: last.uuid } : null,
      };
    }
    const anchor = lookup(o.uuid ?? o.around!, o);
    if (!anchor) return null;
    function neighbors(row: Message, count: number, previous: boolean) {
      if (!o.around || !count) return [];
      if (o.relation === 'parents') return ancestors(row, o, count);
      return timeline(row.session_id, row, { ...o, agentId: row.agent_id, cursor: row }, count + 1, previous);
    }
    const earlier = neighbors(anchor, beforeCount, true);
    const later = neighbors(anchor, afterCount, false);
    return {
      anchor, messages: [...earlier.slice(0, beforeCount).reverse(), anchor, ...later.slice(0, afterCount)],
      hasMore: earlier.length > beforeCount || later.length > afterCount, nextCursor: null,
      session: o.includeSession ? session(anchor.session_id, anchor) : null,
    };
  }

  function context(ref: string, opts: Flags = {}) {
    const message = lookup(ref, opts);
    if (!message) return null;
    const { source, session_id, agent_id, project_path } = message;
    const subagent = agent_id ? db.prepare(`SELECT * FROM subagents
      WHERE source=? AND agent_id=? AND project_path IS ?`).get(source, agent_id, project_path) ?? null : null;
    const workflow = source === 'claude' ? db.prepare(`SELECT w.* FROM workflows w
      JOIN workflow_agents a USING(source,stable_ref) WHERE a.agent_session_id=? AND a.project_path IS ?`)
      .get(session_id, project_path) ?? null : null;
    return { message, session: session(session_id, message), subagent, workflow,
      parentChain: ancestors(message, { includeInactive: opts.includeInactive, includeMeta: true }).reverse() };
  }

  function trace(ref: string, opts: Flags = {}) {
    const row = lookup(ref, opts);
    return row ? [...ancestors(row, { includeInactive: opts.includeInactive, includeMeta: true }).reverse(), row] : [];
  }

  function thread(id: string, opts: Flags = {}) {
    const owner = ownerFor(id, opts);
    const { includeMeta, includeInactive } = opts;
    return owner ? timeline(id, owner, { includeMeta, includeInactive }, -1) : [];
  }

  function raw(ref: string, opts: Flags & { offset?: number; limit?: number } = {}) {
    const { offset = 0, limit = 10000 } = opts;
    if (![offset, limit].every(n => Number.isSafeInteger(n) && n >= 0)) throw RangeError('Invalid raw offset or limit');
    const row = lookup(ref, opts);
    if (!row) return null;
    const line = resolve(row.stable_ref).toString('utf8').replace(/\r?\n$/, '');
    // A preview isn't a full read, even though resolving it verified the entire record.
    if (offset === 0 && limit >= line.length) opened?.add(row.stable_ref);
    return { text: line.slice(offset, offset + limit), totalLength: line.length, offset, limit,
      hasMore: offset + limit < line.length, visibility: row.visibility };
  }

  return { messages, context, raw, trace, thread };
}
