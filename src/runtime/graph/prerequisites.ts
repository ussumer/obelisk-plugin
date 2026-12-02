import { hash, type Packet, type Unit } from './extractor.js';
import type { Claim, Projection } from './validate.js';

type Draft = Record<string, unknown>;
type Owner = { unit: Unit; name: string };
type Witness = { header: Unit; topic: string; subject: string; object: string; owner?: Owner; unit: Unit };

// Parse source structure separately from operand proposals. Neither a heading
// nor a repeated word creates a node or a relationship on its own.
const operandName = /^[\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+){0,5}$/u;
export function operationalAssertion(text: string) {
  const clause = text.replace(/^\((?:dependencies|requirements|prerequisites)\):\s*/i, '');
  const match =
    /^(.+?) (?:depends on|requires) (.+?)[.!]?$/.exec(clause) ??
    /^(.+?)(?:依赖于|依赖|需要)(.+?)[。！]?$/.exec(clause);
  if (!match || !operandName.test(match[1]) || !operandName.test(match[2]) || match[1] === match[2]) return;
  return { subject: match[1], object: match[2], fileLevel: clause !== text };
}

function witnesses(field: Unit[]): Witness[] {
  if (!field.every((u) => u.document?.kind === 'message-field' && u.document.units === field.length))
    return [];
  const original = field[0].document?.text;
  if (original !== undefined) {
    let end = 0;
    for (const u of field) {
      if (u.start < end || original.slice(end, u.start).trim() || !original.startsWith(u.text, u.start))
        return [];
      end = u.start + u.text.length;
    }
    if (original.slice(end).trim()) return [];
  }
  const rows: Witness[] = [];
  let header = field[0],
    topic = '',
    owner: Owner | undefined;
  for (const unit of field) {
    const text = unit.text;
    // Reject framing which changes the force of otherwise affirmative lines.
    // Unknown prose below also fails closed, including an unfamiliar repudiation.
    if (
      /[?？“”「」"'<>\x60]|\b(?:not|never|if|would|could|may|might|example|quoted?|withdrawn|retracted|obsolete|draft|possibly|false|wrong|alleged|hypothetical|incorrect)\b|假设|如果|可能|并不|并非|不再|不依赖|无需|撤回|引用|示例|说法是错/.test(
        text.toLowerCase(),
      )
    )
      return [];
    const file = /^\* ([\w./-]+):(?: [\w ./-]+:)?$/.exec(text);
    const title = /^(?:Build|Release|Deployment|Pipeline|Runtime|构建|部署|发布)(?: [\w-]+){0,3}[:：]$/i.exec(
      text,
    );
    if (file || title) {
      header = unit;
      topic = file?.[1] ?? text.slice(0, -1);
      owner = undefined;
      continue;
    }
    const named =
      /^(?:Component|Module|Service|Package|组件|模块|服务)[:：]\s*([\p{L}\w.-]+)[.。]?$/iu.exec(text) ??
      /^\((?:[\w]+_)?(?:modules?|components?|packages?|services?)\): ([\w.-]+) is (?:no longer |now )?[\w-]+\.$/i.exec(
        text,
      );
    if (named) {
      owner = { unit, name: named[1] };
      continue;
    }
    const dep = operationalAssertion(text);
    if (dep) {
      if (dep.fileLevel) owner = undefined;
      rows.push({ header, topic, subject: dep.subject, object: dep.object, owner, unit });
      continue;
    }
    // Incidental observations do not declare identities or grant authority.
    // Accept independent metadata and short affirmative property statements;
    // commentary with unknown assertion scope is intentionally unsupported.
    if (
      /^(?:Version|Revision|Platform|版本|平台)[:：] [\w.-]+[.。]?$/i.test(text) ||
      /^(?:The )?[\w-]+(?: [\w-]+){0,2} (?:writes?|stores?|contains?|uses?|reads?|records?) (?:the )?[\w-]+(?: [\w-]+){0,3}\.$/i.test(
        text,
      ) ||
      /^(?:The )?[\w-]+(?: [\w-]+){0,2} (?:are|is) (?:stored|written|saved) (?:locally|on disk)\.$/i.test(
        text,
      ) ||
      /^[\p{L}]{1,8}(?:保存在本地|写入磁盘)。$/u.test(text) ||
      (owner && /^No longer [\w]+_[\w]+\.$/.test(text))
    )
      continue;
    return [];
  }
  return rows;
}

export function operationalDependencies(rows: Draft[], p: Packet, out: Projection) {
  if (!rows.length) return;
  const fields = Map.groupBy(p.evidence, (u) => JSON.stringify([u.ref, u.path]));
  const all = [...fields.values()].flatMap(witnesses);
  const aliases = new Map<string, Set<string>>(),
    ids = new Map<string, Set<string>>();
  function bind(map: Map<string, Set<string>>, key: string, value: string) {
    const set = map.get(key) ?? new Set<string>();
    set.add(value);
    map.set(key, set);
  }
  function operand(value: unknown, name: string, w: Witness, owner?: Owner) {
    if (!value || typeof value !== 'object') return;
    const d = value as Draft,
      o = d.owner as Draft | undefined;
    if (d.name !== name || typeof d.id !== 'string' || !/^r\d+$/.test(d.id)) return;
    if (owner) {
      if (o?.name !== owner.name || o?.e !== owner.unit.e) return;
    } else if (o != null && (!w.topic || o.name !== w.topic || o.e !== w.header.e)) return;
    const declared = all.filter(
      (d) => d.header === w.header && d.owner?.unit === owner?.unit && d.subject === name,
    );
    // Two uses alone do not establish a common referent, even with an identical model id.
    const anchor = declared.length === 1 ? declared[0].unit : w.unit;
    const id =
      'C' +
      hash(
        JSON.stringify([
          p.workspace,
          p.build,
          'prerequisite-state',
          w.header.ref,
          w.header.path,
          w.header.start,
          owner?.unit.start,
          anchor.start,
          name,
        ]),
      );
    const claim: Claim = {
      id,
      kind: 'claim',
      topic: w.topic,
      anchor: name,
      condition: owner?.name ?? null,
      statement: 'Readiness of ' + name + (owner ? ' for ' + owner.name : ''),
      authority: 'attributed_report',
      stance: 'prerequisite_state',
      ref: w.unit.ref,
      locator: hash(JSON.stringify([w.unit.ref, w.unit.path, w.unit.start])),
      time: w.unit.time,
      unit: w.unit,
      additionalSupport: [anchor, ...(w.topic ? [w.header] : []), ...(owner ? [owner.unit] : [])],
    };
    return { alias: d.id, claim };
  }
  const proposals = rows.flatMap((row) => {
    const w = all.find((w) => w.unit.e === row.e && w.unit.text === row.quote);
    if (w && row.type === 'depends_on') {
      // A relative operation may reference a file-level target only when the
      // same stanza declares it unambiguously as the subject of a prerequisite.
      const declarations = all.filter((d) => d.header === w.header && !d.owner && d.subject === w.object);
      if (!w.owner || declarations.length === 1) {
        const from = operand(row.dependent, w.subject, w, w.owner),
          to = operand(row.prerequisite, w.object, w);
        if (from && to) {
          for (const endpoint of [from, to]) {
            bind(aliases, endpoint.alias, endpoint.claim.id);
            bind(ids, endpoint.claim.id, endpoint.alias);
          }
          return [{ w, from, to, declarations }];
        }
      }
    }
    out.gaps.push('depends_on: operational operands or scope unsupported by ' + String(row.e));
    return [];
  });
  for (const { w, from, to, declarations } of proposals) {
    if ([from, to].some((x) => aliases.get(x.alias)!.size !== 1 || ids.get(x.claim.id)!.size !== 1)) {
      out.gaps.push('depends_on: inconsistent operational identity at ' + w.unit.e);
      continue;
    }
    out.claims.push(from.claim, to.claim);
    out.edges.push({
      id: hash(JSON.stringify(['operational-dependency', from.claim.id, to.claim.id, w.unit.start])),
      family: 'memory_link',
      type: 'depends_on',
      from: from.claim.id,
      to: to.claim.id,
      unit: w.unit,
      additionalSupport: [
        ...(w.topic ? [w.header] : []),
        ...(w.owner ? [w.owner.unit, ...declarations.map((d) => d.unit)] : []),
      ],
    });
  }
}
