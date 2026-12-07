import { dropGraphFtsTriggers, syncGraphFts } from './graph-fts.js';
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

export const validatorVersion = 11;
const maxInputBytes = 18000;

const schema = [
  'CREATE TABLE IF NOT EXISTS extraction_state(singleton INTEGER PRIMARY KEY,recipe TEXT,H INTEGER,prefix TEXT,gaps TEXT,validator INTEGER)',
  'CREATE TABLE IF NOT EXISTS synthesis_proposal(id TEXT PRIMARY KEY,conclusion TEXT,members TEXT)',
  'CREATE TABLE IF NOT EXISTS extraction_endpoint(id TEXT PRIMARY KEY, endpoint TEXT NOT NULL, mention TEXT)',
  'CREATE TABLE IF NOT EXISTS extraction_cache(key TEXT PRIMARY KEY,answer TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS extraction_attempt(id INTEGER PRIMARY KEY,key TEXT,input TEXT,model TEXT,raw_output TEXT,usage TEXT,elapsed_ms INTEGER,error TEXT)',
  'CREATE TABLE IF NOT EXISTS claim_version(id TEXT PRIMARY KEY,topic TEXT,subject TEXT,statement TEXT,condition TEXT,authority TEXT,stance TEXT,event_time TEXT)',
  'CREATE TABLE IF NOT EXISTS entity(id TEXT PRIMARY KEY,name TEXT)',
  'CREATE TABLE IF NOT EXISTS mention(entity TEXT,stable_ref TEXT,path TEXT,start INTEGER,literal TEXT,PRIMARY KEY(entity,stable_ref,path,start))',
  'CREATE TABLE IF NOT EXISTS graph_relation(id TEXT PRIMARY KEY,family TEXT,type TEXT,from_id TEXT,to_id TEXT,reason TEXT)',
  'CREATE TABLE IF NOT EXISTS support(owner TEXT,stable_ref TEXT,path TEXT,start INTEGER,excerpt TEXT,PRIMARY KEY(owner,stable_ref,path,start))',
  'CREATE INDEX IF NOT EXISTS relation_out ON graph_relation(from_id,type,id)',
  'CREATE INDEX IF NOT EXISTS relation_in ON graph_relation(to_id,type,id)',
  'CREATE INDEX IF NOT EXISTS claim_topic_time ON claim_version(topic,event_time,id)',
  "CREATE VIEW IF NOT EXISTS evolution AS SELECT * FROM graph_relation WHERE family='EVOLVES'",
  "CREATE VIEW IF NOT EXISTS memory_link AS SELECT * FROM graph_relation WHERE family='memory_link'",
  "CREATE VIEW IF NOT EXISTS entity_relation AS SELECT * FROM graph_relation WHERE family='RELATES_TO'",
].join(';');
export function clearExtraction(db: DatabaseSync, forget: boolean) {
  if (!has(db, 'extraction_state')) return;
  db.exec(
    'DELETE FROM extraction_state; DELETE FROM claim_version; DELETE FROM entity; DELETE FROM mention; DELETE FROM graph_relation; DELETE FROM support',
  );
  if (forget && has(db, 'synthesis_proposal')) db.exec('DELETE FROM synthesis_proposal');
  if (has(db, 'extraction_endpoint')) db.exec('DELETE FROM extraction_endpoint');
  if (forget) db.exec('DELETE FROM extraction_cache; DELETE FROM extraction_attempt');
  syncGraphFts(db);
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
    support = db.prepare('INSERT OR IGNORE INTO next_support VALUES(?,?,?,?,?)'),
    entity = db.prepare('INSERT OR IGNORE INTO next_entity VALUES(?,?)'),
    mention = db.prepare('INSERT OR IGNORE INTO next_mention VALUES(?,?,?,?,?)'),
    edge = db.prepare('INSERT OR IGNORE INTO next_graph_relation VALUES(?,?,?,?,?,?)');
  const cite = (id: string, u: Unit) => support.run(id, u.ref, JSON.stringify(u.path), u.start, u.text);
  for (const part of parts) {
    for (const c of part.claims) {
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
  // The publication transaction rebuilds the index and restores these triggers below.
  dropGraphFtsTriggers(db);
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
    db.exec('DROP TABLE ' + next);
  }
  syncGraphFts(db);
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
    return { recipe: adapter.recipe, H: initial.processed_seq, calls: 0, unchanged: true };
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
    const candidates = [...known.values()]
      .reverse()
      .map((endpoint) => ({ endpoint, score: relevance(endpoint) }));
    for (const { endpoint } of candidates.sort((a, b) => b.score - a.score)) {
      if (p.known.length >= 16) break;
      p.known.push(endpoint);
      if (Buffer.byteLength(JSON.stringify(p.known)) > 2200 || inputBytes(p) > maxInputBytes) p.known.pop();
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
          const offered = p.evidence[0];
          offered.text = '';
          let remaining = maxInputBytes - inputBytes(p),
            length = 0;
          for (const point of unit.text) {
            const bytes = Buffer.byteLength(JSON.stringify(point)) - 2;
            if (bytes > remaining) break;
            remaining -= bytes;
            length += point.length;
          }
          offered.text = unit.text.slice(0, length);
          if (!length) p.evidence.pop();
          gaps.push(
            'Oversized sentence: ' +
              unit.ref +
              ' ' +
              JSON.stringify(unit.path) +
              '@' +
              unit.start +
              '; omitted tail at ' +
              (unit.start + length),
          );
        }
      }
    }
    await flush();
  }
  beginWrite();
  const touched = publish(graph, parts, !!refs, mentions);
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
