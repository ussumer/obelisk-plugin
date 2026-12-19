import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDsh } from '../skills/history-research/scripts/adapters/parse-dsh.js';
import { parsePenguin } from '../skills/history-research/scripts/adapters/parse-penguin.js';
import { workspaceHint } from '../skills/history-research/scripts/adapters/transcript.js';

test('Penguin command cwd cannot claim ownership of a workspace', () => {
  const parse = (workspace) => parsePenguin({ type: 'session_meta', payload: { cwd: '/tmp', workspace } });
  assert.equal(workspaceHint(parse('/repo')), '/repo');
  assert.equal(parse('/repo').cwd, '/tmp');
  assert.equal(workspaceHint(parse(undefined)), null);
  assert.equal(workspaceHint(parseDsh({ type: 'session', cwd: '/repo' })), '/repo');
});

test('Penguin keeps search strings separate from prose, tool inputs and decisions', () => {
  const parse = (payload) => parsePenguin({ type: 'model_msg', payload });
  const args = '{ "file_path": "a" }';
  const call = parse({ type: 'tool_call', name: 'read', arguments: args });
  assert.equal(call.searchText, 'read\n' + args);
  assert.equal(call.speaker, 'assistant');
  assert.deepEqual(call.records.map((r) => r.kind), ['tool_call']);
  assert.deepEqual(call.records[0].input, { file_path: 'a' });
  const output = parse({ type: 'tool_call_output', role: 'user', output: 'oops', status: 'failed' });
  assert.equal(output.nativeRole, 'user');
  assert.equal(output.speaker, 'tool');
  assert.deepEqual(output.records.map((r) => r.kind), ['tool_result']);
  assert.equal(output.records[0].failed, true);
  const note = parse({ type: 'text', sender: 'harness', role: 'user', text: 'note' });
  assert.equal(note.speaker, 'system');
  assert.deepEqual(note.records, [{ kind: 'message', text: 'note' }]);
  const approval = parsePenguin({
    type: 'event_msg',
    payload: { type: 'approval_decision', tool_call_id: 'a', decision: 'allow' },
  });
  assert.deepEqual(approval.records, [
    { kind: 'tool_approval', id: 'a', decision: 'allow', path: ['payload'] },
  ]);
});

test('Penguin and DSH observe opposite ends of a subagent edge', () => {
  const payload = { type: 'subagent', session_id: 'child' };
  assert.deepEqual(parsePenguin({ type: 'event_msg', payload }).records, [
    { kind: 'subagent', parentId: null, agentId: 'child' },
  ]);
  assert.deepEqual(parsePenguin({ type: 'model_msg', payload }).records, []);
  const header = { type: 'session', id: 'child', parentSession: 'parent', createdAt: 0 };
  const parsed = parseDsh(header);
  assert.equal(parsed.timestamp, '1970-01-01T00:00:00.000Z');
  assert.deepEqual(parsed.records, [
    { kind: 'session', id: 'child' },
    { kind: 'subagent', parentId: 'parent', agentId: null },
  ]);
});

test('DSH dispatches yield a call and its result without a synthetic message', () => {
  const data = { subCallId: 'a', name: 'run', arguments: { n: 1 }, content: [{ text: 'ok' }] };
  for (const type of ['tool/ptc-dispatch', 'tool/code-dispatch']) {
    const parsed = parseDsh({ type, data });
    assert.equal(parsed.searchText, 'run\n{"n":1}\nok');
    assert.equal(parsed.speaker, 'tool');
    assert.deepEqual(parsed.records.map((r) => [r.kind, r.id]), [
      ['tool_call', 'a'],
      ['tool_result', 'a'],
    ]);
  }
});

test('DSH preserves repeated results, sparse block paths, mixed prose and distinct envelope links', () => {
  const content = [
    null,
    { type: 'tool-result', toolCallId: 'a', content: 'first' },
    { type: 'text', text: 'note' },
    { type: 'tool-result', content: [{ text: 'second' }], isError: true },
    { type: 'text', text: 'end' },
  ];
  const message = { toolCallId: 'outer', source: { callId: 'a' }, content };
  const parsed = parseDsh({ type: 'tool/result', data: { message } });
  assert.equal(parsed.searchText, 'first\nnote\nsecond\nend');
  assert.deepEqual(parsed.records.map((r) => r.kind), ['tool_result', 'message', 'tool_result', 'tool_link']);
  const [first, note, second, link] = parsed.records;
  assert.deepEqual(first.path, ['data', 'message', 'content', 1]);
  assert.equal(first.id, 'a');
  assert.equal(note.text, 'note\nend');
  assert.equal(second.id, 'a');
  assert.equal(second.failed, true);
  assert.deepEqual(link, { kind: 'tool_link', id: 'outer', linkKind: 'tool_call_output' });
});
