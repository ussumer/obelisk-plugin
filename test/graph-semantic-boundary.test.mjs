import test from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../skills/history-research/scripts/graph/validate.js';

const units = ['上次说的是 A，今晚从西门发车。', '刚问过了，今晚从北门走。', '调度台要等检票口。'];
const evidence = units.map((text, i) => ({
  text,
  e: 'e' + i,
  ref: 'ref' + i,
  path: ['text'],
  start: 2,
  session: 's' + i,
  speaker: i === 2 ? 'assistant' : 'user',
  time: '2026-12-0' + (i + 1),
  source: 'claude',
}));
const claim = (i, quote) => ({
  id: 'c' + i,
  e: 'e' + i,
  quote,
  anchor: '巴士',
  topic: '出发站台',
  authority: 'user_decision',
  stance: 'adopted',
});
const packet = { build: 'r1', workspace: 'a', evidence, known: [] };
const draft = {
  claims: [claim(0, '今晚从西门发车'), claim(1, '今晚从北门走'), claim(2, units[2])],
  entities: [],
  relations: [{ from: 'c0', to: 'c1', e: 'e1', quote: units[1], support: ['e0'], type: 'replaces' }],
  dependencies: [],
};
test('model-owned labels, source slices, role checks and partial acceptance', () => {
  const v = validate(JSON.stringify(draft), packet);
  assert.equal(v.claims.length, 2);
  assert.equal(v.gaps.length, 1);
  assert.match(v.gaps[0], /authority/);
  assert.match(v.gaps[0], /\be2$/);
  assert.equal(v.claims[0].unit.start - 2, units[0].indexOf('今晚'));
  assert.equal(v.edges.length, 1);
  assert.equal(v.edges[0].additionalSupport[0].ref, 'ref0');
  const reverse = { ...draft.relations[0], from: 'c1', to: 'c0' };
  assert.equal(validate(JSON.stringify({ ...draft, relations: [reverse] }), packet).edges.length, 0);
  assert.throws(
    () => validate(JSON.stringify({ ...draft, claims: [draft.claims[2]], relations: [] }), packet),
    /No valid proposals/,
  );
});
test('a conflicting observation cannot silently retire a user decision or expand its scope', () => {
  const relation = (speaker, authority, stance, condition = null) => {
    const p = { ...packet, evidence: [evidence[0], { ...evidence[1], speaker }] };
    const claims = [draft.claims[0], { ...draft.claims[1], authority, stance, condition }];
    const v = validate(JSON.stringify({ ...draft, claims }), p);
    assert.equal(v.edges.length, 1);
    assert.equal(v.edges[0].unit.text, units[1]);
    assert.equal(v.edges[0].family, 'EVOLVES');
    return v.edges[0].type;
  };
  for (const [speaker, authority, stance] of [
    ['tool', 'tool_fact', 'observed'],
    ['assistant', 'assistant_suggestion', 'proposed'],
    ['user', 'firsthand_account', 'observed'],
    ['user', 'attributed_report', 'reported'],
    ['user', 'user_decision', 'opposed'],
  ])
    assert.equal(relation(speaker, authority, stance), 'challenges');
  assert.equal(relation('user', 'user_decision', 'adopted', 'only on weekdays'), 'challenges');
  assert.equal(relation('user', 'user_decision', 'adopted'), 'replaces');
  assert.equal(relation('user', 'user_decision', 'withdrawn'), 'replaces');
  const third = { ...draft, relations: [{ ...draft.relations[0], e: 'e2', quote: units[2] }] };
  assert.equal(validate(JSON.stringify(third), packet).edges[0].type, 'challenges');
});
test('entity identity crosses recipes and sessions, while mentions keep the original positions', () => {
  const run = (workspace, build, i, label) => {
    const p = { ...packet, workspace, build, evidence: [{ ...evidence[i], text: label + ' / ' + label }] };
    return validate(
      JSON.stringify({
        claims: [],
        relations: [],
        dependencies: [],
        entities: [{ id: 'n1', e: 'e' + i, name: label, start: label.length + 3 }],
      }),
      p,
    ).mentions[0];
  };
  const a = run('a', 'r1', 0, 'NORTH GATE'),
    b = run('a', 'r2', 1, 'North Gate');
  assert.equal(a.entity.id, b.entity.id);
  assert.notEqual(a.entity.id, run('b', 'r1', 0, 'North Gate').entity.id);
  assert.notEqual(a.unit.ref, b.unit.ref);
  assert.equal(a.unit.start, 15);
});

test('equal timestamps use primary evidence order', () => {
  const same = { ...packet, evidence: evidence.map((u) => ({ ...u, time: evidence[0].time })) };
  assert.equal(validate(JSON.stringify(draft), same).edges.length, 1);
  assert.equal(
    validate(JSON.stringify({ ...draft, claims: [...draft.claims].reverse() }), same).edges.length,
    1,
  );
  const reversed = [{ ...draft.relations[0], from: 'c1', to: 'c0' }];
  assert.equal(validate(JSON.stringify({ ...draft, relations: reversed }), same).edges.length, 0);
  const text = 'first then second';
  const field = { ...same, evidence: [{ ...evidence[0], text }] };
  const local = {
    ...draft,
    claims: [
      { ...draft.claims[0], quote: 'second' },
      { ...draft.claims[1], e: 'e0', quote: 'first' },
    ],
    relations: [{ from: 'c1', to: 'c0', type: 'replaces', e: 'e0', quote: text }],
  };
  assert.equal(validate(JSON.stringify(local), field).edges.length, 1);
  local.relations[0].from = 'c0';
  local.relations[0].to = 'c1';
  assert.equal(validate(JSON.stringify(local), field).edges.length, 0);
  const prior = validate(JSON.stringify({ ...draft, claims: [draft.claims[0]], relations: [] }), same);
  const next = {
    ...draft,
    claims: [draft.claims[1]],
    relations: [{ ...draft.relations[0], from: prior.claims[0].id }],
  };
  assert.equal(validate(JSON.stringify(next), { ...same, known: prior.claims }).edges.length, 1);
  const mixed = { ...same, known: prior.claims };
  const backwards = { ...next, relations: [{ ...next.relations[0], from: 'c1', to: prior.claims[0].id }] };
  assert.equal(validate(JSON.stringify(backwards), mixed).edges.length, 0);
  const both = validate(JSON.stringify(draft), same).claims;
  const knownOnly = { ...next, relations: [{ ...draft.relations[0], from: both[0].id, to: both[1].id }] };
  for (const known of [both, [...both].reverse()])
    assert.equal(validate(JSON.stringify(knownOnly), { ...same, known }).edges.length, 0);
});

test('only unique literals recover a mistaken UTF-16 offset', () => {
  const text = '😀 Paris Rome Rome';
  const p = { ...packet, evidence: [{ ...evidence[0], text }] };
  const values = [
    ['Paris', 2],
    ['Rome', 0],
    ['Rome', text.lastIndexOf('Rome')],
  ];
  const result = validate(
    JSON.stringify({
      ...draft,
      relations: [],
      claims: values.map(([quote, start], i) => ({ ...claim(0, quote), id: 'c' + i, start })),
      entities: [
        ...values.map(([name, start], i) => ({ e: 'e0', id: 'n' + i, name, start })),
        { e: 'e0', id: 'n3', name: 'Rome' },
      ],
    }),
    p,
  );
  const expected = [text.indexOf('Paris'), text.lastIndexOf('Rome')].map((i) => i + evidence[0].start);
  assert.deepEqual(
    result.claims.map((c) => c.unit.start),
    expected,
  );
  assert.deepEqual(
    result.mentions.map((m) => m.unit.start),
    expected,
  );
  assert.equal(result.gaps.length, 3);
  assert.match(result.gaps[0], /Ambiguous or invalid evidence span/);
  assert.match(result.gaps[1], /Entity name outside mention/);
  assert.match(result.gaps[2], /entities\[3\].*Entity name outside mention/);
});
