// Which plan needs review after the archive format replacement?
export default function downstream({ graph, graphStatus, fts, resolve }) {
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
    const hits = record('fts', ['replace OR depends OR release', { limit: 20 }], fts);
    for (const hit of hits) raw(hit.stable_ref, hit.speaker, hit.timestamp);
    return {
      mode: 'raw',
      reason,
      phase: graphStatus?.phase ?? null,
      snapshot: graphStatus?.snapshot ?? null,
      calls,
      context,
    };
  }
  if (!graph) return fallback(graphStatus?.reason ?? 'not_requested');
  const overview = record('graphOverview', [{}], graph.graphOverview);
  if (overview.lagging) return fallback('lagging');
  const topic = overview.topics.items.find((t) => t.topic === 'archive format');
  if (!topic) return fallback('topic_not_on_page');
  const history = record('claimHistory', [topic.id], graph.claimHistory);
  const replacement = history.relations.items.find((edge) => edge.type === 'replaces');
  if (!replacement) return fallback('replacement_not_on_page');
  const links = record(
    'linkedMemories',
    [replacement.from_id, { type: 'depends_on', direction: 'in', hops: 1 }],
    graph.linkedMemories,
  );
  if (!links.edges.items.length) return fallback('dependency_not_on_page');
  const versions = new Set([
    replacement.from_id,
    replacement.to_id,
    ...links.edges.items.map((e) => e.from_id),
  ]);
  for (const id of versions) {
    const details = record('drillDown', [id], graph.drillDown);
    for (const s of details.evidence.items)
      if (s.role === 'support') raw(s.stable_ref, s.speaker, s.event_time);
  }
  return { mode: 'graph', phase: overview.phase, snapshot: graphStatus?.snapshot ?? null, calls, context };
}
