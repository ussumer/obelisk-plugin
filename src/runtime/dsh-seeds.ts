import type { DatabaseSync } from 'node:sqlite';

// A DSH child can start with a copy of the parent's transcript. Store the
// bytes in raw_records; restrict message/tool queries to the child's own events.
export function prepareDshViews(db: DatabaseSync, temporary = false) {
  const exists = (schema: string, name: string) =>
    !!db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name=?`).get(name);
  if (exists('main', 'logical_records') || (temporary && exists('temp', 'logical_records'))) return;
  if (!exists('main', 'visible_records')) return; // Legacy Penguin-only index.
  const schema = temporary ? 'temp' : 'main';
  if (!temporary && exists('temp', 'logical_records'))
    db.exec('DROP VIEW temp.logical_records; DROP VIEW temp.dsh_seed_bounds');
  db.exec(`CREATE VIEW ${schema}.dsh_seed_bounds AS
    SELECT h.session,h.segment,CASE WHEN coalesce(json_extract(CAST(h.raw AS TEXT),'$.version'),0)<2
      THEN json_extract(CAST(h.raw AS TEXT),'$.seedLength')
      ELSE (SELECT json_extract(CAST(m.raw AS TEXT),'$.seq') FROM records m
        WHERE m.source='dsh' AND m.session=h.session AND m.segment=h.segment AND m.envelope='session/end-seed'
          AND json_type(CAST(m.raw AS TEXT),'$.data.inherited')='true'
          AND json_type(CAST(m.raw AS TEXT),'$.seq')='integer' AND json_extract(CAST(m.raw AS TEXT),'$.seq')>=0
        ORDER BY m.start DESC LIMIT 1) END AS first_native_seq
    FROM records h WHERE h.source='dsh' AND h.start=0 AND h.envelope='session'
      AND json_type(CAST(h.raw AS TEXT),'$.parentSession')='text'
      AND length(json_extract(CAST(h.raw AS TEXT),'$.parentSession'))>0
      AND (CASE WHEN coalesce(json_extract(CAST(h.raw AS TEXT),'$.version'),0)<2
        THEN json_type(CAST(h.raw AS TEXT),'$.seedLength')='integer' AND json_extract(CAST(h.raw AS TEXT),'$.seedLength')>0
        ELSE json_type(CAST(h.raw AS TEXT),'$.isSeeded')='true' END);
    CREATE VIEW ${schema}.logical_records AS
      SELECT r.* FROM visible_records r WHERE r.source!='dsh' OR r.start=0 OR NOT EXISTS (
        SELECT 1 FROM dsh_seed_bounds s WHERE s.session=r.session AND s.segment=r.segment
          AND (s.first_native_seq IS NULL OR coalesce(json_extract(CAST(r.raw AS TEXT),'$.seq'),-1)<s.first_native_seq)
      );`);
}

export function logicalView(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE name='logical_records' UNION ALL SELECT 1 FROM sqlite_temp_master WHERE name='logical_records' LIMIT 1"
    )
    .get()
    ? 'logical_records'
    : 'records';
}

export function setupDshViews(db: DatabaseSync) {
  db.exec(`      CREATE TABLE IF NOT EXISTS dsh_current (session TEXT PRIMARY KEY, segment TEXT NOT NULL);
      CREATE VIEW IF NOT EXISTS visible_records AS
        SELECT r.* FROM records r WHERE source != 'dsh' OR EXISTS (
          SELECT 1 FROM dsh_current d WHERE d.session=r.session AND d.segment=r.segment
        );
`);
  prepareDshViews(db);
}
