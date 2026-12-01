function outputText(value) {
  if (Array.isArray(value)) return value.map(block => block?.text ?? '').filter(Boolean).join('\n');
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

function toolInput(value) {
  if (typeof value !== 'string') return value ?? null;
  try { return JSON.parse(value); }
  catch { return value; }
}

function call(id, name, value) {
  const input = toolInput(value);
  const filePath = typeof input?.file_path === 'string' && typeof name === 'string' &&
    ['read','edit','write','notebookedit'].includes(name.toLowerCase())
    ? input?.file_path ?? null : null;
  return {kind:'call',id,name:name ?? null,input,filePath};
}

function result(id, value, explicitError) {
  const content = outputText(value);
  const exit = /^(?:Exit code\s*:?\s*|Process exited with code\s+)(-?\d+)\b/i.exec(content);
  const failed = explicitError === true || (exit !== null && Number(exit[1]) !== 0);
  return {kind:'result',id,content,failed};
}

// One physical record can contain multiple independent results. Preserve
// their boundaries before interpreting error flags or tool arguments.
export function toolEvents(source, row) {
  const p = row.payload ?? {};
  if (source === 'claude') {
    const content = row.message?.content;
    if (!Array.isArray(content)) return [];
    return content.flatMap(block => {
      if (block?.type === 'tool_use') return [call(block.id,block.name,block.input)];
      if (block?.type === 'tool_result') return [result(block.tool_use_id,block.content,block.is_error)];
      return [];
    });
  }
  if (source === 'penguin') {
    if (p.type === 'tool_call') return [call(p.tool_call_id,p.name,p.arguments)];
    if (p.type === 'tool_call_output') return [result(p.tool_call_id,p.output,p.status === 'failed' || p.is_error === true)];
  }
  if (source === 'codex' && row.type === 'response_item') {
    if (['function_call','custom_tool_call','tool_search_call','web_search_call'].includes(p.type)) {
      return [call(p.call_id,p.name,p.arguments ?? p.input)];
    }
    if (['function_call_output','custom_tool_call_output','tool_search_output'].includes(p.type)) {
      return [result(p.call_id,p.output,p.is_error)];
    }
  }
  if (source === 'dsh') {
    const d = row.data ?? {};
    if (row.type === 'tool/call') return [call(d.callId,d.name,d.arguments)];
    if (row.type === 'tool/ptc-dispatch' || row.type === 'tool/code-dispatch') {
      return [call(d.subCallId,d.name,d.arguments),result(d.subCallId,d.content,d.isError)];
    }
    if (row.type === 'tool/result' && d.message) {
      const m = d.message;
      const blocks = Array.isArray(m.content) ? m.content.filter(b=>b?.type === 'tool-result') : [];
      if (blocks.length) return blocks.map(b=>result(b.toolCallId ?? m.source?.callId,b.content,b.isError));
      return [result(m.toolCallId ?? m.source?.callId,m.content,m.isError)];
    }
  }
  return [];
}

export function hasToolFacts(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='tool_facts'").get();
}

export function prepareToolFacts(db, temporary=false) {
  const schema = temporary ? 'temp' : 'main';
  const cached = db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='tool_facts'").get();
  if (cached && temporary) return;
  if (cached) db.exec('DROP TABLE temp.tool_facts');
  const fresh = !hasToolFacts(db);
  if (fresh) db.exec(`CREATE TABLE ${schema}.tool_facts (
    record_id INTEGER, ordinal INTEGER, kind TEXT, call_id TEXT, name TEXT, file_path TEXT, failed INTEGER,
    PRIMARY KEY(record_id,ordinal));
    CREATE INDEX ${schema}.tool_failures ON tool_facts(record_id) WHERE failed=1;
    CREATE INDEX ${schema}.tool_files ON tool_facts(file_path) WHERE file_path IS NOT NULL;
    CREATE INDEX ${schema}.tool_invocations ON tool_facts(call_id,kind);`);
  const insert = db.prepare(`INSERT INTO ${schema}.tool_facts VALUES(?,?,?,?,?,?,?)`);
  function add(recordId, source, row) {
    for (const [ordinal,event] of toolEvents(source,row).entries()) {
      if (typeof event.id !== 'string' || !event.id) continue;
      insert.run(recordId,ordinal,event.kind,event.id,event.name ?? null,event.filePath ?? null,Number(event.failed === true));
    }
  }
  if (fresh) {
    for (const r of db.prepare('SELECT id,source,raw FROM records').iterate()) add(r.id,r.source,JSON.parse(Buffer.from(r.raw)));
  }
  return add;
}
