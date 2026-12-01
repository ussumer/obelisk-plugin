import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
const jsonl = rows => Buffer.from(rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n');

test('three native formats share a search and isolate identical session and call IDs', t => {
  const root = mkdtempSync(join(tmpdir(), 'memory-sources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (cmd, ...args) => execFileSync(process.execPath, [cli, cmd, join(root, 'index.db'), ...args]);
  const json = (...args) => JSON.parse(run(...args));
  const session = 'shared';
  const id = 'call_1';
  const decision = 'Keep SQLite — 耐久性';
  const error = 'Expected 2 committed rows, found 1';
  const text = text => ({ type: 'text', text });
  const codex = [
    { type: 'session_meta', payload: { id: session } },
    { type: 'response_item', payload: { type: 'custom_tool_call', call_id: id, name: 'apply_patch', input: 'test input' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: error } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: decision }] } },
  ];
  const claude = [
    { type: 'queue-operation', operation: 'enqueue' },
    { type: 'assistant', sessionId: session, message: { content: [
      { type: 'tool_use', id: 'another', name: 'Read', input: {} }, { type: 'tool_use', id, name: 'Bash', input: { command: 'test' } }] } },
    { type: 'user', sessionId: session, message: { content: [
      { type: 'tool_result', tool_use_id: id, content: [text(error)] }, { type: 'tool_result', tool_use_id: 'another', content: 'ok' }] } },
    { type: 'assistant', sessionId: session, message: { content: [text(decision)] } },
  ];
  const dsh = [
    { type: 'session', version: 3, id: session },
    { type: 'tool/call', time: 1000, data: { callId: id, name: 'read', arguments: '{}' } },
    { type: 'tool/result', time: 1001, data: { message: { content: [{ type: 'tool-result', toolCallId: id, content: [text(error)] }] } } },
    { type: 'assistant/message', data: { message: { content: [text(decision)] } } },
  ];
  const refs = new Map();
  for (const [source, name, rows] of [
    ['codex', 'rollout-shared.jsonl.zst', codex], ['claude', 'export.jsonl', claude], ['dsh', 'session.v3.jsonl.zstd', dsh],
  ]) {
    const dir = join(root, source);
    mkdirSync(dir);
    const bytes = jsonl(rows);
    writeFileSync(join(dir, name), name.endsWith('.jsonl') ? bytes : zstdCompressSync(bytes));
    const args = ['--source', source];
    const ingest = () => json('import', ...args, dir).added;
    assert.equal(ingest(), 4);
    const [hit] = json('search', ...args, 'SQLite');
    assert.equal(hit.session, session);
    assert.equal(hit.source, source);
    const chain = json('call', ...args, session, id);
    assert.deepEqual(chain.map(row => row.kind), ['tool_call', 'tool_call_output']);
    for (const [ref, n] of [[hit, 3], [chain[0], 1], [chain[1], 2]]) {
      const raw = run('resolve', JSON.stringify(ref));
      assert.deepEqual(raw, bytes.subarray(ref.start, ref.end));
      assert.deepEqual(raw, jsonl([rows[n]]));
    }
    assert.equal(json('search', ...args, error).length, 1);
    assert.equal(ingest(), 0);
    assert.deepEqual(json('search', ...args, 'SQLite'), [hit]);
    refs.set(source, hit);
  }
  assert.deepEqual(new Set(json('search', 'SQLite').map(hit => hit.source)), new Set(refs.keys()));
  assert.equal(json('call', '--source', 'claude', session, 'another').length, 2);
  assert.equal(json('call', '--source', 'codex', session, 'another').length, 0);

  // Upgrade a DSH session in place. Search sees its successor and old citations still resolve.
  const v4 = [...dsh];
  v4[0] = { ...v4[0], version: 4 };
  v4[2] = { type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, content: [text('v4 error')] } } };
  const dshDir = join(root, 'dsh');
  writeFileSync(join(dshDir, 'session.v4.jsonl'), jsonl(v4));
  assert.equal(json('import', '--source', 'dsh', dshDir).added, 4);
  assert.equal(json('search', '--source', 'dsh', error).length, 0);
  assert.equal(json('search', 'SQLite').length, 3);
  const chain = json('call', '--source', 'dsh', session, id);
  assert.equal(chain.length, 2);
  assert.deepEqual(run('resolve', JSON.stringify(chain[1])), jsonl([v4[2]]));
  assert.deepEqual(run('resolve', JSON.stringify(refs.get('dsh'))), jsonl([dsh[3]]));
});
