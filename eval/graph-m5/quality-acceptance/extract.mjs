// Offline Extractor adapter for independently annotated histories.
// node extract.mjs plan GRAPH_MODULE_DIR WORK_DIR
// node extract.mjs run GRAPH_MODULE_DIR WORK_DIR REFERENCE_UNITS ANNOTATIONS OUT_DIR PHASE
// WORK_DIR must contain a copy of history.sqlite. Plan each archive separately.
// Reference units are the plan for this history. Compare its prefix separately
// to the earlier units.json before reusing that phase's annotations.
// Annotations contain explicit decisions, never rules or generated answers.
// A row "subject/topic|f2 r3b+2 p4[if_enabled]" means firsthand at unit 2,
// report at clause b of unit 3 (also citing 2), suggestion at 4 with a scope.
// "N 4:literal|7:another name" selects mentions. "E 2>3b 4?2" links claims.
// "D 4:literal|depends_on|7:another name|8" links named actions citing 8.
// "S 1 2 3|..." supplies a synthesis. "Q 8a|..." selects an explicit subspan.
// The production validator is authoritative. Use a clean work dir for each run.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const [mode, modules, dir, reference, annotations, dest, phase] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(resolve(modules, name + '.js')).href);
const { graphMain } = await load('cli');
const { evidenceUnits } = await load('packet');
const { hash, prompt, inputBytes } = await load('extractor');
const { extractionFormat } = await load('extraction-schema');
const { validate } = await load('validate');
const { validatorVersion } = await load('extraction');
const { frozenPair } = await load('freeze');
assert.equal(validatorVersion, 12);
const h = join(dir, 'history.sqlite');
const g = join(dir, 'graph.sqlite');
const args = ['--history', h, '--graph', g];
const save = (name, value) => writeFileSync(join(dir, name), value);
const unitsFile = 'units.json';
const read = (path) => readFileSync(path, 'utf8');
const model = 'codex-gpt-6-offline-annotations';
const recipe = hash(JSON.stringify([model, prompt, extractionFormat, read(new URL(import.meta.url))]));
const roles = {
  a: ['user_decision', 'adopted'], o: ['user_decision', 'opposed'],
  w: ['user_decision', 'withdrawn'], p: ['assistant_suggestion', 'proposed'],
  f: ['firsthand_account', 'observed'], r: ['attributed_report', 'reported'],
  t: ['tool_fact', 'observed'],
};
const types = {
  '>': 'enriches', '=': 'confirms', '!': 'challenges', '%': 'replaces',
  '~': 'same_topic', '^': 'supports', '*': 'example_of', '?': 'depends_on',
  '#': 'blocks', '/': 'contradicts',
};
// Clause labels are only an exact substring selector for HTML/text records.
// No markup is rewritten, and nothing is selected without an annotation.
function clauses(text) {
  return text.split(/(?:<\/?(?:div|ol|li|ul|br|p|h[1-6]|pre|table|tr|td|th|tbody|thead|blockquote)\b[^>]*>)+|(?<=[.!?])\s+(?=[A-Z])/gi)
    .map(s => s.trim()).filter(Boolean);
}
function label(n, i) {
  return String(n) + (i ? String.fromCharCode(97 + i) : '');
}
function recordPositions(units) {
  const ids = new Map();
  return units.map(({ ref, speaker, source, time, text, path, start }) => {
    if (!ids.has(ref)) ids.set(ref, ids.size + 1);
    return { message: ids.get(ref), speaker, source, time, text, path, start };
  });
}
if (mode === 'plan') {
  await graphMain('build', args);
  const history = new DatabaseSync(h, { readOnly: true });
  const graph = new DatabaseSync(g, { readOnly: true });
  const units = [...evidenceUnits(history, graph, true)];
  const rows = recordPositions(units);
  save(unitsFile, JSON.stringify(rows));
  const state = graph.prepare('SELECT * FROM graph_state').get();
  const packet = { workspace: hash(state.workspace), generation: state.archive_generation,
    H: state.processed_seq, build: recipe, evidence: [], known: [] };
  let preview = '', previous, group = 0;
  // Predicted boundaries for reading. Only native packet IDs can be used at run time.
  units.forEach((u, i) => {
    packet.evidence.push({ ...u, e: 'e' + (packet.evidence.length + 1) });
    if (packet.evidence.length > 32 || inputBytes(packet) > (group === 1 ? 18000 : 15000))
      packet.evidence = [{ ...u, e: 'e1' }];
    if (packet.evidence.length === 1) preview += '\n===== P' + (++group) + ' =====\n';
    if (previous !== u.ref) {
      previous = u.ref;
      preview += '-- ' + rows[i].message + ' ' + u.time + ' ' + u.speaker + '\n';
    }
    const parts = clauses(u.text);
    preview += (i + 1) + ' ' + (parts.length
      ? parts.map((s, j) => (j ? '[' + label(i + 1, j) + '] ' : '') + s).join(' ')
      : u.text) + '\n';
  });
  save('units.txt', preview);
  graph.close();
  history.close();
  process.exit(0);
}
assert.equal(mode, 'run');
const rows = JSON.parse(read(join(dir, unitsFile)));
const index = JSON.parse(read(reference));
assert.deepEqual(rows, index.slice(0, rows.length), 'Unverified common prefix');
const numberOf = id => Number.parseInt(id, 10);
const spans = new Map();
function literal(id) {
  const n = numberOf(id);
  const u = index[n - 1];
  const part = spans.get(id) ?? clauses(u.text).find((_, j) => label(n, j) === id);
  assert(part, 'Unknown clause ' + id);
  return part;
}
function clauseOffset(id) {
  const n = numberOf(id);
  const { text } = index[n - 1];
  const parts = clauses(text);
  if (spans.has(id)) return text.indexOf(spans.get(id));
  let from = 0;
  for (const [j, part] of parts.entries()) {
    const start = text.indexOf(part, from);
    assert(start >= from);
    if (label(n, j) === id) return start;
    from = start + part.length;
  }
  throw new Error('Missing literal selector ' + id);
}
const claims = new Map(), mentions = new Map(), links = [], named = [], syntheses = [];
const list = s => s.trim().split(/\s+/);
function mention(spec) {
  const n = numberOf(spec);
  const name = spec.slice(spec.indexOf(':') + 1);
  assert(index[n - 1].text.includes(name), 'Unknown mention ' + spec);
  mentions.set(spec, { n, name });
}
for (const raw of read(annotations).split(/\r?\n/)) {
  const row = raw.trim();
  if (!row || row.startsWith('//')) continue;
  const [code, ...args] = row.slice(2).split('|');
  if (row.startsWith('Q ')) {
    assert(index[numberOf(code) - 1].text.includes(args[0]), 'Unknown span ' + row);
    spans.set(code, args[0]);
  }
  else if (row.startsWith('N ')) row.slice(2).split('|').forEach(mention);
  else if (row.startsWith('D ')) {
    const [type, to, cite] = args;
    mention(code);
    mention(to);
    literal(cite);
    named.push({ from: code, type, to, cite });
  } else if (row.startsWith('S ')) syntheses.push({ keys: list(code), conclusion: args[0] });
  else if (row.startsWith('E ')) {
    for (const spec of list(code)) {
      const [, from, op, to] = /^(\d+[a-z]?)([^a-z0-9])(\d+[a-z]?)$/.exec(spec) ?? [];
      assert(types[op], 'Unknown edge ' + spec);
      links.push({ from, to, type: types[op] });
    }
  } else {
    const [subject, specs] = row.split('|');
    const [anchor, topic] = subject.split('/');
    assert(anchor && topic && specs, 'Invalid annotation ' + row);
    for (const spec of list(specs)) {
      const [, role, key, extras, scope] = /^([a-z])(\d+[a-z]?)([+\d]*)(?:\[(.+)\])?$/.exec(spec) ?? [];
      assert(roles[role] && !claims.has(key), 'Invalid or repeated annotation ' + spec);
      const [authority, stance] = roles[role];
      claims.set(key, { n: numberOf(key), quote: literal(key), anchor, topic, authority, stance,
        condition: scope?.replaceAll('_', ' ') ?? null, extra: extras.split('+').slice(1).map(Number) });
    }
  }
}
for (const { from, to } of links)
  assert(claims.has(from) && claims.has(to), 'Unknown claim in link ' + from + ' ' + to);
for (const s of syntheses)
  for (const key of s.keys) assert(claims.has(key), 'Unknown synthesis member ' + key);
const unavailable = [], mapped = new Map(), packets = [], received = [];
function project(packet) {
  const first = received.length + 1;
  received.push(...packet.evidence);
  const last = received.length;
  assert.deepEqual(recordPositions(received), rows.slice(0, last));
  assert(packet.evidence.length <= 32 && inputBytes(packet) <= 18000);
  const local = n => n >= first && n <= last;
  const unit = n => packet.evidence[n - first];
  function span(n, value) {
    const { e, text } = unit(n);
    const offset = text.indexOf(value);
    assert(offset >= 0, 'Unknown literal at ' + n);
    return { e, start: text.indexOf(value, offset + 1) < 0 ? null : offset };
  }
  function cite(key, quote, refs) {
    const n = numberOf(key);
    const extra = [...new Set(refs)].filter(r => r !== n && local(r));
    const citation = span(n, quote);
    if (citation.start !== null) citation.start = clauseOffset(key);
    return { ...citation, quote, support: extra.map(r => unit(r).e) };
  }
  const out = { claims: [], entities: [], relations: [], dependencies: [], syntheses: [] };
  const ids = new Map(), keys = [];
  for (const [key, { n, extra, quote, ...details }] of claims) {
    if (!local(n)) continue;
    const id = 'c' + (out.claims.length + 1);
    ids.set(key, id);
    keys.push(key);
    for (const ref of extra) if (!local(ref)) unavailable.push({ claim: key, support: ref });
    out.claims.push({ id, ...cite(key, quote, extra), ...details });
  }
  for (const [key, { n, name }] of mentions) {
    if (!local(n)) continue;
    const id = 'n' + (out.entities.length + 1);
    ids.set(key, id);
    out.entities.push({ id, name, ...span(n, name) });
  }
  for (const [key, id] of mapped) if (packet.known.some(e => e.id === id)) ids.set(key, id);
  for (const link of [...links, ...named]) {
    const { type, from, to } = link;
    const a = numberOf(from), b = numberOf(to);
    const key = link.cite ?? (a > b ? from : to);
    const n = numberOf(key);
    if (!local(Math.max(n, a, b))) continue;
    if (!ids.has(from) || !ids.has(to) || !local(n)) {
      unavailable.push(link);
      continue;
    }
    const edges = !link.cite && ['depends_on', 'blocks'].includes(type) ? out.dependencies : out.relations;
    edges.push({ from: ids.get(from), to: ids.get(to), type, ...cite(key, literal(key), [a, b]) });
  }
  for (const s of syntheses) {
    if (!local(Math.max(...s.keys.map(numberOf)))) continue;
    if (s.keys.every(k => ids.has(k)))
      out.syntheses.push({ conclusion: s.conclusion, members: s.keys.map(k => ids.get(k)) });
    else unavailable.push(s);
  }
  const raw = JSON.stringify(out);
  const checked = validate(raw, packet);
  assert.deepEqual(checked.gaps, []);
  checked.claims.forEach((claim, i) => mapped.set(keys[i], claim.id));
  packets.push({ first, last, known: packet.known.length, bytes: inputBytes(packet),
    input: hash(JSON.stringify(packet)), output: hash(raw), claims: keys.length });
  return { raw, model, usage: { external_api_calls: 0, first, last }, finish: 'stop' };
}
await graphMain('update', [...args, '--max-calls', String(rows.length)], { recipe, run: async p => project(p) });
assert.deepEqual(recordPositions(received), rows);
save('run.json', JSON.stringify({ model, recipe, annotations_sha256: hash(read(annotations)),
  reference_sha256: hash(read(reference)), packets, unavailable }, null, 2) + '\n');
await graphMain('freeze', [...args, '--out', dest, '--phase', phase]);
const pair = frozenPair(dest);
// SQLite backup writes its own change counter, version-valid-for and SQLite
// library version. Keep both files intact and check every other byte.
const source = readFileSync(h);
const frozen = readFileSync(join(dest, 'history.sqlite'));
const changed = [];
assert.equal(source.length, frozen.length);
for (let i = 0; i < source.length; i++) {
  if (source[i] === frozen[i]) continue;
  assert((24 <= i && i < 28) || (92 <= i && i < 100), 'History mismatch at byte ' + i);
  changed.push(i);
}
save('freeze-check.json', JSON.stringify({
  history_sha256: hash(source), frozen_history_sha256: pair.history_sha256,
  graph_sha256: hash(readFileSync(g)), frozen_graph_sha256: pair.graph_sha256,
  changed_header_offsets: changed,
}, null, 2) + '\n');
