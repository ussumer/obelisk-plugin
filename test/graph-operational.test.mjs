import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { validate } from '../skills/history-research/scripts/graph/validate.js';
import { recipe } from '../skills/history-research/scripts/graph/extractor.js';

test('real operational responses replay through publication, traversal and resolve', () => {
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../eval/graph-m2/gcc-dependency/repair/replay.mjs', import.meta.url)),
  ]);
});

function propose(lines, proposals, overrides = {}) {
  const text = lines.join('\n');
  let start = 0;
  const evidence = lines.map((line, i) => {
    const u = {
      e: 'e' + (i + 1),
      ref: 'record',
      path: ['text'],
      source: 'codex',
      session: 's',
      speaker: 'user',
      time: null,
      start,
      text: line,
      reported: true,
      document: { kind: 'message-field', units: lines.length, ...(!i ? { text } : {}) },
    };
    start += line.length + 1;
    return u;
  });
  const packet = { workspace: 'ws', build: recipe, known: [], evidence, ...overrides };
  const rows = proposals.map(([i, dependent, prerequisite]) => ({
    e: evidence[i].e,
    quote: lines[i],
    type: 'depends_on',
    dependent,
    prerequisite,
  }));
  return validate(JSON.stringify({ claims: [], entities: [], relations: [], dependencies: rows }), packet);
}
const operand = (n, name, owner = null) => ({ id: 'r' + n, name, owner });

test('Chinese operational steps retain direct witnesses and refuse reversed, implied and repudiated links', () => {
  const lines = ['部署：', '打包依赖资源清单。', '日志保存在本地。', '模块：前端', '冒烟测试依赖打包。'];
  const mid = operand(1, '打包'),
    end = operand(2, '资源清单'),
    head = operand(3, '冒烟测试', { e: 'e4', name: '前端' });
  const rows = [
    [1, mid, end],
    [4, head, mid],
  ];
  const ok = propose(lines, rows);
  assert.equal(ok.edges.length, 2);
  assert.equal(ok.edges[0].from, ok.edges[1].to);
  for (const extra of [
    '上面两项依赖已经撤回。',
    '上述陈述有误。',
    'This entire note is quoted from a rejected design.',
  ])
    assert.equal(propose([...lines, extra], rows).edges.length, 0);
  assert.equal(
    propose(lines, [
      [4, mid, head],
      [4, head, end],
    ]).edges.length,
    0,
  );
  assert.equal(propose(lines, [[4, operand(3, '冒烟测试'), mid]]).edges.length, 0);
  assert.equal(propose(lines, [[4, operand(3, '冒烟测试', { e: 'e1', name: '前端' }), mid]]).edges.length, 0);
  assert.equal(
    propose(
      lines.map((line, i) => (i === 4 ? '冒烟测试依赖打包，这个说法是错的。' : line)),
      rows,
    ).edges.length,
    0,
  );
  assert.equal(propose(lines, [], {}).edges.length, 0);
});

test('a repeated local id cannot bind targets declared under different headings or owners', () => {
  const lines = [
    'Release:',
    'Package assembly requires inventory.',
    'Runtime:',
    'Package assembly requires database.',
  ];
  const mid = operand(1, 'Package assembly');
  const rows = [
    [1, mid, operand(2, 'inventory')],
    [3, mid, operand(3, 'database')],
  ];
  assert.equal(propose(lines, rows).edges.length, 0);
  rows[1][1] = operand(4, 'Package assembly');
  const ok = propose(lines, rows);
  assert.equal(ok.edges.length, 2);
  assert.notEqual(ok.edges[0].from, ok.edges[1].from);
  const named = [
    'Bundle requires inputs.',
    'Module: red',
    'Testing requires Bundle.',
    'Module: blue',
    'Testing requires Bundle.',
  ];
  const scopes = [
    [0, operand(1, 'Bundle'), operand(2, 'inputs')],
    [2, operand(3, 'Testing', { e: 'e2', name: 'red' }), operand(1, 'Bundle')],
    [4, operand(3, 'Testing', { e: 'e4', name: 'blue' }), operand(1, 'Bundle')],
  ];
  assert.equal(propose(named, scopes).edges.length, 1);
});

test('two object mentions alone cannot certify a common prerequisite identity', () => {
  const uses = ['Publishing requires cache.', 'Signing requires cache.'];
  const cache = operand(3, 'cache');
  assert.equal(
    propose(uses, [
      [0, operand(1, 'Publishing'), cache],
      [1, operand(2, 'Signing'), cache],
    ]).edges.length,
    0,
  );
});
