import { hanFragments } from '../scripts/han.js';

// Pass a question and optionally "coverage" (preserve both raw passes) or
// "point" (a focused lookup). The same script runs without --graph as a control.
export default function research(api, [question, intent = 'auto'] = []) {
  if (!question?.trim() || !['auto', 'coverage', 'point'].includes(intent))
    throw Error('Expected a question and optional auto|coverage|point');
  const extensive =
    intent === 'coverage' ||
    (intent === 'auto' &&
      /\b(all|every|everything|entire|across|history|timeline|evolution|changes|sequence|compare|summarize|overview|list|chronological)\b|全部|所有|历次|历程|演变|变更|汇总|复盘|总结|时间线|对比|完整|逐一|分别|哪些/iu.test(
        question,
      ));
  const stop = new Set(
    'a an the who what which whose where when how is are was were did does do has have had be been in on of as for at with by to from and or that this person name current currently according facts fact listed list'.split(
      ' ',
    ),
  );
  const words = (s) => (s.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !stop.has(w.toLowerCase()));
  const terms = [...new Set(words(question))].slice(0, 32);
  const expression = (words) => words.map((s) => '"' + s.replaceAll('"', '""') + '"').join(' OR ');
  const status = api.graphStatus,
    graph = status?.status === 'ready' ? api.graph : null;
  const refs = new Map(),
    context = new Map(),
    later = new Set();
  let reason = graph ? 'weak_match' : (status?.reason ?? status?.status ?? 'raw_only');
  let focused = false,
    searchTruncated = false,
    truncated = false;
  if (graph && terms.length) {
    const hits = graph.searchGraph(question, { kind: 'claim', limit: 5 });
    searchTruncated = hits.truncated;
    const keys = new Set(
      terms
        .map((s) => s.toLowerCase())
        .filter(
          (s) => !/^(our|my|i|we|you|your|us|s|ve|me|tell|please|it|there|they|can|could|should)$/.test(s),
        ),
    );
    const overlap = (hit) =>
      new Set(
        words(hit.subject + ' ' + hit.excerpt + ' ' + hit.topic)
          .map((w) => w.toLowerCase())
          .filter((w) => keys.has(w)),
      ).size;
    const seeds = hits.items.filter((h) => overlap(h) > 0).sort((a, b) => overlap(b) - overlap(a));
    // A Chinese phrase can be embedded in a longer token. Keep these as
    // weak seeds only: partial matches must not reduce the raw budget.
    if (!seeds.length && hits.items.length && /\p{Script=Han}/u.test(question)) {
      const hints = hanFragments(terms);
      seeds.push(...hits.items.filter((h) =>
        hints.some((word) => [h.topic, h.subject, h.excerpt].some((text) => text?.includes(word))),
      ));
    }
    if (!hits.lagging && seeds.length) {
      // Only exact named anchors can start a chain across different subjects.
      // A mention is a discovery hint; it is never asserted as a dependency.
      const normalize = (s) =>
        ' ' +
        (
          s
            .normalize('NFKC')
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu) ?? []
        ).join(' ') +
        ' ';
      const named = seeds.filter(
        (s) => s.subject.length > 2 && normalize(question).includes(normalize(s.subject)),
      );
      const chosen = named.length ? named : seeds;
      // Use indexed prefix lookups on short, quoted claims. Require a complete
      // name (including internal punctuation), never a substring of a longer
      // token or of the source subject. No inferred relationship is published.
      const separators = ' \t\r\n.,;:!?()[]{}"\'“”‘’«»，。；：！？（）【】、';
      // Read up to four links and probe once more to distinguish a terminal
      // from an unfinished chain. A cycle revisiting an old id is not a gap.
      const depth = 4,
        maxRefs = 24;
      // Prioritize newer paths without asserting that recency settles a dispute.
      const olderBranch = `p.secondary OR EXISTS (
        SELECT 1 FROM claim_version v WHERE v.subject=c.subject COLLATE NOCASE
          AND v.topic=c.topic AND v.event_time>c.event_time)`;
      // CROSS JOIN keeps bounded frontiers on the left of index lookups. A
      // regular join here can scan every claim and support for a single seed.
      const rows = graph.graphSql(
        `WITH RECURSIVE
        seed(id) AS (SELECT value FROM json_each(?)),
        start(id) AS (
          SELECT id FROM seed UNION
          SELECT v.id FROM seed JOIN claim_version c USING(id)
            JOIN claim_version v ON v.subject=c.subject COLLATE NOCASE AND v.topic=c.topic WHERE ?
        ),
        positions(pos) AS (SELECT 1 UNION ALL SELECT pos+1 FROM positions WHERE pos<240),
        path(id,depth,inferred,secondary) AS (
          SELECT id,0,0,0 FROM start UNION
          SELECT next.id,p.depth+1,p.inferred,${olderBranch}
          FROM path p JOIN claim_version c ON c.id=p.id
            JOIN support s ON s.owner=c.id JOIN mention m ON m.stable_ref=s.stable_ref AND m.path=s.path
            JOIN claim_version next ON next.subject=m.literal COLLATE NOCASE
          WHERE ? AND p.depth<=${depth} AND c.subject!=m.literal COLLATE NOCASE AND instr(c.statement,m.literal)>0
          UNION
          SELECT next.id,p.depth+1,1,${olderBranch}
          FROM path p JOIN claim_version c ON c.id=p.id CROSS JOIN positions
            CROSS JOIN claim_version next
          WHERE ? AND p.depth<=${depth} AND length(c.statement)<=240 AND pos<=length(c.statement)-2
            AND instr(?,substr(' '||c.statement,pos,1))>0
            AND next.subject COLLATE NOCASE >= substr(c.statement,pos,3)
            AND next.subject COLLATE NOCASE < substr(c.statement,pos,3)||char(1114111)
            AND next.subject=substr(c.statement,pos,length(next.subject)) COLLATE NOCASE
            AND instr(?,substr(c.statement,pos+length(next.subject),1))>0
            AND instr(lower(c.subject),lower(next.subject))=0
            AND instr(lower(next.statement),lower(next.subject))>0
            AND NOT EXISTS (SELECT 1 FROM support s
              JOIN mention m ON m.stable_ref=s.stable_ref AND m.path=s.path
              WHERE s.owner=c.id AND m.literal=next.subject COLLATE NOCASE AND instr(c.statement,m.literal)>0)
          LIMIT 65
        ),
        incident AS (
          SELECT r.id,r.type,CASE WHEN r.from_id=start.id THEN r.to_id ELSE r.from_id END peer
          FROM start JOIN graph_relation r ON r.from_id=start.id OR r.to_id=start.id
          WHERE r.type IN ('replaces','challenges','contradicts','depends_on','blocks','enriches')
        ), owners(id,priority,via) AS (
          SELECT p.id,CASE WHEN p.depth=0 THEN 0 ELSE 1+p.depth+8*p.secondary+
            CASE WHEN EXISTS (SELECT 1 FROM json_each(?) WHERE length(value)>=3
              AND instr(lower(c.topic),value)>0) THEN 0 ELSE 2 END END,
            CASE WHEN p.depth=0 THEN 'claim' WHEN p.inferred THEN 'subject_candidate' ELSE 'mention' END
          FROM path p CROSS JOIN claim_version c ON c.id=p.id WHERE p.depth<=${depth} UNION ALL
          SELECT peer,1,type FROM incident UNION ALL SELECT id,1,type FROM incident
        ), pointers AS (
          SELECT s.stable_ref,o.priority,o.via,e.event_time,
            row_number() OVER (PARTITION BY s.stable_ref ORDER BY o.priority,o.via) AS position
          FROM owners o CROSS JOIN support s ON s.owner=o.id CROSS JOIN evidence e USING(stable_ref)
        ) SELECT stable_ref,via,((SELECT count(*)>=65 FROM path) OR
            EXISTS (SELECT id FROM path GROUP BY id HAVING min(depth)>${depth})) AS bounded FROM pointers
          WHERE position=1 ORDER BY priority,event_time DESC,stable_ref LIMIT ${maxRefs + 1}`,
        JSON.stringify(chosen.map((r) => r.id)),
        Number(!!named.length),
        Number(!!named.length),
        Number(!!named.length && !extensive && status.validator >= 12),
        separators,
        separators,
        JSON.stringify([...keys]),
      );
      truncated = rows.length > maxRefs || !!rows[0]?.bounded;
      for (const row of rows.slice(0, maxRefs)) refs.set(row.stable_ref, row.via);
      // A later change to a prerequisite may use a different subject. Treat
      // condition words as search hints, never as proof that a change happened.
      // Reuse other conditions grounded in the same message, for up to two hops.
      const used = new Set(keys);
      const anchorTime = chosen
        .map((r) => r.event_time)
        .filter(Boolean)
        .sort()
        .at(0);
      let conditions = chosen.map((r) => r.condition).filter(Boolean);
      // Conditions can name the old product while the later decision names only
      // the new one. Follow explicit prerequisites through versions of the same
      // subject AND topic, then look for later user evidence on that topic.
      // Keep the connecting statement. A shared topic does not prove a switch.
      if (conditions.length && anchorTime && !extensive && status.validator >= 12) {
        const changes = graph.graphSql(
          `WITH RECURSIVE dependency(owner,id,depth) AS (
            SELECT r.from_id,r.to_id,1 FROM json_each(?) seed
              JOIN graph_relation r ON r.from_id=seed.value AND r.type='depends_on'
            UNION
            SELECT r.from_id,r.to_id,d.depth+1 FROM dependency d
              JOIN claim_version p ON p.id=d.id
              JOIN claim_version v ON v.subject=p.subject COLLATE NOCASE AND v.topic=p.topic
              JOIN graph_relation r ON r.from_id=v.id AND r.type='depends_on'
              WHERE d.depth<2 AND v.condition IS NOT NULL LIMIT 33
          ), updates AS (
            SELECT DISTINCT l.stable_ref,bridge.stable_ref AS via,e.event_time
            FROM dependency d CROSS JOIN claim_version p ON p.id=d.id
              CROSS JOIN claim_locator bridge ON bridge.owner=d.owner
              CROSS JOIN claim_version n ON n.topic=p.topic AND n.event_time>p.event_time AND n.event_time>?
              CROSS JOIN claim_locator l ON l.owner=n.id CROSS JOIN evidence e ON e.stable_ref=l.stable_ref
            WHERE e.speaker='user' AND length(trim(p.topic))>0
            ORDER BY e.event_time DESC,l.stable_ref,via LIMIT 5
          )
          SELECT stable_ref,via,event_time FROM updates
          UNION ALL SELECT NULL,NULL,NULL WHERE (SELECT count(*) FROM dependency)>=33
          ORDER BY event_time DESC,stable_ref,via`,
          JSON.stringify(chosen.filter((r) => r.condition).map((r) => r.id)),
          anchorTime,
        );
        if (changes.length > 4 || changes.some((r) => !r.stable_ref)) truncated = true;
        for (const change of changes.slice(0, 4)) {
          if (!change.stable_ref) continue;
          for (const ref of [change.stable_ref, change.via]) {
            if (!refs.has(ref)) refs.set(ref, 'condition_candidate');
            later.add(ref);
          }
        }
      }
      for (let hop = 0; hop < 2 && conditions.length && status.validator >= 11; hop++) {
        const hints = new Set();
        for (const word of words(conditions.join(' ').toLowerCase())) {
          if (
            used.has(word) ||
            word.length < 3 ||
            /^(?:use[ds]?|using|changes?|changed|changing|when|then|only|unless|would|will|may|depends?|determined|switch(?:es|ed)?|should|different|other|previous|new)$/.test(
              word,
            )
          )
            continue;
          hints.add(word);
          if (word.length > 4 && word.endsWith('s')) hints.add(word.slice(0, -1));
          if (hints.size >= 8) break;
        }
        if (!hints.size) break;
        for (const hint of hints) used.add(hint);
        const related = graph.graphSql(
          `WITH matches AS (
            SELECT s.stable_ref,max(e.event_time) AS at,
              max((SELECT count(*) FROM json_each(?) WHERE instr(lower(n.statement),value))) AS overlap
            FROM graph_fts n JOIN support s ON s.owner=n.id JOIN evidence e USING(stable_ref)
            WHERE graph_fts MATCH ? AND n.kind='claim' AND e.speaker='user'
            GROUP BY s.stable_ref HAVING overlap>0 ORDER BY at DESC,overlap DESC,s.stable_ref LIMIT 4
          ) SELECT m.stable_ref,at,(SELECT group_concat(DISTINCT c.condition) FROM support s
              JOIN claim_version c ON c.id=s.owner WHERE s.stable_ref=m.stable_ref) AS conditions
            FROM matches m ORDER BY at DESC,overlap DESC,m.stable_ref`,
          JSON.stringify([...hints]),
          expression([...hints]),
        );
        conditions = related.map((r) => r.conditions).filter(Boolean);
        for (const r of related) {
          if (!refs.has(r.stable_ref)) refs.set(r.stable_ref, 'condition_candidate');
          if (anchorTime && r.at > anchorTime) later.add(r.stable_ref);
        }
      }
      // Weak matches, incomplete traversals and unresolved disputes keep the
      // original raw budget. A mention by itself never determines the answer.
      const specific =
        overlap(chosen[0]) >= Math.min(2, keys.size) && (keys.size > 1 || [...keys][0]?.length >= 4);
      const conflict =
        chosen.some((r) => r.state === 'disputed') ||
        rows.some((r) => ['challenges', 'contradicts'].includes(r.via));
      if (extensive) reason = 'coverage';
      else if (conflict) reason = 'dispute';
      else if (truncated) reason = 'incomplete_links';
      // Named anchors expand to all versions of the same subject and topic
      // above. A truncated list of keyword-only seeds has no such guarantee.
      else if (searchTruncated && !named.length) reason = 'incomplete_search';
      else if (specific && refs.size) {
        focused = true;
        reason = 'focused';
      }
    }
  }
  function read(ref, via, metadata) {
    if (!context.has(ref)) {
      const raw = api.resolve(ref).toString('utf8');
      const record = JSON.parse(raw);
      // Preserve compound, non-message and workflow envelopes verbatim.
      const field = record.payload?.text ?? record.payload?.message ?? record.message?.content;
      const text = typeof field === 'string' ? field : raw;
      context.set(ref, {
        ref,
        via,
        time: metadata?.timestamp ?? null,
        speaker: metadata?.speaker ?? null,
        text,
      });
    }
    return context.get(ref).text;
  }
  const limit = focused ? 8 : 40;
  let initial = terms.length ? api.fts(expression(terms), { limit }) : [];
  // Only scan the archive after an indexed miss.
  let literalScan = false;
  if (!initial.length && /\p{Script=Han}/u.test(question)) {
    const literals = hanFragments(terms);
    literalScan = literals.length > 0;
    if (literalScan) initial = api.fts(literals, { limit });
  }
  const seeds = initial.map((hit) => read(hit.stable_ref, literalScan ? 'substring' : 'fts', hit));
  const phrases = new Set();
  for (const text of seeds.slice(0, 12)) {
    for (const [s] of text.matchAll(/\b[\p{Lu}][\p{L}'’-]*(?:\s+[\p{Lu}][\p{L}'’-]*)*/gu)) {
      if (words(s).length && !question.toLowerCase().includes(s.toLowerCase())) phrases.add(s);
      if (phrases.size >= 16) break;
    }
    if (phrases.size >= 16) break;
  }
  const expanded = phrases.size ? api.fts(expression([...phrases]), { limit }) : [];
  for (const hit of expanded) read(hit.stable_ref, 'expansion', hit);
  const candidates = [...context.values()];
  // Native role can be 'user' on a tool output. Use the same normalized
  // attribution as FTS, including for graph-only evidence and workflows.
  const pending = [...new Set([...later, ...refs.keys()])].filter((ref) => !context.has(ref));
  if (pending.length) {
    // Two FTS calls, search, pointers, a dependency check, two condition
    // lookups, one metadata lookup and optionally one literal scan.
    const capacity = 96 - 8 - Number(literalScan) - context.size;
    truncated ||= pending.length > capacity;
    const selected = pending.slice(0, capacity);
    const meta = graph.graphSql(
      'SELECT stable_ref,speaker,event_time AS timestamp FROM evidence WHERE stable_ref IN (SELECT value FROM json_each(?))',
      JSON.stringify(selected),
    );
    const byRef = new Map(meta.map((row) => [row.stable_ref, row]));
    for (const ref of selected) read(ref, 'graph', byRef.get(ref));
  }
  // Keep the full raw prefix on coverage requests. Reserve the first raw
  // hit for point lookups and expose later condition witnesses before a cap
  // can crowd them out, even when the graph contains an open dispute.
  const priority = extensive ? [] : [...later, ...(focused ? refs.keys() : [])];
  const ordered = [
    ...new Set([
      ...candidates.slice(0, 1),
      ...priority.map((r) => context.get(r)).filter(Boolean),
      ...context.values(),
    ]),
  ];
  return {
    mode: refs.size ? 'hybrid' : 'raw',
    reason,
    phase: status?.phase ?? null,
    requiresRevalidation: !!status?.requiresRevalidation,
    searchTruncated,
    graphTruncated: truncated,
    rawLimit: limit,
    rawMayHaveMore: initial.length === limit || expanded.length === limit,
    evidence: ordered.map((row) => (refs.has(row.ref) ? { ...row, link: refs.get(row.ref) } : row)),
  };
}
