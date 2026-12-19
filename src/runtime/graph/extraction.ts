import { dropGraphFtsTriggers, refreshEntityTimes, syncGraphFts } from './graph-fts.js';
import type { DatabaseSync } from 'node:sqlite';
import { has } from './binding.js';
import { evidenceUnits } from './packet.js';
import {
  hash,
  inputBytes,
  type Answer,
  type Endpoint,
  type Extractor,
  type Packet,
  type Unit,
} from './extractor.js';
import { validate, type Projection } from './validate.js';

export const validatorVersion = 12;
const maxInputBytes = 18000;

const schema = [
  'CREATE TABLE IF NOT EXISTS extraction_state(singleton INTEGER PRIMARY KEY,recipe TEXT,H INTEGER,prefix TEXT,gaps TEXT,validator INTEGER)',
  'CREATE TABLE IF NOT EXISTS synthesis_proposal(id TEXT PRIMARY KEY,conclusion TEXT,members TEXT)',
  'CREATE TABLE IF NOT EXISTS extraction_endpoint(id TEXT PRIMARY KEY, endpoint TEXT NOT NULL, mention TEXT)',
  'CREATE TABLE IF NOT EXISTS extraction_cache(key TEXT PRIMARY KEY,answer TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS extraction_attempt(id INTEGER PRIMARY KEY,key TEXT,input TEXT,model TEXT,raw_output TEXT,usage TEXT,elapsed_ms INTEGER,error TEXT)',
  'CREATE TABLE IF NOT EXISTS claim_version(id TEXT PRIMARY KEY,topic TEXT,subject TEXT,statement TEXT,condition TEXT,authority TEXT,stance TEXT,event_time TEXT)',
  'CREATE TABLE IF NOT EXISTS claim_locator(owner TEXT PRIMARY KEY,stable_ref TEXT,path TEXT,start INTEGER,ordinal INTEGER)',
  'CREATE TABLE IF NOT EXISTS extraction_gap(stable_ref TEXT,path TEXT,start INTEGER,end INTEGER,message TEXT)',
  'CREATE INDEX IF NOT EXISTS gap_ref ON extraction_gap(stable_ref,path,start)',
  'CREATE TABLE IF NOT EXISTS entity(id TEXT PRIMARY KEY,name TEXT)',
  'CREATE TABLE IF NOT EXISTS mention(entity TEXT,stable_ref TEXT,path TEXT,start INTEGER,literal TEXT,PRIMARY KEY(entity,stable_ref,path,start))',
  'CREATE TABLE IF NOT EXISTS graph_relation(id TEXT PRIMARY KEY,family TEXT,type TEXT,from_id TEXT,to_id TEXT,reason TEXT)',
  'CREATE TABLE IF NOT EXISTS support(owner TEXT,stable_ref TEXT,path TEXT,start INTEGER,excerpt TEXT,PRIMARY KEY(owner,stable_ref,path,start))',
  'CREATE INDEX IF NOT EXISTS relation_out ON graph_relation(from_id,type,id)',
  'CREATE INDEX IF NOT EXISTS relation_in ON graph_relation(to_id,type,id)',
  'CREATE INDEX IF NOT EXISTS claim_topic_time ON claim_version(topic,event_time,id)',
  'CREATE INDEX IF NOT EXISTS claim_subject ON claim_version(subject COLLATE NOCASE,topic)',
  'CREATE INDEX IF NOT EXISTS support_ref ON support(stable_ref,owner)',
  'CREATE INDEX IF NOT EXISTS mention_ref ON mention(stable_ref,entity)',
  "CREATE VIEW IF NOT EXISTS evolution AS SELECT * FROM graph_relation WHERE family='EVOLVES'",
  "CREATE VIEW IF NOT EXISTS memory_link AS SELECT * FROM graph_relation WHERE family='memory_link'",
  "CREATE VIEW IF NOT EXISTS entity_relation AS SELECT * FROM graph_relation WHERE family='RELATES_TO'",
].join(';');
export function clearExtraction(db: DatabaseSync) {
  if (!has(db, 'extraction_state')) return;
  db.exec(
    'DELETE FROM extraction_state; DELETE FROM claim_version; DELETE FROM entity; DELETE FROM mention; DELETE FROM graph_relation; DELETE FROM support',
  );
  if (has(db, 'synthesis_proposal')) db.exec('DELETE FROM synthesis_proposal');
  if (has(db, 'claim_locator')) db.exec('DELETE FROM claim_locator');
  if (has(db, 'extraction_gap')) db.exec('DELETE FROM extraction_gap');
  if (has(db, 'extraction_endpoint')) db.exec('DELETE FROM extraction_endpoint');
  db.exec('DELETE FROM extraction_cache; DELETE FROM extraction_attempt');
  syncGraphFts(db);
}

// A lost witness invalidates the whole dependent proposition, even if another
// quote survives. Leave unrelated rows intact, but fence publication until a
// complete re-projection (with packet cache reuse) succeeds.
export function withdrawEvidence(db: DatabaseSync, refs?: string[]) {
  if (!has(db, 'extraction_state') || refs?.length === 0) return;
  const gaps = has(db, 'extraction_gap');
  db.exec('CREATE TEMP TABLE lost_ref(stable_ref TEXT PRIMARY KEY)');
  if (refs) db.prepare('INSERT INTO lost_ref SELECT value FROM json_each(?)').run(JSON.stringify(refs));
  else
    db.exec(`INSERT INTO lost_ref SELECT stable_ref FROM support UNION SELECT stable_ref FROM mention
    ${gaps ? 'UNION SELECT stable_ref FROM extraction_gap' : ''}
    EXCEPT SELECT stable_ref FROM evidence`);
  // The aggregate gap list has packet ids but no native refs. Rebuild it
  // even when the withdrawn evidence produced only rejected proposals.
  const removedGaps =
    gaps && db.prepare('DELETE FROM extraction_gap WHERE stable_ref IN lost_ref').run().changes;
  if (
    !db
      .prepare(
        `SELECT 1 FROM lost_ref r WHERE EXISTS(SELECT 1 FROM support s WHERE s.stable_ref=r.stable_ref)
    OR EXISTS(SELECT 1 FROM mention m WHERE m.stable_ref=r.stable_ref) LIMIT 1`,
      )
      .get()
  ) {
    if (removedGaps) db.exec('DELETE FROM extraction_state');
    db.exec('DROP TABLE temp.lost_ref');
    return;
  }
  db.exec(`DELETE FROM extraction_state;
    CREATE TEMP TABLE withdrawn(id TEXT PRIMARY KEY);
    INSERT OR IGNORE INTO withdrawn SELECT owner FROM support WHERE stable_ref IN lost_ref;
    CREATE TEMP TABLE changed_entity AS SELECT DISTINCT entity FROM mention WHERE stable_ref IN lost_ref;
    DELETE FROM mention WHERE stable_ref IN lost_ref;
    INSERT OR IGNORE INTO withdrawn SELECT entity FROM changed_entity c
      WHERE NOT EXISTS(SELECT 1 FROM mention m WHERE m.entity=c.entity);
    INSERT OR IGNORE INTO withdrawn SELECT id FROM graph_relation WHERE from_id IN withdrawn OR to_id IN withdrawn;
    DELETE FROM support WHERE owner IN withdrawn;
    DELETE FROM graph_relation WHERE id IN withdrawn;
    DELETE FROM claim_version WHERE id IN withdrawn;
    DELETE FROM entity WHERE id IN withdrawn;
    UPDATE entity SET name=(SELECT literal FROM mention m WHERE m.entity=entity.id ORDER BY stable_ref,path,start LIMIT 1)
      WHERE id IN changed_entity;`);
  if (has(db, 'claim_locator')) db.exec('DELETE FROM claim_locator WHERE owner IN withdrawn');
  if (has(db, 'crystal_partition')) db.exec('DELETE FROM crystal_partition WHERE claim_id IN withdrawn');
  if (has(db, 'extraction_endpoint'))
    db.exec('DELETE FROM extraction_endpoint WHERE id IN withdrawn OR id IN changed_entity');
  if (has(db, 'synthesis_proposal'))
    db.exec(
      'DELETE FROM synthesis_proposal WHERE EXISTS(SELECT 1 FROM json_each(members) WHERE value IN withdrawn)',
    );
  db.exec('DROP TABLE temp.changed_entity; DROP TABLE temp.withdrawn; DROP TABLE temp.lost_ref');
}

function endpointOf({
  id,
  kind,
  anchor,
  topic,
  time,
  ref,
  locator,
  statement,
  condition,
  authority,
  stance,
}: Endpoint): Endpoint {
  return { id, kind, anchor, topic, time, ref, locator, statement, condition, authority, stance };
}

function publish(db: DatabaseSync, parts: Projection[], append: boolean, mentions: Map<string, Unit>) {
  const keys: Record<string, string[]> = {
    claim_version: ['id'],
    claim_locator: ['owner'],
    entity: ['id'],
    mention: ['entity', 'stable_ref', 'path', 'start'],
    graph_relation: ['id'],
    support: ['owner', 'stable_ref', 'path', 'start'],
  };
  for (const table of Object.keys(keys)) {
    db.exec('CREATE TEMP TABLE next_' + table + ' AS SELECT * FROM ' + table + ' LIMIT 0');
    db.exec(
      'CREATE UNIQUE INDEX temp.idx_' + table + ' ON next_' + table + '(' + keys[table].join(',') + ')',
    );
  }
  const claim = db.prepare('INSERT OR IGNORE INTO next_claim_version VALUES(?,?,?,?,?,?,?,?)'),
    locate = db.prepare('INSERT OR IGNORE INTO next_claim_locator VALUES(?,?,?,?,?)'),
    support = db.prepare('INSERT OR IGNORE INTO next_support VALUES(?,?,?,?,?)'),
    entity = db.prepare('INSERT OR IGNORE INTO next_entity VALUES(?,?)'),
    mention = db.prepare('INSERT OR IGNORE INTO next_mention VALUES(?,?,?,?,?)'),
    edge = db.prepare('INSERT OR IGNORE INTO next_graph_relation VALUES(?,?,?,?,?,?)');
  const cite = (id: string, u: Unit) => support.run(id, u.ref, JSON.stringify(u.path), u.start, u.text);
  const positions = new Map<string, number>();
  if (!append) db.exec('DELETE FROM extraction_gap');
  const gap = db.prepare('INSERT INTO extraction_gap VALUES(?,?,?,?,?)');
  for (const part of parts) {
    for (const { unit: u, message } of part.rejected)
      gap.run(u.ref, JSON.stringify(u.path), u.start, u.start + u.text.length, message);
    // Each native record is offered once, possibly in several consecutive
    // packets. Proposal order and the stable id hash do not encode chronology.
    const ordered = [...part.claims].sort(
      (a, b) => Number(a.unit.e.slice(1)) - Number(b.unit.e.slice(1)) || a.unit.start - b.unit.start,
    );
    for (const c of ordered) {
      claim.run(
        c.id,
        c.topic,
        c.anchor,
        c.statement ?? c.unit.text,
        c.condition ?? null,
        c.authority,
        c.stance,
        c.time,
      );
      cite(c.id, c.unit);
      const ordinal = positions.get(c.unit.ref) ?? 0;
      locate.run(c.id, c.unit.ref, JSON.stringify(c.unit.path), c.unit.start, ordinal);
      positions.set(c.unit.ref, ordinal + 1);
      for (const u of c.additionalSupport ?? []) cite(c.id, u);
    }
    for (const { entity: n, unit: u } of part.mentions) {
      mentions.set(n.id + n.locator, u);
      mentions.set(n.id, u);
      entity.run(n.id, n.anchor);
      mention.run(n.id, u.ref, JSON.stringify(u.path), u.start, n.anchor);
    }
    for (const e of part.edges) {
      edge.run(e.id, e.family, e.type, e.from, e.to, e.unit.text);
      cite(e.id, e.unit);
      for (const u of e.additionalSupport ?? []) cite(e.id, u);
      for (const n of e.mentions ?? []) {
        const u = mentions.get(n.id + n.locator) ?? mentions.get(n.id);
        if (!u) throw Error('Missing mention for relation endpoint ' + n.id);
        cite(e.id, u);
      }
    }
  }
  const incremental = append && has(db, 'graph_fts_key');
  if (!incremental) dropGraphFtsTriggers(db);
  const touched: Record<string, number> = {};
  for (const [table, columns] of Object.entries(keys)) {
    const next = 'next_' + table;
    const match = columns.map((k) => 'n.' + k + '=' + table + '.' + k).join(' AND ');
    const removed = append
      ? { changes: 0 }
      : db
          .prepare(
            'DELETE FROM ' + table + ' WHERE NOT EXISTS(SELECT 1 FROM ' + next + ' n WHERE ' + match + ')',
          )
          .run();
    const inserted = append
      ? db.prepare('INSERT OR IGNORE INTO ' + table + ' SELECT * FROM ' + next).run()
      : db
          .prepare(
            'INSERT OR REPLACE INTO ' + table + ' SELECT * FROM ' + next + ' EXCEPT SELECT * FROM ' + table,
          )
          .run();
    touched[table] = Number(removed.changes) + Number(inserted.changes);
    if (incremental && table === 'mention' && inserted.changes) refreshEntityTimes(db);
    db.exec('DROP TABLE ' + next);
  }
  if (!incremental) syncGraphFts(db);
  return touched;
}

export async function extract(
  history: DatabaseSync,
  graph: DatabaseSync,
  adapter: Extractor,
  maxCalls: number,
  checkFile: () => void,
) {
  graph.exec(schema);
  if (
    !graph
      .prepare('PRAGMA table_info(extraction_state)')
      .all()
      .some((c) => c.name === 'validator')
  )
    graph.exec('ALTER TABLE extraction_state ADD COLUMN validator INTEGER');
  const state = () =>
    graph
      .prepare('SELECT workspace,archive_generation,processed_seq,processed_prefix,build_id FROM graph_state')
      .get()!;
  const initial = state(),
    identity = JSON.stringify(initial);
  const existing = graph.prepare('SELECT * FROM extraction_state WHERE singleton=1').get();
  if (
    existing?.recipe === adapter.recipe &&
    existing.validator === validatorVersion &&
    existing.H === initial.processed_seq &&
    existing.prefix === initial.processed_prefix
  )
    return { recipe: adapter.recipe, H: initial.processed_seq, calls: 0, unchanged: true, delta: undefined };
  const parts: Projection[] = [],
    known = new Map<string, Endpoint>(),
    gaps: string[] = [];
  const cache = graph.prepare('SELECT answer FROM extraction_cache WHERE key=?');
  const audit = graph.prepare(
    'INSERT INTO extraction_attempt(key,input,model,raw_output,usage,elapsed_ms,error) VALUES(?,?,?,?,?,?,?)',
  );
  let calls = 0,
    hits = 0;
  const build = adapter.recipe;
  function packet(): Packet {
    const p: Packet = {
      workspace: hash(String(initial.workspace)),
      generation: String(initial.archive_generation),
      H: Number(initial.processed_seq),
      build,
      evidence: [],
      known: [],
    };
    return p;
  }
  let p = packet();
  const publication = () => graph.prepare('SELECT * FROM extraction_state WHERE singleton=1').get();
  const previous = JSON.stringify(existing);
  graph.exec('COMMIT; BEGIN');
  if (JSON.stringify(state()) !== identity || JSON.stringify(publication()) !== previous)
    throw Error('Graph changed before extraction');
  const delta =
    existing?.validator === validatorVersion &&
    existing.recipe === build &&
    Number(existing.H) < Number(initial.processed_seq)
      ? history
          .prepare('SELECT kind,stable_ref FROM ingest_changes WHERE seq>? AND seq<=? ORDER BY seq')
          .all(existing.H, initial.processed_seq)
      : undefined;
  const refs = delta?.every((x) => x.kind === 'record' && typeof x.stable_ref === 'string')
    ? delta.map((x) => String(x.stable_ref))
    : undefined;
  const mentions = new Map<string, Unit>();
  if (refs) {
    gaps.push(...JSON.parse(String(existing!.gaps)));
    for (const row of graph
      .prepare('SELECT endpoint,mention FROM extraction_endpoint ORDER BY rowid')
      .iterate()) {
      const endpoint: Endpoint = JSON.parse(String(row.endpoint));
      known.set(endpoint.id, endpoint);
      if (row.mention) {
        const u: Unit = JSON.parse(String(row.mention));
        mentions.set(endpoint.id + endpoint.locator, u);
        mentions.set(endpoint.id, u);
      }
    }
  }
  let rowsRead = 0;
  const evidence = [...evidenceUnits(history, graph, true, refs, () => rowsRead++)];
  graph.exec('COMMIT');
  history.exec('COMMIT');
  function beginWrite() {
    graph.exec('BEGIN IMMEDIATE');
    checkFile();
    if (JSON.stringify(state()) !== identity || JSON.stringify(publication()) !== previous)
      throw Error('Evidence snapshot or publication changed during extraction');
  }
  const endpointBytes = new WeakMap<Endpoint, number>();
  async function flush() {
    if (!p.evidence.length) return;
    const normalize = (s: string) => s.normalize('NFKC').toLowerCase();
    const body = normalize(p.evidence.map((u) => u.text).join('\n'));
    const relevance = (e: Endpoint) => {
      const anchor = normalize(e.anchor),
        topic = normalize(e.topic),
        statement = normalize(e.statement ?? '');
      const tokens = new Set((anchor + ' ' + topic).match(/[\p{L}\p{N}]{2,}/gu));
      let score =
        Number(!!anchor && body.includes(anchor)) * 4 +
        Number(!!topic && body.includes(topic)) * 2 +
        Number(!!statement && body.includes(statement));
      for (const token of tokens) if (body.includes(token)) score++;
      return score;
    };
    const latest = p.evidence
      .map((u) => u.time)
      .filter((x): x is string => !!x)
      .sort()
      .at(-1);
    const candidates = [...known.values()]
      .reverse()
      .filter((endpoint) => !latest || !endpoint.time || endpoint.time <= latest)
      .map((endpoint) => ({ endpoint, score: relevance(endpoint) }));
    // Both budgets include the empty [] already. Only the next endpoint
    // and its comma cost more bytes. Skip oversized entries, not later fits.
    let remaining = Math.min(2200 - 2, maxInputBytes - inputBytes(p));
    for (const { endpoint } of candidates.sort((a, b) => b.score - a.score)) {
      if (p.known.length >= 16) break;
      const bytes = endpointBytes.get(endpoint) ?? Buffer.byteLength(JSON.stringify(endpoint));
      endpointBytes.set(endpoint, bytes);
      const cost = bytes + (p.known.length ? 1 : 0);
      if (cost > remaining) continue;
      p.known.push(endpoint);
      remaining -= cost;
    }
    // H identifies the invocation. Reuse only if every item offered to the model
    // (including prior endpoints) is still identical under this checked prefix.
    const key = hash(JSON.stringify({ ...p, H: undefined }));
    const cached = cache.get(key);
    let answer: Answer | undefined, part: Projection;
    if (cached) {
      answer = JSON.parse(String(cached.answer)) as Answer;
      part = validate(answer.raw, p);
      hits++;
    } else {
      if (calls >= maxCalls) throw new Error('Extraction call budget exhausted before packet ' + key);
      calls++;
      const start = Date.now();
      try {
        answer = await adapter.run(p);
        if (!answer.model || (answer.finish !== undefined && answer.finish !== 'stop'))
          throw new Error(
            'Incomplete extraction: ' + answer.finish + ' (reported model ' + answer.model + ')',
          );
        part = validate(answer.raw, p);
      } catch (error) {
        beginWrite();
        audit.run(
          key,
          JSON.stringify(p),
          answer?.model ?? null,
          answer?.raw ?? null,
          JSON.stringify(answer?.usage ?? null),
          Date.now() - start,
          String(error),
        );
        graph.exec('COMMIT');
        throw error;
      }
      beginWrite();
      audit.run(
        key,
        JSON.stringify(p),
        answer.model,
        answer.raw,
        JSON.stringify(answer.usage),
        Date.now() - start,
        null,
      );
      const won = graph
        .prepare('INSERT OR IGNORE INTO extraction_cache VALUES(?,?)')
        .run(key, JSON.stringify(answer));
      graph.exec('COMMIT');
      if (!won.changes) part = validate(JSON.parse(String(cache.get(key)!.answer)).raw, p);
    }
    parts.push(part);
    gaps.push(...part.gaps.map((message) => key + ': ' + message));
    for (const c of [...part.claims, ...part.mentions.map((m) => m.entity)]) {
      known.delete(c.id);
      known.set(c.id, endpointOf(c));
    }
    p = packet();
  }
  {
    let month: string | undefined;
    for (const unit of evidence) {
      const next = unit.time?.slice(0, 7) ?? 'undated';
      if (next !== month) {
        await flush();
        month = next;
      }
      if (p.evidence.length === 32) await flush();
      const offer = () => p.evidence.push({ ...unit, e: 'e' + (p.evidence.length + 1) });
      offer();
      if (inputBytes(p) > (known.size && p.evidence.length > 1 ? 15000 : maxInputBytes)) {
        p.evidence.pop();
        await flush();
        offer();
        if (inputBytes(p) > maxInputBytes) {
          // Walk the string once. Packet limits are JSON UTF-8 bytes, whereas
          // the published locator counts UTF-16 code units in the original field.
          let offered = p.evidence[0];
          offered.text = '';
          let remaining = maxInputBytes - inputBytes(p);
          for (const point of unit.text) {
            const bytes = Buffer.byteLength(JSON.stringify(point)) - 2;
            if (bytes > remaining && offered.text) {
              const start = offered.start + offered.text.length;
              await flush();
              offered = { ...unit, e: 'e1', start, text: '' };
              p.evidence.push(offered);
              remaining = maxInputBytes - inputBytes(p);
            }
            if (bytes > remaining)
              throw Error('Evidence locator exceeds extraction packet budget: ' + unit.ref);
            remaining -= bytes;
            offered.text += point;
          }
        }
      }
    }
    await flush();
  }
  beginWrite();
  const touched = publish(graph, parts, !!refs, mentions);
  // M3 consumes the exact append set in this same transaction. Rebuilds and
  // validation upgrades deliberately carry no shortcut.
  // A new transcript can resolve a formerly missing parent, or make a parent
  // id ambiguous. Even an empty packet then requires a fresh lineage check.
  const newSegment =
    refs &&
    graph
      .prepare(
        `WITH added(ref) AS (SELECT value FROM json_each(?))
    SELECT 1 FROM evidence e WHERE stable_ref IN added AND NOT EXISTS(
      SELECT 1 FROM evidence old WHERE old.source=e.source AND old.session=e.session AND old.segment=e.segment
        AND old.stable_ref NOT IN added) LIMIT 1`,
      )
      .get(JSON.stringify(refs));
  const changed =
    refs && !newSegment
      ? {
          from: Number(existing!.H),
          recipe: adapter.recipe,
          claims: [
            ...new Set(
              parts.flatMap((part) => [
                ...part.claims.map((c) => c.id),
                ...part.edges.filter((e) => e.family !== 'RELATES_TO').flatMap((e) => [e.from, e.to]),
                ...part.syntheses.flatMap((s) => s.members),
              ]),
            ),
          ],
        }
      : undefined;
  if (!refs) graph.exec('DELETE FROM extraction_endpoint');
  const addSynthesis = graph.prepare('INSERT OR IGNORE INTO synthesis_proposal VALUES(?,?,?)');
  for (const part of parts)
    for (const proposal of part.syntheses)
      addSynthesis.run(hash(JSON.stringify(proposal)), proposal.conclusion, JSON.stringify(proposal.members));
  const saveEndpoint = graph.prepare('INSERT OR REPLACE INTO extraction_endpoint VALUES(?,?,?)');
  for (const part of parts)
    for (const node of [...part.claims, ...part.mentions.map((m) => m.entity)]) {
      const endpoint = endpointOf(node);
      saveEndpoint.run(
        node.id,
        JSON.stringify(endpoint),
        endpoint.kind === 'entity' ? JSON.stringify(mentions.get(node.id + endpoint.locator)) : null,
      );
    }
  graph
    .prepare(
      'INSERT OR REPLACE INTO extraction_state(singleton,recipe,H,prefix,gaps,validator) VALUES(1,?,?,?,?,?)',
    )
    .run(
      adapter.recipe,
      initial.processed_seq,
      initial.processed_prefix,
      JSON.stringify(gaps),
      validatorVersion,
    );
  return {
    delta: changed,
    recipe: adapter.recipe,
    H: initial.processed_seq,
    packets: parts.length,
    touched,
    evidence_reads: rowsRead,
    append: !!refs,
    calls,
    cache_hits: hits,
    gaps,
    claims: graph.prepare('SELECT count(*) AS n FROM claim_version').get()!.n,
    edges: graph.prepare('SELECT count(*) AS n FROM graph_relation').get()!.n,
  };
}
