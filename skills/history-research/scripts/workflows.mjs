import { createHash } from 'node:crypto';
import { sessionCatalog } from './sessions.mjs';
import { posix } from 'node:path';

export function runBytes(db, ref) {
  const row = db.prepare('SELECT raw FROM workflow_versions WHERE session=? AND run_id=? AND segment=? AND sha256=?')
    .get(ref.session, ref.runId, ref.segment, ref.sha256);
  if (ref.source !== 'claude' || !row || createHash('sha256').update(row.raw).digest('hex') !== ref.sha256) {
    throw new Error('Invalid workflow run citation');
  }
  return Buffer.from(row.raw);
}

export function nativeWorkflows(db, message, visible) {
  const ready = () => db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_runs'").get();
  function workflows(options = {}) {
    if (typeof options === 'string') options = {sessionId:options};
    const {session, sessionId = session, source, project, projectPath, after, before, limit = 100} = options;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected nonnegative limit');
    if (!ready()) return [];
    const fields = [[sessionId,'w.session=?'],[source,'w.source=?'],[project,'s.project LIKE ?'],
      [projectPath,'s.project_path=?'],[after,'julianday(w.timestamp)>=julianday(?)'],[before,'julianday(w.timestamp)<julianday(?)']];
    const filters = fields.filter(([value])=>value!=null);
    const scoped = project!=null || projectPath!=null;
    const where = filters.length ? 'WHERE '+filters.map(([,expr])=>expr).join(' AND ') : '';
    return db.prepare(`${scoped ? sessionCatalog(visible) : ''} SELECT w.* FROM workflow_runs w
      ${scoped ? 'JOIN catalog s ON w.source=s.source AND w.session=s.id' : ''} ${where}
      ORDER BY julianday(w.timestamp) DESC,w.segment LIMIT ?`).all(...filters.map(([value])=>value),limit);
  }
  function workflowTree(runId, session = null) {
    if (!ready()) return null;
    const rows = db.prepare('SELECT * FROM workflow_runs WHERE run_id=? AND (? IS NULL OR session=?)').all(runId,session,session);
    if (!rows.length) return null;
    if (rows.length !== 1) throw new Error('Ambiguous workflow run ID');
    const {source, segment, sha256, session: owner} = rows[0];
    const citation = {type:'workflow-run', source, session:owner, runId, segment, sha256};
    const run = JSON.parse(runBytes(db,citation));
    const directory = posix.dirname(posix.dirname(segment));
    const count = db.prepare("SELECT count(*) AS n FROM records WHERE source='claude' AND segment=? AND envelope IN ('user','assistant')");
    const progress = Array.isArray(run.workflowProgress) ? run.workflowProgress : [];
    const agents = progress.filter(a => a.type === 'workflow_agent' && a.agentId).map(a => {
      const transcript = posix.join(directory, 'subagents','workflows',runId,'agent-'+a.agentId+'.jsonl');
      return {...a, segment:transcript, messageCount:count.get(transcript).n};
    });
    const candidates = db.prepare(`SELECT r.source,r.session,r.segment,r.start,r.end,r.sha256,c.call_id,r.raw
      FROM records r JOIN record_calls c ON c.record_id=r.id WHERE r.source='claude' AND r.segment=?
        AND c.kind='tool_call_output' AND instr(CAST(r.raw AS TEXT),?)>0`).all(directory+'.jsonl',runId);
    const call = db.prepare(`SELECT r.raw FROM records r JOIN record_calls c ON c.record_id=r.id
      WHERE r.source='claude' AND r.segment=? AND c.call_id=? AND c.kind='tool_call'`);
    // Match a complete native ID: "run-1" must not claim the result for "run-10".
    const runToken = new RegExp('(?<![\\w-])' + RegExp.escape(runId) + '(?![\\w-])');
    for (const row of candidates) {
      const blocks = JSON.parse(Buffer.from(row.raw)).message.content;
      const matches = blocks.some(b => b.type==='tool_result' && b.tool_use_id===row.call_id &&
        runToken.test(typeof b.content === 'string' ? b.content : (b.content ?? []).map(x => x.text ?? '').join('\n')));
      if (matches && call.all(row.segment,row.call_id).some(r => JSON.parse(Buffer.from(r.raw)).message.content
        .some(b=>b.type==='tool_use' && b.name==='Workflow' && b.id===row.call_id))) {
        return {citation, run, agents, parent:{callId:row.call_id,result:message(row)}};
      }
    }
    return {citation, run, agents, parent:null};
  }
  return {workflows, workflowTree};
}
