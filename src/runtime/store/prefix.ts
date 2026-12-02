import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const prefixSeed = 'chain1:' + createHash('sha256').update('obelisk/changes/v1').digest('hex');

// The importer calls this inside the same transaction as its schema migration.
// TEMP triggers belong to this connection, including adapter-specific bulk inserts.
export function installPrefix(db: DatabaseSync) {
  db.function(
    'obelisk_chain',
    { deterministic: true },
    (prev, event) =>
      'chain1:' + createHash('sha256').update(String(prev)).update('\n').update(String(event)).digest('hex'),
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS ingest_prefix(seq INTEGER PRIMARY KEY,digest TEXT NOT NULL,legacy TEXT)',
  );
  db.exec(`CREATE TRIGGER IF NOT EXISTS change_prefix_update AFTER UPDATE ON ingest_changes BEGIN
    DELETE FROM ingest_prefix WHERE seq>=min(NEW.seq,OLD.seq); END;
    CREATE TRIGGER IF NOT EXISTS change_prefix_delete AFTER DELETE ON ingest_changes BEGIN
    DELETE FROM ingest_prefix WHERE seq>=OLD.seq; END;`);
  const head = db.prepare('SELECT seq,digest FROM ingest_prefix ORDER BY seq DESC LIMIT 1').get();
  let previous = String(head?.digest ?? prefixSeed);
  const legacy = head ? null : createHash('sha256');
  const insert = db.prepare(
    'INSERT INTO ingest_prefix(seq,digest,legacy) VALUES(?,obelisk_chain(?,?),?) RETURNING digest',
  );
  for (const r of db
    .prepare(
      'SELECT seq,json_array(seq,kind,stable_ref,source,session,project_path) AS event FROM ingest_changes WHERE seq>? ORDER BY seq',
    )
    .iterate(head?.seq ?? 0))
    previous = String(
      insert.get(
        r.seq,
        previous,
        r.event,
        legacy?.update(String(r.event)).update('\n').copy().digest('hex') ?? null,
      )!.digest,
    );
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS append_ingest_prefix AFTER INSERT ON main.ingest_changes
    BEGIN INSERT INTO ingest_prefix(seq,digest) VALUES(NEW.seq,obelisk_chain(
      coalesce((SELECT digest FROM ingest_prefix ORDER BY seq DESC LIMIT 1),'${prefixSeed}'),
      json_array(NEW.seq,NEW.kind,NEW.stable_ref,NEW.source,NEW.session,NEW.project_path))); END`);
}
