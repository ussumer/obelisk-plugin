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

export function syncGraphFts(db: DatabaseSync, scope: 'all' | 'crystals' = 'all') {
  if (!has(db, 'claim_version')) return;
  if (scope === 'crystals' && has(db, 'graph_fts')) {
    db.exec("DELETE FROM graph_fts WHERE kind='crystal'; INSERT INTO graph_fts(" + columns + ') ' + crystals);
    return;
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS graph_fts USING fts5(
    id UNINDEXED,kind UNINDEXED,topic,subject,statement,name,conclusion,event_time UNINDEXED,
    tokenize='unicode61 remove_diacritics 1')`);
  for (const [table, select] of Object.entries(sources)) {
    const insert = 'INSERT INTO graph_fts(' + columns + ') ' + select + ' WHERE id=new.id;';
    for (const event of triggerEvents) {
      const remove = event === 'insert' ? 'new.id' : 'old.id';
      db.exec(`CREATE TRIGGER IF NOT EXISTS fts_${table}_${event} AFTER ${event} ON ${table} BEGIN
        DELETE FROM graph_fts WHERE id=${remove};
        ${event === 'delete' ? '' : insert} END`);
    }
  }
  db.exec(
    'DELETE FROM graph_fts; INSERT INTO graph_fts(' +
      columns +
      ') ' +
      graphNodeRows(has(db, 'crystal_basis')),
  );
}
