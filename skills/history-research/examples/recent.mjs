// Run with query.mjs in the target workspace. Fetch text only for the three
// selected rows. A session can have many newer tool events than user requests.
export default function recent({ sql }) {
  const active = sql('SELECT invoking_session() AS id')[0].id;
  const sessions = sql(`
    WITH prompts AS (
      SELECT r.id, r.source, r.session, r.timestamp, r.ingest_seq, r.stable_ref,
        row_number() OVER (
          PARTITION BY r.source, r.session ORDER BY r.timestamp DESC, r.ingest_seq DESC
        ) AS position
      FROM logical_records r JOIN retrieval_policy p ON p.record_id = r.id
      WHERE r.speaker = 'user' AND p.visibility = 'visible' AND p.is_meta = 0
        AND NOT (r.source = 'penguin' AND r.session IS ?)
    ), recent AS (
      SELECT * FROM prompts WHERE position = 1 ORDER BY timestamp DESC, ingest_seq DESC LIMIT 3
    )
    SELECT r.source, r.session, r.timestamp, r.stable_ref, substr(m.body, 1, 240) AS excerpt,
      length(m.body) > 240 AS truncated
    FROM recent r JOIN messages m ON m.rowid = r.id
    ORDER BY r.timestamp DESC, r.ingest_seq DESC
  `, active);
  const scans = sql("SELECT 1 FROM sqlite_master WHERE name = 'workspace_scans'").length
    ? sql('SELECT source, status FROM workspace_scans ORDER BY source')
    : [];
  return { currentSessionExcluded: active !== null, sessions, scans };
}
