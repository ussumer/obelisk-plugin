import { hash, type Endpoint, type Packet, type Unit } from './extractor.js';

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
  mentions?: Endpoint[];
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
  rejected: { message: string; unit: Unit }[];
  syntheses: { conclusion: string; members: string[] }[];
}
function string(row: Draft, key: string) {
  const v = row[key];
  if (typeof v !== 'string' || !v.trim()) throw new Error('Expected nonempty ' + key);
  return v;
}
function literalOffset(text: string, literal: string, start: unknown) {
  if (
    typeof start === 'number' &&
    Number.isSafeInteger(start) &&
    start >= 0 &&
    text.startsWith(literal, start)
  )
    return start;
  const first = text.indexOf(literal);
  return first >= 0 && text.indexOf(literal, first + 1) < 0 ? first : -1;
}
function quoted(u: Unit, row: Draft) {
  const quote = string(row, 'quote');
  const offset = literalOffset(u.text, quote, row.start);
  if (offset < 0) throw Error('Ambiguous or invalid evidence span');
  return { ...u, start: u.start + offset, text: quote };
}
const evolution = new Set(['replaces', 'enriches', 'confirms', 'challenges']);
const dependencies = new Set(['depends_on', 'blocks']);
const links = new Set(['supports', 'contradicts', 'example_of', 'same_topic']);
const location = (u: Unit) => hash(JSON.stringify([u.ref, u.path, u.start]));

function compatible(speaker: string, authority: string, stance: string) {
  return (
    (authority === 'attributed_report' && stance === 'reported') ||
    (speaker === 'user' &&
      authority === 'user_decision' &&
      ['adopted', 'opposed', 'withdrawn'].includes(stance)) ||
    (speaker === 'assistant' && authority === 'assistant_suggestion' && stance === 'proposed') ||
    (['user', 'assistant'].includes(speaker) && authority === 'firsthand_account' && stance === 'observed') ||
    (speaker === 'tool' && authority === 'tool_fact' && stance === 'observed')
  );
}

export function validate(raw: string, p: Packet): Projection {
  const draft = JSON.parse(raw);
  const groups = ['claims', 'entities', 'relations', 'dependencies'];
  if (
    !draft ||
    typeof draft !== 'object' ||
    Array.isArray(draft) ||
    Object.keys(draft).some((k) => !groups.includes(k) && k !== 'syntheses') ||
    (draft.syntheses !== undefined && (!Array.isArray(draft.syntheses) || draft.syntheses.length > 100)) ||
    groups.some((k) => !Array.isArray(draft[k]) || draft[k].length > 100)
  )
    throw Error('Invalid extraction object');
  const out: Projection = { claims: [], mentions: [], edges: [], gaps: [], rejected: [], syntheses: [] };
  const known = new Map(p.known.map((c) => [c.id, c]));
  const local = new Set<string>();
  const units = new Map(p.evidence.map((u) => [u.e, u]));
  const stable = (...parts: unknown[]) => hash(JSON.stringify([p.workspace, p.build, ...parts]));
  function unit(id: unknown) {
    const u = typeof id === 'string' && units.get(id);
    if (!u) throw Error('Unknown evidence in packet');
    return u;
  }
  function supports(row: Draft): Unit[] {
    if (row.support === undefined) return [];
    if (!Array.isArray(row.support)) throw Error('Expected evidence id array');
    return [...new Set(row.support.map(unit))];
  }
  function alias(row: Draft, prefix: string) {
    const id = string(row, 'id');
    if (!id.startsWith(prefix) || !/^\d+$/.test(id.slice(1)) || (prefix !== 'n' && local.has(id)))
      throw Error('Invalid or duplicate local id');
    return id;
  }
  function accept(group: string, cb: (row: Draft) => void) {
    draft[group].forEach((row: Draft, i: number) => {
      try {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('Expected proposal object');
        cb(row);
      } catch (error) {
        // Only an id supplied in this packet can be used to attribute a rejection.
        const u = typeof row?.e === 'string' ? units.get(row.e) : undefined;
        const message = group + '[' + i + ']: ' + String(error) + (u ? ' at ' + u.e : '');
        out.gaps.push(message);
        if (u) out.rejected.push({ message, unit: u });
      }
    });
  }
  accept('claims', (row) => {
    const id = alias(row, 'c'),
      u = quoted(unit(row.e), row);
    const anchor = string(row, 'anchor'),
      topic = typeof row.topic === 'string' ? row.topic.trim() : '';
    const authority = string(row, 'authority'),
      stance = string(row, 'stance');
    const additionalSupport = supports(row);
    const condition = row.condition == null ? null : string(row, 'condition');
    if (!compatible(u.speaker, authority, stance)) throw Error('Unsupported authority/stance');
    const claim: Claim = {
      id: 'C' + stable('claim', u.ref, u.path, u.start, u.text, anchor, topic, condition, authority, stance),
      kind: 'claim',
      ref: u.ref,
      locator: location(u),
      time: u.time,
      statement: u.text,
      anchor,
      topic,
      condition,
      authority,
      stance,
      unit: u,
      additionalSupport,
    };
    local.add(id);
    known.set(id, claim);
    out.claims.push(claim);
  });
  accept('entities', (row) => {
    const id = alias(row, 'n'),
      u = unit(row.e),
      name = string(row, 'name');
    const start = literalOffset(u.text, name, row.start);
    if (start < 0) throw Error('Entity name outside mention');
    const normalized = name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
    const mention = { ...u, start: u.start + start, text: name };
    const entity: Endpoint = {
      id: 'N' + hash(JSON.stringify([p.workspace, normalized])),
      kind: 'entity',
      ref: u.ref,
      locator: location(mention),
      time: u.time,
      anchor: name,
      topic: '',
    };
    if (local.has(id) && known.get(id)?.id !== entity.id) throw Error('Invalid or duplicate local id');
    local.add(id);
    known.set(id, entity);
    out.mentions.push({ entity, unit: mention });
  });
  const positions = new Map(p.evidence.map((u, i) => [u.e, i]));
  const current = new Map<Endpoint, Unit>(out.claims.map((c) => [c, c.unit]));
  function precedes(a: Endpoint, b: Endpoint) {
    const left = current.get(a),
      right = current.get(b);
    if (!right) return false;
    if (!left) return true;
    if (left.ref === right.ref && JSON.stringify(left.path) === JSON.stringify(right.path))
      return left.start < right.start;
    return positions.get(left.e)! < positions.get(right.e)!;
  }
  for (const group of ['relations', 'dependencies'])
    accept(group, (row) => {
      const a = known.get(string(row, 'from')),
        b = known.get(string(row, 'to'));
      let type = string(row, 'type');
      const u = quoted(unit(row.e), row);
      const additionalSupport = supports(row);
      if (!a || !b || a.id === b.id || a.kind !== b.kind) throw Error('Invalid edge endpoints');
      const valid =
        group === 'dependencies'
          ? a.kind === 'claim' && dependencies.has(type)
          : a.kind === 'entity'
            ? dependencies.has(type) || type === 'supports'
            : links.has(type) || evolution.has(type);
      if (!valid) throw Error('Invalid edge type or group');
      if (
        evolution.has(type) &&
        (!a.time || !b.time || a.time > b.time || (a.time === b.time && !precedes(a, b)))
      )
        throw Error('Invalid evolution chronology');
      // Observing a failure is evidence against a decision, not authority to undo
      // it. A narrower exception also leaves the general rule in force.
      if (
        type === 'replaces' &&
        ((a.authority === 'user_decision' &&
          (u.speaker !== 'user' ||
            b.authority !== 'user_decision' ||
            !['adopted', 'withdrawn'].includes(b.stance ?? ''))) ||
          (b.condition && b.condition !== a.condition))
      )
        type = 'challenges';
      const family = a.kind === 'entity' ? 'RELATES_TO' : evolution.has(type) ? 'EVOLVES' : 'memory_link';
      out.edges.push({
        id: stable(family, type, a.id, b.id, u.ref, u.path, u.start),
        family,
        type,
        from: a.id,
        to: b.id,
        unit: u,
        additionalSupport,
        mentions: a.kind === 'entity' ? [a, b] : undefined,
      });
    });
  if (draft.syntheses)
    accept('syntheses', (row) => {
      const conclusion = string(row, 'conclusion');
      if (!Array.isArray(row.members)) throw Error('Expected synthesis claim ids');
      const members = [
        ...new Set(
          row.members.map((id) => {
            const c = known.get(id);
            if (c?.kind !== 'claim') throw Error('Unknown synthesis claim');
            return c.id;
          }),
        ),
      ].sort();
      if (members.length < 3) throw Error('Expected at least three synthesis members');
      out.syntheses.push({ conclusion, members });
    });
  if (
    out.gaps.length &&
    !out.claims.length &&
    !out.mentions.length &&
    !out.edges.length &&
    !out.syntheses.length
  )
    throw Error('No valid proposals: ' + out.gaps.join('; '));
  return out;
}
