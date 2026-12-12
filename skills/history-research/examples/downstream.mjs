export default function downstream(
  { graph, graphStatus, fts, resolve },
  [selection, fallbackQuery, diagnostics] = [],
) {
  const calls = [],
    context = [];
  function record(tool, args, fn) {
    const output = fn(...args);
    calls.push({ tool, args, output });
    return output;
  }
  function raw(ref, speaker, timestamp) {
    if (context.some((row) => row.ref === ref)) return;
    const bytes = record('resolve', [ref], (r) => resolve(r).toString('utf8'));
    context.push({ ref, speaker, timestamp, raw: bytes });
  }
  function fallback(reason) {
    const term =
      fallbackQuery ??
      selection
        ?.replace(/^topic:/, '')
        .match(/[\p{L}\p{N}]+/gu)
        ?.map((s) => '"' + s + '"')
        .join(' OR ');
    const hits = term ? record('fts', [term, { limit: 20 }], fts) : [];
    for (const hit of hits) raw(hit.stable_ref, hit.speaker, hit.timestamp);
    return {
      mode: 'raw',
      reason,
      phase: graphStatus?.phase ?? null,
      snapshot: graphStatus?.snapshot ?? null,
      ...(diagnostics === 'trace' ? { calls } : {}),
      context,
    };
  }
  if (!graph) return fallback(graphStatus?.reason ?? 'not_requested');
  if (!selection) {
    const overview = record('graphOverview', [{ limit: 6 }], graph.graphOverview);
    return overview.lagging ? fallback('lagging') : { mode: 'topics', overview };
  }
  if (graphStatus?.status === 'lagging') return fallback('lagging');
  if (graphStatus?.requiresRevalidation) return fallback('requires_revalidation');
  // A known topic does not require transferring version and edge pages to the
  // agent. Join all five proof obligations before resolving the unique records.
  const lookup = (topic) =>
    record(
      'graphSql',
      [
        `WITH
    selected(topic) AS (VALUES (?)),
    revisions AS (
      SELECT r.id,r.from_id,r.to_id FROM evolution r
      JOIN claim_version a ON a.id=r.from_id JOIN claim_version b ON b.id=r.to_id
      WHERE r.type='replaces' AND (a.topic IN selected OR b.topic IN selected)
    ),
    change AS (
      SELECT r.* FROM revisions r JOIN claim_version c ON c.id=r.to_id
      WHERE (SELECT count(*) FROM revisions)=1 AND c.stance NOT IN ('withdrawn','opposed','proposed')
        AND NOT EXISTS (SELECT 1 FROM graph_relation x WHERE
           (x.type='replaces' AND x.from_id=r.to_id) OR
           (x.type IN ('contradicts','challenges') AND r.to_id IN (x.from_id,x.to_id)))
    ),
    dependencies AS (
      SELECT m.id,m.from_id FROM memory_link m JOIN change r ON r.from_id=m.to_id
      WHERE m.type='depends_on'
    ),
    owners(id,role) AS (
      SELECT from_id,'prior' FROM change UNION ALL SELECT to_id,'current' FROM change
      UNION ALL SELECT id,'replaces' FROM change UNION ALL SELECT from_id,'dependent' FROM dependencies
      UNION ALL SELECT id,'depends_on' FROM dependencies
    )
    SELECT e.stable_ref AS ref,group_concat(DISTINCT role) AS roles
    FROM owners LEFT JOIN support s ON s.owner=owners.id LEFT JOIN evidence e USING(stable_ref)
    WHERE EXISTS (SELECT 1 FROM dependencies)
    GROUP BY e.stable_ref ORDER BY e.event_time,e.stable_ref LIMIT 21`,
        topic,
      ],
      graph.graphSql,
    );
  let topic = selection.replace(/^topic:/, '');
  let proof = lookup(topic);
  if (!proof.length && !selection.startsWith('topic:')) {
    const hits = record('searchGraph', [selection, { limit: 5, kind: 'claim' }], graph.searchGraph);
    const topics = [...new Set(hits.items.map((r) => r.topic).filter(Boolean))];
    if (hits.lagging || hits.truncated || topics.length !== 1) return fallback('no_unique_topic');
    if (topics[0] !== topic) {
      topic = topics[0];
      proof = lookup(topic);
    }
  }
  if (proof.length && proof.length <= 20 && proof.every((p) => p.ref)) {
    for (const { ref, roles } of proof) {
      const bytes = record('resolve', [ref], (r) => resolve(r).toString('utf8'));
      context.push({ ref, roles: roles.split(','), raw: bytes });
    }
    return {
      mode: 'graph',
      topic,
      phase: graphStatus?.phase ?? null,
      snapshot: graphStatus?.snapshot ?? null,
      context,
      ...(diagnostics === 'trace' ? { calls } : {}),
    };
  }
  return fallback(proof.length ? 'incomplete_proof' : 'no_unambiguous_replacement_and_dependency');
}
