import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { claude } from '../skills/history-research/scripts/adapters/claude.js';
import { codex } from '../skills/history-research/scripts/adapters/codex.js';
import { dsh } from '../skills/history-research/scripts/adapters/dsh.js';
import { fileProject } from '../skills/history-research/scripts/store/scope.js';
import { importDirectory } from '../skills/history-research/scripts/store/trace.js';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'obelisk-ingest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('owner scan joins a split line once and ignores unterminated ownership', t => {
  const file = join(directory(t), 'trace.jsonl');
  const start = '{}\n{"cwd":"';
  const cwd = 'x'.repeat(16 * 65536 - start.length - 1) + '中';
  const text = start + cwd + '"}';
  writeFileSync(file, text);
  assert.equal(fileProject(claude, file), null);
  appendFileSync(file, '\r\ninvalid after owner\n');
  const concat = t.mock.method(Buffer, 'concat');
  assert.equal(fileProject(claude, file), cwd);
  const copied = concat.mock.calls.reduce((sum, call) => sum + call.result.length, 0);
  assert.ok(copied <= Buffer.byteLength(text) + 64, 'copied a growing prefix repeatedly');
});

test('a growing zstd container cannot replace an archived prefix outside the tail', t => {
  const root = directory(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const file = join(root, 'session.jsonl.zst');
  const pack = (id, suffix = '') => zstdCompressSync(Buffer.from(
    JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n' +
    JSON.stringify({ type: 'event_msg', payload: { message: 'x'.repeat(8192) } }) + '\n' + suffix,
  ));
  const original = pack('a');
  writeFileSync(file, original);
  assert.equal(importDirectory(db, root, 'codex'), 2);
  const replacement = pack('b', '{"type":"turn_context","payload":{"cwd":"/somewhere"}}\n');
  assert.ok(replacement.length > original.length);
  writeFileSync(file, replacement);
  const warnings = [];
  assert.equal(importDirectory(db, root, 'codex', { warn: message => warnings.push(message) }), 0);
  assert.match(warnings.join('\n'), /Trace changed at byte 0/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, 2);
});

test('message parsers handle plain text and sparse content blocks', () => {
  const response = content => codex.parse({ type: 'response_item', payload: { type: 'message', content } });
  assert.equal(response('plain').searchText, 'plain');
  const blocks = [null, { type: 'text', text: 'hello' }];
  assert.equal(response(blocks).annotation.promptText, 'hello');
  assert.equal(claude.parse({ type: 'user', message: { content: blocks } }).searchText, 'hello');
  const content = [null, { type: 'tool-result', toolCallId: 'a' }];
  assert.deepEqual(dsh.parse({ type: 'tool/result', data: { message: { content } } }).records.map(({ id, kind }) => ({id, kind})),
    [{ id: 'a', kind: 'tool_result' }]);
});
