import type { DatabaseSync } from 'node:sqlite';
import { has } from './binding.js';

export type Range = { after?: string; before?: string };
export type Window = { after: string | null; before: string | null };
export type Bucket = 'day' | 'week' | 'month';
export function bucketFormat(bucket: string) {
  if (bucket === 'day') return '%Y-%m-%d';
  if (bucket === 'week') return '%G-W%V';
  if (bucket === 'month') return '%Y-%m';
  throw Error('Expected day|week|month');
}
function utc(value?: string) {
  if (value === undefined) return null;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/i.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    throw Error('Expected a UTC date or a timestamp with timezone');
  return new Date(value).toISOString();
}
export function window(o: Range): Window {
  const after = utc(o.after),
    before = utc(o.before);
  if (after && before && after >= before) throw Error('Expected after < before');
  return { after, before };
}
export function predicate(col: string, r: Window) {
  return {
    sql: [...(r.after ? [col + '>=?'] : []), ...(r.before ? [col + '<?'] : [])].join(' AND ') || '1',
    args: [r.after, r.before].filter((x): x is string => x !== null),
  };
}

// A primary quote alone cannot certify a derived object that also relies on
// an undated or later witness. Owners are internal SQL aliases, never input.
export function supportedIn(owners: string, range: Window) {
  const w = predicate('witness.event_time', range);
  return {
    sql: w.args.length
      ? `NOT EXISTS(SELECT 1 FROM support proof LEFT JOIN evidence witness USING(stable_ref)
          WHERE proof.owner IN (${owners}) AND (witness.event_time IS NULL OR NOT (${w.sql})))`
      : '1',
    args: w.args,
  };
}

export function claimWindow(alias: string, range: Window) {
  const primary = predicate(alias + '.event_time', range),
    proof = supportedIn(alias + '.id', range);
  return { sql: primary.sql + ' AND ' + proof.sql, args: [...primary.args, ...proof.args] };
}

// Only the high-volume evidence layer is materialized. A late arrival changes
// one UTC day. Week and month independently fold those days at read time.
export function prepareCalendar(db: DatabaseSync) {
  if (has(db, 'evidence_day')) return;
  db.exec(`CREATE TABLE evidence_day(workspace TEXT,source TEXT,day TEXT,n INTEGER NOT NULL CHECK(n>=0),
    PRIMARY KEY(workspace,source,day)) WITHOUT ROWID;
    INSERT INTO evidence_day SELECT workspace,source,coalesce(substr(event_time,1,10),''),count(*)
      FROM evidence GROUP BY 1,2,3;`);
  const add = `INSERT INTO evidence_day VALUES(new.workspace,new.source,coalesce(substr(new.event_time,1,10),''),1)
    ON CONFLICT(workspace,source,day) DO UPDATE SET n=n+1;`;
  const old =
    "workspace=old.workspace AND source=old.source AND day=coalesce(substr(old.event_time,1,10),'')";
  const remove =
    'UPDATE evidence_day SET n=n-1 WHERE ' + old + '; DELETE FROM evidence_day WHERE ' + old + ' AND n=0;';
  db.exec(`CREATE TRIGGER calendar_add AFTER INSERT ON evidence BEGIN ${add} END;
    CREATE TRIGGER calendar_remove AFTER DELETE ON evidence BEGIN ${remove} END;
    CREATE TRIGGER calendar_move AFTER UPDATE OF workspace,source,event_time ON evidence BEGIN ${remove} ${add} END`);
}

export function evidenceCalendar(db: DatabaseSync, workspace: string, range: Window, format: string) {
  const cached = has(db, 'evidence_day');
  const counts = db
    .prepare(
      cached
        ? `SELECT source,sum(n) AS evidence_count,sum(CASE WHEN day='' THEN n ELSE 0 END) AS unknown_time
       FROM evidence_day WHERE workspace=? GROUP BY source`
        : `SELECT source,count(*) AS evidence_count,count(*) FILTER(WHERE event_time IS NULL) AS unknown_time
       FROM evidence WHERE workspace=? GROUP BY source`,
    )
    .all(workspace);
  // For a partial day keep the event-time index and the exact half-open edges.
  const daily = cached && [range.after, range.before].every((v) => !v || v.endsWith('T00:00:00.000Z'));
  const w = predicate(daily ? 'day' : 'event_time', range);
  const buckets = daily
    ? db
        .prepare(
          `SELECT strftime(?,day) AS bucket,sum(n) AS count FROM evidence_day
        WHERE workspace=? AND day!='' AND ${w.sql} GROUP BY 1 ORDER BY 1`,
        )
        .all(format, workspace, ...w.args.map((v) => v.slice(0, 10)))
    : db
        .prepare(
          `SELECT strftime(?,event_time) AS bucket,count(*) AS count FROM evidence
        WHERE workspace=? AND event_time IS NOT NULL AND ${w.sql} GROUP BY 1 ORDER BY 1`,
        )
        .all(format, workspace, ...w.args);
  return { counts, buckets };
}
