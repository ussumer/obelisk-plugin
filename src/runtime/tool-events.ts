import { type NativeRecord, select } from './types.js';
import type { DatabaseSync } from 'node:sqlite';

import { adapterFor } from './adapters/index.js';
export function toolEvents(source: string, row: NativeRecord) {
  return adapterFor(source).tools?.(row) ?? [];
}

export function hasToolFacts(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='tool_facts'").get();
}

type AddToolFacts = (recordId: number | bigint, source: string, row: NativeRecord) => void;
export function prepareToolFacts(db: DatabaseSync, temporary?: false): AddToolFacts;
export function prepareToolFacts(db: DatabaseSync, temporary: true): AddToolFacts | undefined;
export function prepareToolFacts(db: DatabaseSync, temporary = false) {
  const schema = temporary ? 'temp' : 'main';
  const cached = db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='tool_facts'").get();
  if (cached && temporary) return;
  if (cached) db.exec('DROP TABLE temp.tool_facts');
  const fresh = !hasToolFacts(db);
  if (fresh)
    db.exec(`CREATE TABLE ${schema}.tool_facts (
    record_id INTEGER, ordinal INTEGER, kind TEXT, call_id TEXT, name TEXT, file_path TEXT, failed INTEGER,
    PRIMARY KEY(record_id,ordinal));
    CREATE INDEX ${schema}.tool_failures ON tool_facts(record_id) WHERE failed=1;
    CREATE INDEX ${schema}.tool_files ON tool_facts(file_path) WHERE file_path IS NOT NULL;
    CREATE INDEX ${schema}.tool_invocations ON tool_facts(call_id,kind);`);
  const insert = db.prepare(`INSERT INTO ${schema}.tool_facts VALUES(?,?,?,?,?,?,?)`);
  function add(recordId: number | bigint, source: string, row: NativeRecord) {
    for (const [ordinal, event] of toolEvents(source, row).entries()) {
      if (typeof event.id !== 'string' || !event.id) continue;
      insert.run(
        recordId,
        ordinal,
        event.kind,
        event.id,
        event.kind === 'call' ? event.name : null,
        event.kind === 'call' ? event.filePath : null,
        Number(event.kind === 'result' && event.failed),
      );
    }
  }
  if (fresh) {
    for (const r of select<{ id: number; source: string; raw: Uint8Array }>(
      db,
      'SELECT id,source,raw FROM records',
    ).iterate())
      add(r.id, r.source, JSON.parse(Buffer.from(r.raw).toString()));
  }
  return add;
}
