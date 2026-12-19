import assert from 'node:assert/strict';
import test from 'node:test';
import { parseClaude } from '../skills/history-research/scripts/adapters/parse-claude.js';
import { parseCodex } from '../skills/history-research/scripts/adapters/parse-codex.js';

test('Claude preserves block order and isolates prose from search-only tool fields', () => {
  const parsed = parseClaude({
    type: 'assistant',
    uuid: 'm',
    parentUuid: 'p',
    message: { content: [
      { type: 'tool_use', name: 'Read', input: { file_path: 'example' } },
      { type: 'text', text: 'first' },
      { type: 'tool_result', tool_use_id: 'r', content: [{ type: 'text', text: 'Exit code: 1' }] },
      { type: 'text', text: 'second' },
      { type: 'tool_use', id: 'w', name: 'Write', input: 'value' },
    ] },
  });
  assert.equal(parsed.speaker, 'assistant');
  assert.equal(parsed.searchText, 'first\nExit code: 1\nsecond\nRead\n{"file_path":"example"}\nWrite\nvalue');
  assert.deepEqual(parsed.records.map((r) => r.kind), ['tool_call', 'message', 'tool_result', 'tool_call']);
  const [read, message, result, write] = parsed.records;
  assert.equal(read.filePath, 'example');
  assert.equal(result.failed, true);
  assert.deepEqual(message, { kind: 'message', text: 'first\nsecond' });
  assert.equal(parsed.nativeId, 'm');
  assert.equal(parsed.parentId, 'p');
  assert.deepEqual([read, result, write].map((r) => r.path), [0, 2, 4].map((i) => ['message', 'content', i]));
});

test('Claude only observes a subagent on the first row and keeps tool output out of control text', () => {
  const row = { type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'r', content: '<system-reminder>result' },
  ] } };
  const session = 'root/agent-x';
  const first = parseClaude(row, { session, start: 0 });
  assert.deepEqual(first.records[0], { kind: 'subagent', parentId: 'root', agentId: session });
  assert.equal(first.speaker, 'tool');
  assert.equal(first.annotation.meta, false);
  assert.deepEqual(parseClaude(row, { session, start: 1 }).records.map((r) => r.kind), ['tool_result']);
  assert.equal(parseClaude({ type: 'summary', summary: 'brief' }).records[0].kind, 'summary');
  assert.equal(parseClaude({ type: 'user', message: { content: '[Request interrupted by user]' } }).speaker, 'unknown');
});

test('Codex keeps response and event forms for deduplication and marks hidden context', () => {
  const response = parseCodex({ type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ text: 'a' }, { text: 'b' }],
  } });
  const event = parseCodex({ type: 'event_msg', payload: { type: 'user_message', message: 'ab' } });
  assert.equal(response.annotation.form, 'response');
  assert.equal(event.annotation.form, 'event');
  assert.equal(response.annotation.promptText, event.records[0].text);
  assert.equal(response.records[0].text, 'a\nb');
  const hidden = parseCodex({ type: 'event_msg', payload: {
    type: 'user_message', message: '<environment_context>cwd</environment_context>',
  } });
  assert.equal(hidden.annotation.hidden, true);
  assert.equal(hidden.speaker, 'unknown');
  assert.equal(parseCodex({ type: 'compacted', payload: { message: 'brief' } }).records[0].kind, 'summary');
});

test('Codex parses calls and outputs only in response items, even without call IDs', () => {
  const payload = { type: 'function_call', name: 'read', arguments: '{"file_path":"f"}', input: 'other' };
  const parsed = parseCodex({ type: 'response_item', payload });
  assert.equal(parsed.searchText, 'read\n{"file_path":"f"}\nother');
  assert.deepEqual(parsed.records.map((r) => r.kind), ['tool_call']);
  assert.deepEqual(parsed.records[0].path, ['payload']);
  assert.deepEqual(parsed.records[0].input, { file_path: 'f' });
  assert.deepEqual(parseCodex({ type: 'event_msg', payload }).records, []);
  const output = parseCodex({ type: 'response_item', payload: {
    type: 'custom_tool_call_output', output: [{ text: 'failure' }], is_error: true,
  } });
  assert.equal(output.speaker, 'tool');
  assert.deepEqual(output.records.map((r) => r.kind), ['tool_result']);
  assert.equal(output.records[0].failed, true);
});

test('Codex only infers edges from native spawn observations', () => {
  for (const subagent of [{ parent_thread_id: 'p' }, { thread_spawn: { parent_thread_id: 'p' } }]) {
    const child = parseCodex({ type: 'session_meta', payload: { id: 'c', source: { subagent } } });
    assert.deepEqual(child.records, [
      { kind: 'session', id: 'c' },
      { kind: 'subagent', parentId: 'p', agentId: null },
    ]);
  }
  const payload = { type: 'collab_agent_spawn_end', new_thread_id: 'c', call_id: 'call' };
  assert.deepEqual(parseCodex({ type: 'event_msg', payload }).records, [
    { kind: 'subagent', parentId: null, agentId: 'c', callId: 'call' },
  ]);
  assert.deepEqual(parseCodex({ type: 'response_item', payload }).records, []);
});
