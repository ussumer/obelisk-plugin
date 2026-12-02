import type { DatabaseSync } from 'node:sqlite';
import { has } from './binding.js';
import { evidenceUnits } from './packet.js';
import {
  hash,
  inputBytes,
  model,
  recipe as fathomRecipe,
  type Answer,
  type Endpoint,
  type Extractor,
  type Packet,
  type Unit,
} from './extractor.js';
import { validate, type Projection } from './validate.js';

function sameModel(actual: string) {
  const normalized = actual.replaceAll('.', '-');
  const name = model.replaceAll('.', '-');
  return (
    normalized === name ||
    (normalized.startsWith(name + '-') && /^\d{6,8}$/.test(normalized.slice(name.length + 1)))
  );
}

export const validatorVersion = 2;

const schema = [
  'CREATE TABLE IF NOT EXISTS extraction_state(singleton INTEGER PRIMARY KEY,recipe TEXT,H INTEGER,prefix TEXT,gaps TEXT,validator INTEGER)',
  'CREATE TABLE IF NOT EXISTS extraction_cache(key TEXT PRIMARY KEY,answer TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS extraction_attempt(id INTEGER PRIMARY KEY,key TEXT,input TEXT,model TEXT,raw_output TEXT,usage TEXT,elapsed_ms INTEGER,error TEXT)',
  'CREATE TABLE IF NOT EXISTS claim_version(id TEXT PRIMARY KEY,topic TEXT,subject TEXT,statement TEXT,condition TEXT,authority TEXT,stance TEXT,event_time TEXT)',
  'CREATE TABLE IF NOT EXISTS entity(id TEXT PRIMARY KEY,name TEXT)',
  'CREATE TABLE IF NOT EXISTS mention(entity TEXT,stable_ref TEXT,path TEXT,start INTEGER,literal TEXT,PRIMARY KEY(entity,stable_ref,path,start))',
  'CREATE TABLE IF NOT EXISTS graph_relation(id TEXT PRIMARY KEY,family TEXT,type TEXT,from_id TEXT,to_id TEXT,reason TEXT)',
  'CREATE TABLE IF NOT EXISTS support(owner TEXT,stable_ref TEXT,path TEXT,start INTEGER,excerpt TEXT,PRIMARY KEY(owner,stable_ref,path,start))',
  "CREATE VIEW IF NOT EXISTS evolution AS SELECT * FROM graph_relation WHERE family='EVOLVES'",
  "CREATE VIEW IF NOT EXISTS memory_link AS SELECT * FROM graph_relation WHERE family='memory_link'",
  "CREATE VIEW IF NOT EXISTS entity_relation AS SELECT * FROM graph_relation WHERE family='RELATES_TO'",
].join(';');
export function clearExtraction(db: DatabaseSync, forget: boolean) {
  if (!has(db, 'extraction_state')) return;
  db.exec(
    'DELETE FROM extraction_state; DELETE FROM claim_version; DELETE FROM entity; DELETE FROM mention; DELETE FROM graph_relation; DELETE FROM support',
  );
  if (forget) db.exec('DELETE FROM extraction_cache; DELETE FROM extraction_attempt');
}

function publish(db: DatabaseSync, parts: Projection[]) {
  const claim = db.prepare('INSERT OR IGNORE INTO claim_version VALUES(?,?,?,?,?,?,?,?)'),
    support = db.prepare('INSERT OR IGNORE INTO support VALUES(?,?,?,?,?)'),
    entity = db.prepare('INSERT OR IGNORE INTO entity VALUES(?,?)'),
    mention = db.prepare('INSERT OR IGNORE INTO mention VALUES(?,?,?,?,?)'),
    edge = db.prepare('INSERT OR IGNORE INTO graph_relation VALUES(?,?,?,?,?,?)');
  const cite = (id: string, u: Unit) => support.run(id, u.ref, JSON.stringify(u.path), u.start, u.text);
  for (const part of parts) {
    for (const c of part.claims) {
      claim.run(c.id, c.topic, c.anchor, c.unit.text, c.condition ?? null, c.authority, c.stance, c.time);
      cite(c.id, c.unit);
    }
    for (const { entity: n, unit: u } of part.mentions) {
      entity.run(n.id, n.anchor);
      mention.run(n.id, u.ref, JSON.stringify(u.path), u.start + u.text.indexOf(n.anchor), n.anchor);
    }
    for (const e of part.edges) {
      edge.run(e.id, e.family, e.type, e.from, e.to, e.unit.text);
      cite(e.id, e.unit);
    }
  }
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
  function packet(): Packet {
    const p: Packet = {
      workspace: hash(String(initial.workspace)),
      generation: String(initial.archive_generation),
      H: Number(initial.processed_seq),
      build: adapter.recipe,
      evidence: [],
      known: [],
    };
    return p;
  }
  let p = packet();
  function checkpoint() {
    checkFile();
    graph.exec('COMMIT; BEGIN IMMEDIATE');
    if (JSON.stringify(state()) !== identity) throw new Error('Evidence snapshot changed during extraction');
  }
  async function flush() {
    if (!p.evidence.length) return;
    const body = p.evidence.map((u) => u.text).join('\n');
    const relevance = (e: Endpoint) =>
      Number(body.includes(e.anchor)) * 2 + Number(!!e.topic && body.includes(e.topic));
    const candidates = [...known.values()]
      .reverse()
      .map((endpoint) => ({ endpoint, score: relevance(endpoint) }));
    for (const { endpoint } of candidates.sort((a, b) => b.score - a.score)) {
      if (p.known.length >= 16) break;
      p.known.push(endpoint);
      if (Buffer.byteLength(JSON.stringify(p.known)) > 2200 || inputBytes(p) > 7800) p.known.pop();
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
        if (adapter.recipe === fathomRecipe && !sameModel(answer.model))
          throw new Error('Unexpected reported model ' + answer.model);
        part = validate(answer.raw, p);
      } catch (error) {
        audit.run(
          key,
          JSON.stringify(p),
          answer?.model ?? null,
          answer?.raw ?? null,
          JSON.stringify(answer?.usage ?? null),
          Date.now() - start,
          String(error),
        );
        checkpoint();
        throw error;
      }
      audit.run(
        key,
        JSON.stringify(p),
        answer.model,
        answer.raw,
        JSON.stringify(answer.usage),
        Date.now() - start,
        null,
      );
      graph.prepare('INSERT INTO extraction_cache VALUES(?,?)').run(key, JSON.stringify(answer));
      checkpoint();
    }
    parts.push(part);
    gaps.push(...part.gaps.map((message) => key + ': ' + message));
    for (const c of [...part.claims, ...part.mentions.map((m) => m.entity)]) {
      const { id, kind, anchor, topic, time, ref, locator, statement, condition, authority, stance } = c;
      known.set(id, { id, kind, anchor, topic, time, ref, locator, statement, condition, authority, stance });
    }
    p = packet();
  }
  let month: string | undefined;
  for (const unit of evidenceUnits(history, graph)) {
    const next = unit.time?.slice(0, 7) ?? 'undated';
    if (next !== month) {
      await flush();
      month = next;
    }
    const offer = () => p.evidence.push({ ...unit, e: 'e' + (p.evidence.length + 1) });
    offer();
    if (inputBytes(p) > (known.size && p.evidence.length > 1 ? 5600 : 7800)) {
      p.evidence.pop();
      await flush();
      offer();
      if (inputBytes(p) > 7800) {
        p.evidence.pop();
        gaps.push('Oversized sentence: ' + unit.ref + ' ' + JSON.stringify(unit.path) + '@' + unit.start);
      }
    }
  }
  await flush();
  checkFile();
  clearExtraction(graph, false);
  publish(graph, parts);
  graph
    .prepare('INSERT INTO extraction_state(singleton,recipe,H,prefix,gaps,validator) VALUES(1,?,?,?,?,?)')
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
    calls,
    cache_hits: hits,
    gaps,
    claims: graph.prepare('SELECT count(*) AS n FROM claim_version').get()!.n,
    edges: graph.prepare('SELECT count(*) AS n FROM graph_relation').get()!.n,
  };
}
