import { refreshCrystalIndex } from './graph-fts.js';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, synthesisPrompt, synthesisRecipe, requestCompletion, type Answer } from './extractor.js';
import { has } from './binding.js';
import { originReader, type Citation, type Origin } from './crystal-origin.js';
import { select } from '../types.js';

type Claim = {
  id: string;
  topic: string;
  subject: string;
  statement: string;
  condition: string | null;
  authority: string;
  stance: string;
  event_time: string | null;
};
type Member = Claim & {
  citations: Citation[];
  origin: Origin | null;
  group: string | null;
  objection: boolean;
};
type Relation = { id: string; type: string; from_id: string; to_id: string; reason: string };
const digest = (x: unknown) => hash(JSON.stringify(x));
const norm = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const schema = [
  'CREATE TABLE IF NOT EXISTS crystal_watermark(singleton INTEGER PRIMARY KEY,identity TEXT,H INTEGER,recipe TEXT)',
  'CREATE INDEX IF NOT EXISTS claim_time ON claim_version(event_time)',
  'CREATE TABLE IF NOT EXISTS crystal_basis(cluster TEXT PRIMARY KEY,topic TEXT,subject TEXT,fingerprint TEXT,current_id TEXT,detail TEXT)',
  'CREATE TABLE IF NOT EXISTS crystal_partition(claim_id TEXT PRIMARY KEY,base TEXT NOT NULL,cluster TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS partition_base ON crystal_partition(base,cluster)',
  'CREATE INDEX IF NOT EXISTS partition_cluster ON crystal_partition(cluster,claim_id)',
  'CREATE TABLE IF NOT EXISTS crystal_version(id TEXT PRIMARY KEY,cluster TEXT,signature TEXT,previous TEXT,status TEXT,draft TEXT,conclusion TEXT,event_time TEXT,published_seq INTEGER,groups_count INTEGER,relations_json TEXT)',
  'CREATE INDEX IF NOT EXISTS crystal_time ON crystal_version(event_time)',
  'CREATE INDEX IF NOT EXISTS crystal_current ON crystal_basis(current_id)',
  'CREATE INDEX IF NOT EXISTS crystal_versions ON crystal_version(cluster,signature)',
  'CREATE TABLE IF NOT EXISTS crystal_member(version TEXT,claim_id TEXT,source_group TEXT,contribution TEXT,PRIMARY KEY(version,claim_id))',
  'CREATE TABLE IF NOT EXISTS crystal_ref(cluster TEXT,stable_ref TEXT,PRIMARY KEY(cluster,stable_ref))',
  'CREATE INDEX IF NOT EXISTS crystal_reverse ON crystal_ref(stable_ref,cluster)',
  'CREATE TABLE IF NOT EXISTS crystal_review(seq INTEGER PRIMARY KEY,version TEXT,action TEXT,at TEXT,H INTEGER,text TEXT)',
  'CREATE INDEX IF NOT EXISTS crystal_reviews ON crystal_review(version,seq)',
].join(';');
function audit(db: DatabaseSync, id: string, action: string, H: number, text: string) {
  db.prepare('INSERT INTO crystal_review(version,action,at,H,text) VALUES(?,?,?,?,?)').run(
    id,
    action,
    new Date().toISOString(),
    H,
    text,
  );
}
function retire(db: DatabaseSync, id: string | null, H: number, reason: string) {
  if (
    id &&
    db
      .prepare(
        "UPDATE crystal_version SET status='stale' WHERE id=? AND status IN ('confirmed','unreviewed')",
      )
      .run(id).changes
  )
    audit(db, id, 'stale', H, reason);
}

export function invalidateCrystals(db: DatabaseSync, H: number, priorRefs?: string[]) {
  if (!has(db, 'crystal_basis') || priorRefs?.length === 0) return [];
  const sql =
    'SELECT DISTINCT b.cluster,b.current_id FROM crystal_ref r JOIN crystal_basis b USING(cluster) LEFT JOIN evidence e USING(stable_ref) WHERE e.stable_ref IS NULL AND b.fingerprint IS NOT NULL';
  const query = db.prepare(sql + (priorRefs ? ' AND r.stable_ref=?' : ''));
  const rows = priorRefs ? priorRefs.flatMap((ref) => query.all(ref)) : query.all();
  const changed = [...new Map(rows.map((r) => [r.cluster, r])).values()];
  for (const row of changed) {
    retire(db, row.current_id as string | null, H, 'Source or provenance witness left the visible archive');
    db.prepare('UPDATE crystal_basis SET current_id=NULL,fingerprint=NULL WHERE cluster=?').run(row.cluster);
  }
  refreshCrystalIndex(
    db,
    changed.map((r) => r.current_id as string | null),
  );
  return changed.map((r) => r.cluster);
}

// Include the evaluator in both incremental shortcuts. A previously published
// interpretation must be reconsidered at the same archive and extraction H.
const sourceRules = 'lineage-and-member-synthesis-v6';
export function currentSourceRules(db: DatabaseSync) {
  return (
    has(db, 'crystal_watermark') &&
    String(db.prepare('SELECT identity FROM crystal_watermark').get()?.identity ?? '').startsWith(
      sourceRules + ':',
    )
  );
}

function groupMembers(members: Member[]) {
  // Connected components prevent both copied output and shared ancestry from
  // bridging two apparently independent groups.
  const voters = members.filter((m) => m.origin && !m.objection);
  const parents = voters.map((_, i) => i);
  function root(i: number): number {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]];
      i = parents[i];
    }
    return i;
  }
  const seen = new Map<string, number>();
  voters.forEach((m, i) => {
    for (const key of [
      ...(m.origin!.target ? ['target:' + m.origin!.target] : []),
      ...(m.origin!.input ? ['input:' + m.origin!.input] : []),
      'output:' + m.origin!.output,
      'lineage:' + m.origin!.lineage,
      'text:' + norm(m.statement),
    ]) {
      const prior = seen.get(key);
      if (prior === undefined) seen.set(key, i);
      else parents[root(i)] = root(prior);
    }
  });
  // A test or diff over a directory can include an explicitly selected
  // descendant. Without an archived selection listing these are not disjoint.
  const selected = new Map(voters.map((m, i) => [JSON.stringify([m.origin!.channel, m.origin!.target]), i]));
  voters.forEach((m, i) => {
    const { channel, target } = m.origin!;
    if (channel !== 'artifact' || !target) return;
    for (let parent = dirname(target); ; parent = dirname(parent)) {
      const other = selected.get(JSON.stringify([channel, parent]));
      if (other !== undefined) parents[root(i)] = root(other);
      if (parent === dirname(parent)) break;
    }
  });
  const groups = Map.groupBy(voters, (_, i) => root(i));
  for (const group of groups.values()) {
    const id = digest(
      [
        ...new Set(group.map((m) => [m.origin!.lineage, m.origin!.channel, m.origin!.target].join(':'))),
      ].sort(),
    );
    for (const m of group) m.group = id;
  }
  return groups.size;
}

type AppendDelta = { from: number; recipe: string; claims: string[] };

export function reconcileCrystals(history: DatabaseSync, db: DatabaseSync, H: number, delta?: AppendDelta) {
  if (!has(db, 'extraction_state') || db.prepare('SELECT H FROM extraction_state').get()?.H !== H)
    throw Error('Current M2 extraction required');
  db.exec(schema);
  const identity =
    sourceRules +
    ':' +
    digest([
      db.prepare('SELECT H,prefix,recipe,validator FROM extraction_state').get(),
      has(db, 'synthesis_attempt')
        ? (db
            .prepare('SELECT id,recipe FROM synthesis_attempt WHERE error IS NULL ORDER BY id DESC LIMIT 1')
            .get() ?? null)
        : null,
    ]);
  if (
    db.prepare('SELECT identity FROM crystal_watermark WHERE singleton=1').get()?.identity === identity &&
    !db.prepare('SELECT 1 FROM crystal_basis WHERE fingerprint IS NULL LIMIT 1').get()
  )
    return { H, scanned_claims: 0, touched: [] };
  const proposals = has(db, 'synthesis_proposal')
    ? db
        .prepare('SELECT conclusion,members FROM synthesis_proposal ORDER BY id')
        .all()
        .map((row) => ({
          conclusion: String(row.conclusion),
          members: JSON.parse(String(row.members)) as string[],
        }))
    : [];
  const origin = originReader(history, db);
  const locator =
    has(db, 'claim_locator') && db.prepare('SELECT stable_ref,path,start FROM claim_locator WHERE owner=?');
  const state = db.prepare('SELECT workspace,archive_generation FROM graph_state').get()!;
  const canonical = new Map<string, string>();
  const basisOf = (c: Claim) =>
    digest([state.workspace, state.archive_generation, norm(c.topic), norm(c.subject)]);
  // An append can join two old components via same_topic. Start with *both*
  // endpoints and expand through the previous partition before recomputing.
  // On any withdrawal or recipe/rule change do a clean dependency scan.
  const incremental =
    !!delta &&
    currentSourceRules(db) &&
    !!db.prepare('SELECT 1 FROM crystal_watermark WHERE H=? AND recipe=?').get(delta.from, delta.recipe) &&
    !db.prepare('SELECT 1 FROM crystal_basis WHERE fingerprint IS NULL LIMIT 1').get();
  const affected = new Set<string>();
  const readClaims = (ids?: Set<string>) =>
    select<Claim>(
      db,
      'SELECT * FROM claim_version' +
        (ids ? ' WHERE id IN (SELECT value FROM json_each(?))' : '') +
        ' ORDER BY id',
    ).all(...(ids ? [JSON.stringify([...ids])] : []));
  const active = new Set(delta?.claims);
  if (incremental) {
    const prior = db.prepare('SELECT cluster FROM crystal_partition WHERE base=? LIMIT 1');
    for (const c of readClaims(active)) {
      const base = basisOf(c);
      affected.add(String(prior.get(base)?.cluster ?? base));
    }
    for (const r of db
      .prepare('SELECT claim_id FROM crystal_partition WHERE cluster IN (SELECT value FROM json_each(?))')
      .iterate(JSON.stringify([...affected])))
      active.add(String(r.claim_id));
  }
  const claims = readClaims(incremental ? active : undefined);
  const ids = 'SELECT value FROM json_each(?)',
    activeIds = JSON.stringify([...active]);
  const relations = select<Relation>(
    db,
    `SELECT * FROM graph_relation WHERE type IN ('replaces','challenges','contradicts','same_topic','enriches','confirms')` +
      (incremental ? ` AND (from_id IN (${ids}) OR to_id IN (${ids}))` : '') +
      ' ORDER BY id',
  ).all(...(incremental ? [activeIds, activeIds] : []));
  const neighbors = new Set(relations.flatMap((e) => [e.from_id, e.to_id]).filter((id) => !active.has(id)));
  const nearby = incremental && neighbors.size ? readClaims(neighbors) : [];
  const byId = new Map([...claims, ...nearby].map((c) => [c.id, c]));
  const owners = incremental ? JSON.stringify([...byId.keys(), ...relations.map((e) => e.id)]) : undefined;
  const supports = select<Citation & { owner: string }>(
    db,
    'SELECT s.*,e.source,e.session,e.segment,e.speaker,e.ref_type,e.event_time FROM support s JOIN evidence e USING(stable_ref)' +
      (owners ? ' WHERE owner IN (' + ids + ')' : '') +
      ' ORDER BY owner,stable_ref,path,start',
  ).all(...(owners ? [owners] : []));
  const cites = Map.groupBy(supports, (s) => s.owner);
  function root(id: string): string {
    const next = canonical.get(id);
    if (!next || next === id) return id;
    const key = root(next);
    canonical.set(id, key);
    return key;
  }
  for (const edge of relations) {
    if (edge.type !== 'same_topic') continue;
    const a = byId.get(String(edge.from_id)),
      b = byId.get(String(edge.to_id));
    if (!a || !b || !a.topic || !b.topic) continue;
    const [first, second] = [root(basisOf(a)), root(basisOf(b))].sort();
    if (first !== second) canonical.set(second, first);
  }
  const clusterOf = (c: Claim) => root(basisOf(c));
  const clusters = Map.groupBy(
      claims.filter((c) => c.topic),
      clusterOf,
    ),
    edgesByCluster = new Map<string, Relation[]>();
  for (const e of relations) {
    const keys = new Set(
      [byId.get(e.from_id), byId.get(e.to_id)].filter((c): c is Claim => !!c).map(clusterOf),
    );
    for (const k of keys) {
      const existing = edgesByCluster.get(k);
      if (existing) existing.push(e);
      else edgesByCluster.set(k, [e]);
    }
  }
  const stored = new Map(
    db
      .prepare(
        'SELECT cluster,current_id,topic,subject,fingerprint FROM crystal_basis' +
          (incremental ? ' WHERE cluster IN (' + ids + ')' : ''),
      )
      .all(...(incremental ? [JSON.stringify([...affected])] : []))
      .map((b) => [String(b.cluster), b]),
  );
  if (!incremental) db.exec('DELETE FROM crystal_partition');
  const save = db.prepare(`INSERT INTO crystal_partition VALUES(?,?,?)
    ON CONFLICT(claim_id) DO UPDATE SET base=excluded.base,cluster=excluded.cluster
    WHERE base!=excluded.base OR cluster!=excluded.cluster`);
  for (const c of claims) save.run(c.id, basisOf(c), clusterOf(c));
  const touched: string[] = [];
  const indexChanges: (string | null)[] = [];
  for (const key of new Set([...clusters.keys(), ...stored.keys()])) {
    const base = clusters.get(key) ?? [],
      ids = new Set(base.map((c) => c.id));
    const edges = edgesByCluster.get(key) ?? [];
    const relevant = new Map(base.map((c) => [c.id, c]));
    for (const e of edges)
      for (const id of [e.from_id, e.to_id]) if (byId.has(id)) relevant.set(id, byId.get(id)!);
    const rows = [...relevant.values()];
    const candidates = proposals.filter((p) => p.members.every((id) => relevant.has(id)));
    const old = stored.get(key);
    const members: Member[] = rows.map((c) => {
      const citations = cites.get(c.id) ?? [];
      const primary = locator && locator.get(c.id);
      const main = citations.find(
        (s) =>
          s.excerpt === c.statement &&
          (!primary ||
            (s.stable_ref === primary.stable_ref && s.path === primary.path && s.start === primary.start)),
      );
      const objection =
        ['opposed', 'withdrawn'].includes(c.stance) ||
        edges.some(
          (e) =>
            (e.type === 'replaces' && e.from_id === c.id) ||
            (['challenges', 'contradicts'].includes(e.type) && (e.from_id === c.id || e.to_id === c.id)),
        );
      return {
        ...c,
        citations,
        objection,
        group: null,
        origin: main && ids.has(c.id) ? origin(main, c.authority, c.stance) : null,
      };
    });
    // A transcript arriving late can change source independence without
    // changing a single claim, support span or graph edge.
    const fingerprint = digest([candidates, sourceRules, members, edges.map((e) => [e, cites.get(e.id)])]);
    if (old?.fingerprint === fingerprint) continue;
    touched.push(key);
    const groups = groupMembers(members);
    const synthesis = candidates.find((p) => {
      const contributors = members.filter((m) => p.members.includes(m.id));
      return (
        new Set(contributors.map((m) => m.group).filter(Boolean)).size >= 3 &&
        members.every((m) => !(m.objection || m.condition || m.group) || p.members.includes(m.id))
      );
    });
    const detail = {
      synthesis: synthesis ?? null,
      groups,
      members,
      relations: edges.map((e) => ({ ...e, citations: cites.get(e.id) ?? [] })),
    };
    // A review belongs to the proposition and its native evidence, not to local
    // model aliases or a particular recipe's claim IDs.
    const spans = (rows: Citation[]) => rows.map((s) => [s.stable_ref, s.path, s.start, s.excerpt]);
    const semanticIds = new Map(
      members.map((m) => [
        m.id,
        digest([
          norm(m.subject),
          norm(m.topic),
          m.statement,
          m.condition,
          m.stance,
          m.authority,
          m.objection,
          m.group,
          m.origin,
          spans(m.citations),
        ]),
      ]),
    );
    const signature = digest([
      key,
      synthesis?.conclusion ?? null,
      [...semanticIds.values()].sort(),
      detail.relations
        .map((e) =>
          digest([e.type, semanticIds.get(e.from_id), semanticIds.get(e.to_id), spans(e.citations)]),
        )
        .sort(),
    ]);
    const representative = [...base].sort(
      (a, b) =>
        norm(a.topic).localeCompare(norm(b.topic)) ||
        norm(a.subject).localeCompare(norm(b.subject)) ||
        a.id.localeCompare(b.id),
    )[0];
    const topic = representative?.topic ?? String(old?.topic),
      subject = representative?.subject ?? String(old?.subject);
    const prior = old?.current_id as string | null;
    const current = db
      .prepare('SELECT id,status,signature FROM crystal_version WHERE id=?')
      .get(prior ?? null);
    let id: string | null = null;
    if (current?.signature === signature) id = String(current.id);
    else {
      retire(db, prior, H, 'Membership, scope or relationship evidence changed');
      if (groups >= 3 && synthesis) {
        const past = db
          .prepare(
            'SELECT id,status FROM crystal_version WHERE cluster=? AND signature=? ORDER BY rowid DESC LIMIT 1',
          )
          .get(key, signature);
        if (past?.status === 'dismissed') id = String(past.id);
        else {
          const previous =
            db.prepare('SELECT id FROM crystal_version WHERE cluster=? ORDER BY rowid DESC LIMIT 1').get(key)
              ?.id ?? null;
          id = digest([
            signature,
            db.prepare('SELECT count(*) n FROM crystal_version WHERE signature=?').get(signature)!.n,
          ]);
          const draft = synthesis.conclusion;
          const times = [
            ...members.flatMap((m) => [
              m.event_time,
              ...m.citations.map((s) => s.event_time),
              ...(m.origin ? [m.origin.proof_time] : []),
            ]),
            ...detail.relations.flatMap((e) => e.citations.map((s) => s.event_time)),
          ];
          const time = times.every((t): t is string => t !== null) ? times.sort().at(-1)! : null;
          db.prepare("INSERT INTO crystal_version VALUES(?,?,?,?,'unreviewed',?,?,?,?,?,?)").run(
            id,
            key,
            signature,
            previous,
            draft,
            draft,
            time,
            H,
            groups,
            JSON.stringify(detail.relations),
          );
          for (const m of members)
            db.prepare('INSERT INTO crystal_member VALUES(?,?,?,?)').run(
              id,
              m.id,
              m.group,
              JSON.stringify(m),
            );
          audit(db, id, 'proposed', H, draft);
        }
      }
    }
    indexChanges.push(prior, id);
    db.prepare('INSERT OR REPLACE INTO crystal_basis VALUES(?,?,?,?,?,?)').run(
      key,
      topic,
      subject,
      fingerprint,
      id,
      JSON.stringify(detail),
    );
    db.prepare('DELETE FROM crystal_ref WHERE cluster=?').run(key);
    const put = db.prepare('INSERT OR IGNORE INTO crystal_ref VALUES(?,?)');
    for (const m of members) {
      for (const s of m.citations) put.run(key, s.stable_ref);
      if (m.origin) put.run(key, m.origin.proof);
    }
    for (const e of detail.relations) for (const s of e.citations) put.run(key, s.stable_ref);
  }
  db.prepare('INSERT OR REPLACE INTO crystal_watermark VALUES(1,?,?,?)').run(
    identity,
    H,
    db.prepare('SELECT recipe FROM extraction_state').get()!.recipe,
  );
  refreshCrystalIndex(db, indexChanges);
  return { H, scanned_claims: claims.length + nearby.length, incremental, touched };
}

function synthesisConclusion(answer: Answer, ids: string[]): string | null {
  if (!answer.model || answer.finish !== 'stop') throw Error('Incomplete synthesis: ' + answer.finish);
  const result = JSON.parse(answer.raw);
  if (!Array.isArray(result?.members)) throw Error('Invalid synthesis members');
  if (result.conclusion === null && result.members.length === 0) return null;
  if (
    typeof result.conclusion !== 'string' ||
    !result.conclusion.trim() ||
    JSON.stringify([...result.members].sort()) !== JSON.stringify(ids)
  )
    throw Error('Invalid synthesis or contribution references');
  return result.conclusion;
}

// An explicit management action can synthesize members that never shared a model packet.
export async function synthesizeCrystals(
  history: DatabaseSync,
  db: DatabaseSync,
  H: number,
  budget: number,
  verify: () => void,
) {
  reconcileCrystals(history, db, H);
  db.exec(
    'CREATE TABLE IF NOT EXISTS synthesis_attempt(id INTEGER PRIMARY KEY,recipe TEXT,input TEXT,answer TEXT,error TEXT)',
  );
  const pending = db
    .prepare(
      'SELECT cluster,subject,topic,fingerprint,detail FROM crystal_basis WHERE current_id IS NULL ORDER BY cluster',
    )
    .all();
  let calls = 0;
  for (const row of pending) {
    const detail = JSON.parse(String(row.detail)) as { groups: number; members: Member[] };
    if (detail.groups < 3 || calls >= budget) continue;
    const input = {
      subject: row.subject,
      topic: row.topic,
      members: detail.members.map((m) => ({
        id: m.id,
        statement: m.statement,
        condition: m.condition,
        authority: m.authority,
        stance: m.stance,
        group: m.group,
        objection: m.objection,
        citations: m.citations.map((c) => ({ ref: c.stable_ref, text: c.excerpt })),
      })),
    };
    const encoded = JSON.stringify(input);
    const ids = input.members.map((m) => m.id).sort();
    const cached = db
      .prepare(
        'SELECT answer FROM synthesis_attempt WHERE recipe=? AND input=? AND error IS NULL ORDER BY id DESC LIMIT 1',
      )
      .get(synthesisRecipe, encoded);
    if (cached) {
      try {
        synthesisConclusion(JSON.parse(String(cached.answer)), ids);
        continue;
      } catch {
        // Older versions cached malformed abstentions as successful attempts.
      }
    }
    const prior = db.prepare('SELECT * FROM extraction_state').get();
    db.exec('COMMIT');
    if (history.isTransaction) history.exec('COMMIT');
    calls++;
    let answer,
      accepted: string | null = null,
      problem: string | null = null;
    try {
      answer = await requestCompletion(synthesisPrompt, input, { thinking: true });
      accepted = synthesisConclusion(answer, ids);
    } catch (e) {
      problem = String(e);
    }
    db.exec('BEGIN IMMEDIATE');
    verify();
    const current = db
      .prepare('SELECT fingerprint,current_id FROM crystal_basis WHERE cluster=?')
      .get(row.cluster);
    if (
      !current ||
      current.fingerprint !== row.fingerprint ||
      current.current_id ||
      JSON.stringify(db.prepare('SELECT * FROM extraction_state').get()) !== JSON.stringify(prior)
    )
      throw Error('Stale synthesis basis');
    db.prepare('INSERT INTO synthesis_attempt(recipe,input,answer,error) VALUES(?,?,?,?)').run(
      synthesisRecipe,
      encoded,
      JSON.stringify(answer ?? null),
      problem,
    );
    if (accepted) {
      db.prepare('INSERT OR IGNORE INTO synthesis_proposal VALUES(?,?,?)').run(
        digest([synthesisRecipe, input, accepted]),
        accepted,
        JSON.stringify(ids),
      );
      db.prepare('UPDATE crystal_basis SET fingerprint=NULL WHERE cluster=?').run(row.cluster);
      reconcileCrystals(history, db, H);
    }
    if (problem) {
      db.exec('COMMIT');
      throw Error(problem);
    }
  }
  return { calls, H, recipe: synthesisRecipe };
}

export function inspectCrystals(
  db: DatabaseSync,
  id?: string,
  all = false,
  after: string | null = null,
  before: string | null = null,
) {
  if (!has(db, 'crystal_basis')) return [];
  if (!id) {
    const clauses = all
      ? ['1']
      : ["id IN (SELECT current_id FROM crystal_basis) AND status IN ('confirmed','unreviewed')"];
    if (after) clauses.push('event_time>=?');
    if (before) clauses.push('event_time<?');
    return db
      .prepare(
        'SELECT id,v.cluster,b.topic,b.subject,signature,previous,status,conclusion,event_time,published_seq,groups_count FROM crystal_version v JOIN crystal_basis b USING(cluster) WHERE ' +
          clauses.join(' AND ') +
          " ORDER BY (status='confirmed') DESC,event_time DESC,id",
      )
      .all(...[after, before].filter((v): v is string => v !== null));
  }
  const version = db
    .prepare(
      'SELECT v.*,b.topic,b.subject FROM crystal_version v JOIN crystal_basis b USING(cluster) WHERE id=?',
    )
    .get(id);
  if (!version) throw Error('Unknown crystal version');
  const basis = db
    .prepare('SELECT current_id,fingerprint,detail FROM crystal_basis WHERE cluster=?')
    .get(version.cluster);
  const { relations_json, ...fields } = version;
  return {
    ...fields,
    relations: JSON.parse(String(relations_json)),
    members: db
      .prepare('SELECT contribution FROM crystal_member WHERE version=? ORDER BY claim_id')
      .all(id)
      .map((m) => JSON.parse(String(m.contribution))),
    history: db.prepare('SELECT * FROM crystal_review WHERE version=? ORDER BY seq').all(id),
    reevaluation: basis?.fingerprint
      ? { current: basis.current_id, ...JSON.parse(String(basis.detail)) }
      : { current: null, pending: true },
  };
}

export function reevaluateCrystal(db: DatabaseSync, id: string, H: number) {
  const prior = db
    .prepare(
      'SELECT v.status,b.current_id FROM crystal_version v JOIN crystal_basis b USING(cluster) WHERE v.id=?',
    )
    .get(id);
  if (!prior || prior.status !== 'stale') throw Error('Expected a stale crystal version');
  audit(db, id, 'reevaluate', H, prior.current_id ? String(prior.current_id) : 'No qualifying replacement');
  return inspectCrystals(db, id);
}

export function reviewCrystal(
  db: DatabaseSync,
  id: string,
  action: string,
  text: string | undefined,
  H: number,
) {
  const v = db
    .prepare('SELECT v.* FROM crystal_version v JOIN crystal_basis b ON b.current_id=v.id WHERE v.id=?')
    .get(id);
  const editing = action === 'confirm' && text !== undefined;
  if (!v || (v.status !== 'unreviewed' && !(editing && v.status === 'confirmed')))
    throw Error('Review requires the current unreviewed version');
  if (!['confirm', 'dismiss'].includes(action) || (text !== undefined && !text.trim()))
    throw Error('Invalid review');
  const conclusion = action === 'confirm' ? (text ?? String(v.draft)) : String(v.draft);
  db.prepare('UPDATE crystal_version SET status=?,conclusion=? WHERE id=?').run(
    action === 'confirm' ? 'confirmed' : 'dismissed',
    conclusion,
    id,
  );
  audit(db, id, editing ? 'edit-confirm' : action, H, text ?? conclusion);
  refreshCrystalIndex(db, [id]);
  return inspectCrystals(db, id);
}
