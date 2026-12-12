import type { DatabaseSync } from 'node:sqlite';
import { has } from './binding.js';

const columns = 'id,kind,topic,subject,statement,name,conclusion,event_time';
const entityTime =
  '(SELECT max(e.event_time) FROM mention m JOIN evidence e USING(stable_ref) WHERE m.entity=entity.id)';
const sources = {
  claim_version: "SELECT id,'claim',topic,subject,statement,'','',event_time FROM claim_version",
  entity: "SELECT id,'entity','',name,'',name,''," + entityTime + ' FROM entity',
};
const crystals =
  "SELECT v.id,'crystal',b.topic,b.subject,'','',v.conclusion,v.event_time FROM crystal_version v JOIN crystal_basis b ON b.current_id=v.id WHERE v.status IN ('confirmed','unreviewed')";

export function graphNodeRows(includeCrystals: boolean) {
  return [...Object.values(sources), ...(includeCrystals ? [crystals] : [])].join(' UNION ALL ');
}

const triggerEvents = ['insert', 'update', 'delete'];

export function dropGraphFtsTriggers(db: DatabaseSync) {
  for (const table of Object.keys(sources))
    for (const event of triggerEvents) db.exec(`DROP TRIGGER IF EXISTS fts_${table}_${event}`);
}

// The FTS id column is UNINDEXED. Map stable ids to integer rowids to avoid
// a full virtual-table scan for each edit, review or newly seen mention.
export function syncGraphFts(db: DatabaseSync) {
  if (!has(db, 'claim_version')) return;
  dropGraphFtsTriggers(db);
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS graph_fts USING fts5(
    id UNINDEXED,kind UNINDEXED,topic,subject,statement,name,conclusion,event_time UNINDEXED,
    tokenize='unicode61 remove_diacritics 1');
    CREATE TABLE IF NOT EXISTS graph_fts_key(docid INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL);
    DELETE FROM graph_fts_key;
    DELETE FROM graph_fts; INSERT INTO graph_fts(${columns}) ${graphNodeRows(has(db, 'crystal_basis'))};
    INSERT INTO graph_fts_key SELECT rowid,id FROM graph_fts`);
  for (const [table, select] of Object.entries(sources)) {
    const insert = `INSERT INTO graph_fts_key(id) VALUES(new.id);
      INSERT INTO graph_fts(rowid,${columns}) SELECT (SELECT docid FROM graph_fts_key WHERE id=new.id),n.*
        FROM (${select} WHERE id=new.id) n;`;
    const remove = `DELETE FROM graph_fts WHERE rowid=(SELECT docid FROM graph_fts_key WHERE id=old.id);
      DELETE FROM graph_fts_key WHERE id=old.id;`;
    for (const event of triggerEvents) {
      db.exec(`CREATE TRIGGER fts_${table}_${event} AFTER ${event} ON ${table} BEGIN
        ${event === 'insert' ? '' : remove}
        ${event === 'delete' ? '' : insert} END`);
    }
  }
}

export function refreshEntityTimes(db: DatabaseSync) {
  // In append mode entity INSERTs precede mention INSERTs. Existing entities
  // may gain newer mentions even when their name has not changed.
  db.exec(`UPDATE graph_fts SET event_time=(
      SELECT max(e.event_time) FROM mention m JOIN evidence e USING(stable_ref) WHERE m.entity=graph_fts.id)
    WHERE rowid IN (SELECT docid FROM graph_fts_key WHERE id IN (SELECT entity FROM next_mention))`);
}

export function refreshCrystalIndex(db: DatabaseSync, ids: (string | null)[]) {
  const changed = new Set(ids.filter((id): id is string => !!id));
  if (!changed.size) return;
  if (!has(db, 'graph_fts_key')) return syncGraphFts(db);
  const remove = db.prepare('DELETE FROM graph_fts WHERE rowid=(SELECT docid FROM graph_fts_key WHERE id=?)');
  const forget = db.prepare('DELETE FROM graph_fts_key WHERE id=?');
  const track = db.prepare('INSERT INTO graph_fts_key(id) VALUES(?)');
  const current = db.prepare('SELECT 1 FROM (' + crystals + ' AND v.id=?)');
  const insert = db.prepare(
    'INSERT INTO graph_fts(rowid,' + columns + ') SELECT ?,n.* FROM (' + crystals + ' AND v.id=?) n',
  );
  for (const id of changed) {
    remove.run(id);
    forget.run(id);
    if (current.get(id)) insert.run(track.run(id).lastInsertRowid, id);
  }
}
