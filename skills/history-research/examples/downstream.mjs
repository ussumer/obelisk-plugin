export default function downstream({ graph, graphStatus, fts, resolve }, [selection, fallbackQuery] = []) {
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
    const term = fallbackQuery ?? selection;
    const hits = term ? record('fts', [term, { limit: 20 }], fts) : [];
    for (const hit of hits.slice(0, 3)) raw(hit.stable_ref, hit.speaker, hit.timestamp);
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
  if (!selection) {
    const overview = record('graphOverview', [{ limit: 6 }], graph.graphOverview);
    return overview.lagging ? fallback('lagging') : { mode: 'topics', topics: overview.topics, calls };
  }
  if (graphStatus?.status === 'lagging') return fallback('lagging');
  let target = selection;
  if (!selection.startsWith('topic:')) {
    const search = record('searchGraph', [selection, { limit: 5 }], graph.searchGraph);
    if (search.lagging) return fallback('lagging');
    const hit = search.items.find((r) => r.topicId) ?? search.items[0];
    if (!hit) return fallback('node_not_found');
    target = hit.topicId ?? hit.id;
  }
  const history = record('claimHistory', [target], graph.claimHistory);
  const replacement = history.relations.items.find((edge) => edge.type === 'replaces');
  if (!replacement) return fallback('replacement_not_on_page');
  const links = record(
    'linkedMemories',
    [replacement.from_id, { type: 'depends_on', direction: 'in', hops: 1 }],
    graph.linkedMemories,
  );
  if (!links.edges.items.length) return fallback('dependency_not_on_page');
  const details = record('drillDown', [replacement.to_id], graph.drillDown);
  const witness = details.evidence.items.find((s) => s.role === 'support');
  if (witness) raw(witness.stable_ref, witness.speaker, witness.event_time);
  return {
    mode: 'graph',
    phase: graphStatus?.phase ?? null,
    snapshot: graphStatus?.snapshot ?? null,
    replacement,
    downstream: links.edges,
    calls,
    context,
  };
}
