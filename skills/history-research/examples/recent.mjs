// Run with query.mjs in the target workspace. Fetch text only for the three
// selected rows. A session can have many newer tool events than user requests.
export default function recent({ sql }) {
  const active = sql('SELECT invoking_session() AS id')[0].id;
  const sessions = sql(`
    WITH prompts AS (
      SELECT record_id, source, session_id, timestamp, ingest_seq, stable_ref,
        row_number() OVER (
          PARTITION BY source, session_id ORDER BY timestamp DESC, ingest_seq DESC
        ) AS position
      FROM messages
      WHERE role = 'user' AND NOT (source = 'penguin' AND session_id IS ?)
    ), recent AS (
      SELECT * FROM prompts WHERE position = 1 ORDER BY timestamp DESC, ingest_seq DESC LIMIT 3
    )
    SELECT r.source, r.session_id AS session, r.timestamp, r.stable_ref, substr(m.text, 1, 240) AS excerpt,
      length(m.text) > 240 AS truncated
    FROM recent r JOIN messages m ON m.record_id = r.record_id
    ORDER BY r.timestamp DESC, r.ingest_seq DESC
  `, active);
  const scans = sql("SELECT 1 FROM sqlite_master WHERE name = 'workspace_scans'").length
    ? sql('SELECT source, status FROM workspace_scans ORDER BY source')
    : [];
  return { currentSessionExcluded: active !== null, sessions, scans };
}
