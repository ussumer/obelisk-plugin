// This function is serialized into a query module. It receives a question, never gold.
export function retrieve(api, question) {
  const trace = [],
    candidates = new Map(),
    seeds = [];
  const stop = new Set(
    'a an the who what which whose where when how is are was were did does do has have had be been in on of as for at with by to from and or that this person name current currently according facts fact listed list'.split(
      ' ',
    ),
  );
  const words = (text) => (text.match(/[\p{L}\p{N}]+/gu) ?? []).filter((x) => !stop.has(x.toLowerCase()));
  const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
  function call(tool, args, fn) {
    const output = fn(...args);
    trace.push({ tool, args, output });
    return output;
  }
  function read(ref, why) {
    if (candidates.has(ref)) {
      candidates.get(ref).via.push(why);
      return candidates.get(ref).line;
    }
    const raw = call('resolve', [ref], (r) => api.resolve(r).toString('utf8'));
    const line = JSON.parse(raw).payload.text;
    if (!/^\d+\. /u.test(line)) throw Error('Unexpected non-fact evidence');
    candidates.set(ref, { ref, line, via: [why] });
    return line;
  }
  const tokens = [...new Set(words(question))].slice(0, 32);
  let overview = null,
    graphRefs = [];
  if (api.graph) overview = call('graphOverview', [{ limit: 30 }], api.graph.graphOverview);
  // Graph evidence has first admission to the final budget, but only when grounded
  // in a claim whose topic overlaps this question. Reader sees original facts only.
  if (overview && !overview.lagging) {
    const score = (s) =>
      words(s).filter((w) => tokens.some((t) => t.toLowerCase() === w.toLowerCase())).length;
    const topic = overview.topics.items
      .filter((t) => score(t.topic) > 0)
      .sort((a, b) => score(b.topic) - score(a.topic) || a.id.localeCompare(b.id))[0];
    if (topic) {
      const history = call('claimHistory', [topic.id, { limit: 32 }], api.graph.claimHistory);
      const versions = new Map(history.versions.items.map((v) => [v.id, v]));
      const ranked = [...versions.values()]
        .filter((v) => score(v.subject + ' ' + v.excerpt) > 0)
        .sort(
          (a, b) =>
            score(b.subject + ' ' + b.excerpt) - score(a.subject + ' ' + a.excerpt) ||
            String(b.event_time).localeCompare(String(a.event_time)),
        );
      let best = ranked[0];
      const seen = new Set();
      while (best) {
        seen.add(best.id);
        const successors = [];
        let incomplete = false;
        for (const e of history.relations.items) {
          if (!['replaces', 'challenges', 'contradicts'].includes(e.type)) continue;
          const next =
            e.from_id === best.id
              ? e.to_id
              : e.type === 'contradicts' && e.to_id === best.id
                ? e.from_id
                : null;
          if (!next) continue;
          const v = versions.get(next);
          if (!v) {
            incomplete = true;
            break;
          }
          if (
            e.type === 'contradicts' &&
            (!v.event_time || !best.event_time || v.event_time <= best.event_time)
          )
            continue;
          successors.push(v);
        }
        if (incomplete || history.relations.truncated || history.versions.truncated) {
          best = null;
          break;
        }
        if (!successors.length) break;
        best = successors.sort(
          (a, b) => String(b.event_time).localeCompare(String(a.event_time)) || a.id.localeCompare(b.id),
        )[0];
        if (seen.has(best.id)) {
          best = null;
          break;
        }
      }
      if (best) {
        const down = call('drillDown', [best.id, { limit: 4 }], api.graph.drillDown);
        graphRefs = down.evidence.items.filter((s) => s.role === 'support').map((s) => s.stable_ref);
        for (const ref of graphRefs) read(ref, 'graph');
      }
    }
  }
  const ftsLimit = graphRefs.length ? 4 : 40;
  const initial = tokens.length
    ? call('fts', [tokens.map(quote).join(' OR '), { limit: ftsLimit }], api.fts)
    : [];
  for (const hit of initial) seeds.push(read(hit.stable_ref, 'seed'));
  const phrases = new Set();
  for (const line of seeds.slice(0, 12)) {
    for (const [s] of line.matchAll(/\b[\p{Lu}][\p{L}'’-]*(?:\s+[\p{Lu}][\p{L}'’-]*)*/gu)) {
      if (words(s).length && !question.toLowerCase().includes(s.toLowerCase())) phrases.add(s);
      if (phrases.size >= 16) break;
    }
    if (phrases.size >= 16) break;
  }
  if (phrases.size) {
    const hits = call('fts', [[...phrases].map(quote).join(' OR '), { limit: ftsLimit }], api.fts);
    for (const hit of hits) read(hit.stable_ref, 'expansion');
  }
  if (trace.length > 96) throw Error('Retrieval call budget exceeded');
  return { trace, candidates: [...candidates.values()], graphStatus: api.graphStatus ?? null, graphRefs };
}
