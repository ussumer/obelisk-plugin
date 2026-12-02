import { operationalDependencies } from './prerequisites.js';
import { hash, recipe, type Endpoint, type Packet, type Unit } from './extractor.js';

type Draft = Record<string, unknown>;
export interface Claim extends Endpoint {
  authority: string;
  additionalSupport?: Unit[];
  stance: string;
  unit: Unit;
}
export interface Mention {
  entity: Endpoint;
  unit: Unit;
}
export interface Edge {
  additionalSupport?: Unit[];
  id: string;
  family: string;
  type: string;
  from: string;
  to: string;
  unit: Unit;
}
export interface Projection {
  claims: Claim[];
  mentions: Mention[];
  edges: Edge[];
  gaps: string[];
}
function string(row: Draft, key: string) {
  const v = row[key];
  if (typeof v !== 'string' || !v.trim()) throw new Error('Expected nonempty ' + key);
  return v;
}
function quoted(u: Unit, row: Draft) {
  if (row.quote !== u.text) throw new Error('Support quote differs from evidence ' + u.e);
}
function authority(u: Unit, a: string, s: string) {
  if (a === 'attributed_report' && s === 'reported') return true;
  if (u.reported) return false; // A line in a pasted block is not an isolated direct utterance.
  if (a === 'tool_fact') return u.speaker === 'tool' && s === 'observed';
  if (/[?？]|^(?:if\b|如果|假如)|\b(?:would|might|perhaps)\b/i.test(u.text)) return false;
  if (a === 'assistant_suggestion')
    return (
      u.speaker === 'assistant' &&
      s === 'proposed' &&
      /^(?:I (?:suggest|propose|recommend)|We could|我(?:建议|提议))/i.test(u.text)
    );
  if (a === 'user_decision' && u.speaker === 'user' && s === 'opposed')
    return /^(?:I reject |我反对|我不同意)/i.test(u.text);
  if (a === 'user_decision' && u.speaker === 'user' && s === 'withdrawn')
    return /^(?:I withdraw |I retract |我撤回)/i.test(u.text);
  return (
    a === 'user_decision' &&
    u.speaker === 'user' &&
    s === 'adopted' &&
    /^(?:(?:Keep|Replace|Adopt|Use|I (?:choose|decide|approve))\b|(?:保留|改用|我决定|采用))/.test(u.text)
  );
}
const escape = (s: string) => s.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&');
const predicates: Record<string, string> = {
  depends_on: 'depends on|requires|依赖于|依赖|需要',
  blocks: 'blocks|阻止|阻碍',
  supports: 'supports|支持',
  contradicts: 'contradicts|反驳',
  example_of: 'is an example of|是以下示例',
  same_topic: 'covers the same topic as|与之同题',
  confirms: 'confirms|证实',
  enriches: 'extends|补充',
  challenges: 'challenges|质疑',
};
const location = (u: Unit) => hash(JSON.stringify([u.ref, u.path, u.start]));
function relation(type: string, a: Endpoint, b: Endpoint, u: Unit, endpoints: Iterable<Endpoint>) {
  if (u.reported) return false;
  if ([a, b].some((x) => x.stance === 'prerequisite_state')) return false;
  const spot = location(u);
  const evo = ['replaces', 'confirms', 'enriches', 'challenges'].includes(type);
  if (a.id === b.id || a.anchor.toLowerCase() === b.anchor.toLowerCase()) return false;
  if (evo && a.condition && b.condition && a.condition !== b.condition) return false;
  if (
    evo &&
    (a.kind !== 'claim' ||
      !a.topic ||
      a.topic !== b.topic ||
      !a.time ||
      !b.time ||
      a.time >= b.time ||
      b.locator !== spot)
  )
    return false;
  for (const endpoint of [a, b]) {
    if (endpoint.kind === 'entity' && endpoint.locator !== spot) return false;
    if (endpoint.time && u.time && endpoint.time > u.time) return false;
    if (
      endpoint.kind === 'claim' &&
      endpoint.locator !== spot &&
      (!endpoint.topic || !u.text.includes(endpoint.topic))
    )
      return false;
  }
  if (
    type === 'replaces' &&
    (a.authority === 'assistant_suggestion' || b.authority === 'assistant_suggestion')
  )
    return false;
  const old = escape(a.anchor),
    next = escape(b.anchor);
  const text = u.text;
  if (
    /[?？]|\b(?:not|never|if|possibly|might|could|suggest|allegedly|unless|except|maybe|may|would|whether|false|untrue|incorrect|hypothetical|rumor)\b|(?:不依赖|未证实|据称|可能|假如|如果|除非|不再|假设)/i.test(
      text,
    )
  )
    return false;
  // Consume the whole evidence sentence. A boundary after an object is not
  // sufficient: what follows a comma may qualify or retract the assertion.
  const label = /^[\p{L}\p{N}_-]+(?:[ .\/:@#][\p{L}\p{N}_-]+)*$/u;
  if (!label.test(a.anchor) || !label.test(b.anchor)) return false;
  const match = (pattern: string) =>
    new RegExp('^(?:the |a |an )?' + pattern + '[.!。！]?$', 'iu').test(text);
  if (type === 'replaces') {
    const scope = label.test(a.topic) ? '(?:\\s+as\\s+(?:the\\s+)?' + escape(a.topic) + ')?' : '';
    return (
      match('replace\\s+' + old + '\\s+with\\s+(?:an? |the )?' + next + scope) ||
      match('用' + next + '(?:替代|取代)' + old)
    );
  }
  if (
    type === 'depends_on' &&
    match(
      old +
        '只有在' +
        next +
        '(?:、(?:验证|核对|检查|读取)[\\p{L}\\p{N}_]+)*后才(?:能|可)(?:被)?(?:运行|启动|执行|发布|认领|打开|完成|使用|生效|继续|访问|恢复)',
    )
  )
    return true;
  const pred = predicates[type];
  if (!pred) return false;
  const subject = evo ? next : old,
    object = evo ? a : b;
  const assertion = subject + '\\s*(?:' + pred + ')\\s*(?:the |an? )?' + escape(object.anchor);
  if (match(assertion)) return true;
  // A separately attested object scope can complete a noun phrase, for example
  // "SQLite archive format". Never consume an arbitrary trailing clause.
  for (const endpoint of endpoints) {
    if (
      endpoint.kind === 'claim' &&
      endpoint.anchor === object.anchor &&
      endpoint.locator !== spot &&
      label.test(endpoint.topic) &&
      match(assertion + '\\s+' + escape(endpoint.topic))
    )
      return true;
  }
  return false;
}

export function validate(raw: string, p: Packet): Projection {
  const draft = JSON.parse(raw);
  if (
    !draft ||
    typeof draft !== 'object' ||
    Array.isArray(draft) ||
    Object.keys(draft).some((k) => !['claims', 'entities', 'relations', 'dependencies'].includes(k))
  )
    throw new Error('Invalid extraction object');
  const out: Projection = { claims: [], mentions: [], edges: [], gaps: [] };
  const known = new Map(p.known.map((c) => [c.id, c]));
  const local = new Set<string>();
  const stable = (...parts: unknown[]) => hash(JSON.stringify([p.workspace, p.build, ...parts]));
  function entries(key: string): Draft[] {
    const rows = draft[key];
    if (
      !Array.isArray(rows) ||
      rows.length > 100 ||
      rows.some((x) => !x || typeof x !== 'object' || Array.isArray(x))
    )
      throw new Error('Invalid ' + key);
    return rows;
  }
  function unit(row: Draft) {
    const u = p.evidence.find((u) => u.e === row.e);
    if (!u) throw new Error('Unknown evidence in packet: ' + String(row.e));
    return u;
  }
  function alias(row: Draft, kind: 'c' | 'n') {
    const id = string(row, 'id');
    if (!new RegExp('^' + kind + '[0-9]+$').test(id) || local.has(id))
      throw new Error('Invalid or duplicate local id');
    local.add(id);
    return id;
  }
  for (const row of entries('claims')) {
    const id = alias(row, 'c'),
      u = unit(row);
    quoted(u, row);
    const anchor = string(row, 'anchor'),
      candidateTopic = string(row, 'topic'),
      a = string(row, 'authority'),
      s = string(row, 'stance');
    if (!u.text.includes(anchor)) throw new Error('Claim anchor outside support');
    const topic = u.text.includes(candidateTopic) ? candidateTopic : '';
    if (!topic) out.gaps.push(id + ': topic label ungrounded; scope unknown');
    if (!authority(u, a, s)) {
      out.gaps.push(id + ': unsupported authority/stance');
      continue;
    }
    const condition =
      row.condition === undefined
        ? (u.text.match(/\b(?:only if |only when |for this release\b|provided that )[^.!?]*/i)?.[0] ?? null)
        : string(row, 'condition');
    if (condition && !u.text.includes(condition)) throw new Error('Condition outside support');
    const claim: Claim = {
      id: 'C' + stable('claim', u.ref, u.path, u.start, u.text, anchor, topic, condition, a, s),
      kind: 'claim',
      anchor,
      topic,
      ref: u.ref,
      locator: location(u),
      time: u.time,
      statement: u.text,
      condition,
      authority: a,
      stance: s,
      unit: u,
    };
    known.set(id, claim);
    out.claims.push(claim);
  }
  for (const row of entries('entities')) {
    const id = alias(row, 'n'),
      name = string(row, 'name'),
      u = unit(row);
    if (!u.text.includes(name)) throw new Error('Entity name outside mention');
    const entity: Endpoint = {
      id: 'N' + stable('entity', name, location(u)),
      kind: 'entity',
      anchor: name,
      topic: '',
      ref: u.ref,
      locator: location(u),
      time: u.time,
    };
    known.set(id, entity);
    out.mentions.push({ entity, unit: u });
  }
  const operations = entries('dependencies').filter((r) => 'dependent' in r || 'prerequisite' in r);
  operationalDependencies(operations, p, out);
  for (const group of ['relations', 'dependencies'])
    for (const row of entries(group)) {
      if (group === 'dependencies' && operations.includes(row)) continue;
      const f = string(row, 'from'),
        t = string(row, 'to'),
        type = string(row, 'type'),
        u = unit(row);
      quoted(u, row);
      const a = known.get(f),
        b = known.get(t);
      if ((!a && !local.has(f)) || (!b && !local.has(t))) throw new Error('Unknown relationship endpoint');
      if (!a || !b) {
        out.gaps.push(type + ': rejected endpoint');
        continue;
      }
      const dependency = ['depends_on', 'blocks'].includes(type);
      if (
        a.kind !== b.kind ||
        (group === 'dependencies' && (!dependency || a.kind !== 'claim')) ||
        (group === 'relations' && dependency && a.kind === 'claim')
      )
        throw new Error('Invalid edge endpoint types or group');
      // An ordinary sentence about a target cannot serve as its readiness state.
      // Historic adapter contracts remain replayable under their own recipe.
      if (p.build === recipe && group === 'dependencies' && type === 'depends_on') {
        out.gaps.push(type + ': operational state endpoints required by ' + u.e);
        continue;
      }
      if (!relation(type, a, b, u, known.values())) {
        out.gaps.push(type + ': relationship or direction unsupported by ' + u.e);
        continue;
      }
      const family =
        a.kind === 'entity'
          ? 'RELATES_TO'
          : ['replaces', 'enriches', 'confirms', 'challenges'].includes(type)
            ? 'EVOLVES'
            : 'memory_link';
      out.edges.push({
        id: stable(family, type, a.id, b.id, u.ref, u.path, u.start, u.text),
        family,
        type,
        from: a.id,
        to: b.id,
        unit: u,
      });
    }
  return out;
}
