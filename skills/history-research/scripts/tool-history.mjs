import { sessionCatalog } from './sessions.mjs';
import { toolEvents } from './tool-events.mjs';

const fields = 'r.source,r.session,r.segment,r.start,r.end,r.sha256,r.timestamp';

export function toolHistory(db,visible,message) {
  const tables = `FROM tool_facts f JOIN ${visible} r ON r.id=f.record_id
    LEFT JOIN retrieval_policy p ON p.record_id=r.id`;
  const eligible = "coalesce(p.visibility,'visible')='visible'";
  function detail(row) {
    const fact = toolEvents(row.source,JSON.parse(Buffer.from(row.raw)))[row.ordinal];
    return {...fact,citation:message(row),timestamp:row.timestamp};
  }
  function select(options,predicate,bindings,latest,defaultLimit) {
    const filters = {source:'r.source=?',sessionId:'r.session=?',after:'julianday(r.timestamp)>julianday(?)',
      before:'julianday(r.timestamp)<julianday(?)',project:'s.project LIKE ?',projectPath:'s.project_path=?',
      branch:'s.git_branch=?'};
    const clauses = [predicate,eligible];
    for (const [key,value] of Object.entries(options)) {
      if (key === 'limit') continue;
      if (!Object.hasOwn(filters,key)) throw new Error(`Unsupported tool history option: ${key}`);
      clauses.push(filters[key]);
      bindings.push(value);
    }
    const limit = options.limit ?? defaultLimit;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected nonnegative limit');
    const scoped = ['project','projectPath','branch'].some(k=>Object.hasOwn(options,k));
    return db.prepare(`${scoped ? sessionCatalog(visible) : ''} SELECT ${fields},r.raw,f.ordinal ${tables}
      ${scoped ? 'JOIN catalog s ON s.source=r.source AND s.id=r.session' : ''}
      WHERE ${clauses.join(' AND ')} ORDER BY julianday(r.timestamp) ${latest ? 'DESC' : 'ASC'},
      r.source,r.session,r.segment,r.start,f.ordinal LIMIT ?`).all(...bindings,limit);
  }
  function failures(opts={}) {
    const options = typeof opts === 'string' ? {sessionId:opts} : opts;
    const rows = select(options,'f.failed=1',[],true,50);
    const calls = db.prepare(`SELECT ${fields},r.raw,f.ordinal ${tables} WHERE ${eligible} AND r.source=? AND
      r.session=? AND f.call_id=? AND f.kind='call' AND (r.segment,r.start)<=(?,?)
      ORDER BY r.segment DESC,r.start DESC LIMIT 1`);
    const next = db.prepare(`SELECT ${fields},m.body AS text FROM ${visible} r JOIN messages m ON m.rowid=r.id
      JOIN retrieval_policy p ON p.record_id=r.id WHERE ${eligible} AND r.source=? AND r.session=?
      AND julianday(r.timestamp)>julianday(?) ORDER BY julianday(r.timestamp),r.segment,r.start LIMIT 3`);
    return rows.map(r=>{
      const result = detail(r);
      const parent = calls.get(r.source,r.session,result.id,r.segment,r.start);
      return {result,toolCall:parent ? detail(parent) : null,session:{source:r.source,id:r.session},
        nextMessages:next.all(r.source,r.session,r.timestamp)};
    });
  }
  function fileHistory(path,options={}) {
    return select(options,'f.file_path=?',[path],false,200).map(r=>({
      toolCall:detail(r),session:{source:r.source,id:r.session},timestamp:r.timestamp,
    }));
  }
  return {failures,fileHistory};
}
