import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { codex } from '../skills/history-research/scripts/adapters/codex.js';

const runner = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
const line = (row) => JSON.stringify(row) + '\r\n';
const message = (text) => line({ type: 'event_msg', payload: { type: 'user_message', message: text } });

function inspect({ sql, resolve, fts }) {
  const rows = sql("SELECT stable_ref FROM records WHERE source='codex' ORDER BY session, start");
  return {
    status: sql("SELECT status FROM workspace_scans WHERE source='codex'")[0].status,
    sessions: sql("SELECT id FROM sessions WHERE source='codex' ORDER BY id").map((r) => r.id),
    watermark: sql('SELECT max(seq) AS n FROM ingest_changes')[0].n,
    refs: rows.map((r) => r.stable_ref),
    bytes: rows.map((r) => resolve(r.stable_ref).toString('utf8')),
    hits: fts('anchorword').map((r) => r.stable_ref),
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  const home = join(root, 'codex');
  const active = join(home, 'sessions');
  const archive = join(home, 'archived_sessions');
  const script = join(cwd, 'inspect.mjs');
  mkdirSync(cwd);
  writeFileSync(script, 'export default ' + inspect.toString());
  const env = { ...process.env, CODEX_HOME: home, OBELISK_DATA_HOME: join(root, 'data') };
  for (const source of ['PENGUIN', 'CLAUDE', 'DSH', 'CODEX']) {
    delete env['OBELISK_' + source + '_ROOTS'];
    env['OBELISK_' + source + '_ROOT'] = join(root, 'missing-' + source);
  }
  delete env.OBELISK_CODEX_ROOT;
  function run(...args) {
    const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const trace = (id, text = 'anchorword 证据') =>
    line({ type: 'session_meta', payload: { id, cwd } }) + message(text);
  return { root, home, active, archive, env, run, trace, script, query: () => run(runner, script) };
}

function put(file, body) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, file.endsWith('.zst') ? zstdCompressSync(Buffer.from(body)) : body);
}

test('sync accepts a batch of hints, ignores escapes and reconciles missed files', (t) => {
  const { root, active, trace, run, env } = fixture(t);
  const file = join(active, 'a.jsonl');
  const outside = join(root, 'elsewhere', 'escape.jsonl');
  put(file, trace('a'));
  put(join(active, 'nested', 'b.jsonl'), trace('b'));
  put(join(active, 'missed.jsonl'), trace('missed'));
  put(outside, trace('escape'));
  symlinkSync(dirname(outside), join(active, 'link'), 'junction');
  const sync = (...args) => run(cli, 'sync', '--source', 'codex', ...args);
  const { database } = sync('--changed', file, '--changed', file, '--changed', 'nested',
    '--changed', outside, '--changed', join('link', 'escape.jsonl'));
  using db = new DatabaseSync(database, { readOnly: true });
  const status = () => db.prepare("SELECT status FROM workspace_scans WHERE source='codex'").get().status;
  const ids = () => db.prepare('SELECT id FROM sessions ORDER BY id').all().map((r) => r.id);
  assert.equal(status(), 'partial');
  assert.deepEqual(ids(), ['a', 'b']);
  sync();
  assert.equal(status(), 'scanned');
  assert.deepEqual(ids(), ['a', 'b', 'missed']);
  env.OBELISK_CODEX_ROOTS = JSON.stringify([active, join(root, 'unavailable')]);
  sync();
  assert.equal(status(), 'read-failed');
  assert.deepEqual(ids(), ['a', 'b', 'missed']);
});

test('force finds a rewritten middle and ordinary scans retry it before admitting any suffix', (t) => {
  const { active, trace, run } = fixture(t);
  const file = join(active, 's.jsonl');
  const original = trace('s', 'first') + message('x'.repeat(5000));
  put(file, original);
  const sync = (...args) => run(cli, 'sync', '--source', 'codex', ...args);
  using db = new DatabaseSync(sync().database, { readOnly: true });
  const state = () => db.prepare(`SELECT status, (SELECT count(*) FROM raw_records) AS n,
    (SELECT max(seq) FROM ingest_changes) AS seq, (SELECT byte_end FROM file_offsets) AS offset
    FROM workspace_scans WHERE source='codex'`).get();
  const before = state();
  const extra = message('later');
  put(file, original.replace('first', 'other') + extra);
  for (const args of [['--force'], []]) {
    sync(...args);
    assert.deepEqual({ ...state() }, { ...before, status: 'read-failed' });
  }
  put(file, original + extra);
  sync();
  assert.deepEqual({ ...state() }, {
    status: 'scanned', n: before.n + 1, seq: before.seq + 1, offset: Buffer.byteLength(original + extra),
  });
});

test('existing Codex copies can resume at their exact legacy coordinate but a rename is ambiguous', () => {
  const ctx = { indexedSessions: () => ['a.jsonl', 'b.jsonl'] };
  assert.equal(codex.evidenceSegment(ctx, { segment: 'b.jsonl' }, 's'), 'b.jsonl');
  assert.throws(() => codex.evidenceSegment(ctx, { segment: 'c.jsonl' }, 's'), /Ambiguous/);
});

test('Codex discovers archive-only homes and excludes session_index.jsonl from evidence', (t) => {
  const { home, archive, query, trace } = fixture(t);
  const body = trace('archived');
  put(join(archive, 'rollout-archived.jsonl'), body);
  put(join(home, 'session_index.jsonl'), line({ id: 'ghost', thread_name: 'anchorword' }));
  put(join(archive, 'session_index.jsonl'), trace('ghost'));
  const state = query();
  assert.equal(state.status, 'scanned');
  assert.deepEqual(state.sessions, ['archived']);
  assert.equal(state.bytes.join(''), body);
  assert.deepEqual(state.hits, [state.refs[1]]);
});

test('Codex archive moves, recompression and restore preserve citations and ingest each suffix once', (t) => {
  const { active, archive, query, trace, root, env } = fixture(t);
  const name = 'rollout-2026-05-12-session.jsonl';
  const live = join(active, '2026', '05', '12', name);
  const flat = join(archive, name);
  const body = trace('session');
  put(live, body);
  const initial = query();
  assert.equal(initial.status, 'scanned');
  assert.equal(initial.bytes.join(''), body);
  assert.deepEqual(initial.hits, [initial.refs[1]]);
  mkdirSync(archive);
  renameSync(live, flat);
  assert.deepEqual(query(), initial);
  const originalIndex = env.OBELISK_DATA_HOME;
  env.OBELISK_DATA_HOME = join(root, 'cold-index');
  assert.deepEqual(query().refs, initial.refs);
  env.OBELISK_DATA_HOME = originalIndex;
  const suffix = message('archived addition');
  appendFileSync(flat, suffix);
  const extended = query();
  assert.deepEqual(extended, {
    ...initial,
    watermark: initial.watermark + 1,
    refs: [...initial.refs, extended.refs.at(-1)],
    bytes: [...initial.bytes, suffix],
  });
  assert.deepEqual(query(), extended);
  put(live + '.zst', body + suffix);
  rmSync(flat);
  assert.deepEqual(query(), extended);
  put(flat + '.zst', body + suffix);
  rmSync(live + '.zst');
  assert.deepEqual(query(), extended);
  put(live, body + suffix);
  rmSync(flat + '.zst');
  assert.deepEqual(query(), extended);
  const next = message('restored addition');
  appendFileSync(live, next);
  const restored = query();
  assert.deepEqual(restored.bytes, [...extended.bytes, next]);
  assert.deepEqual(restored.refs.slice(0, -1), extended.refs);
  assert.equal(restored.watermark, extended.watermark + 1);
  assert.deepEqual(query(), restored);
});

test('Codex deduplicates matching copies and rejects divergent evidence for the same session ID', (t) => {
  const { active, archive, query, trace } = fixture(t);
  const live = join(active, '2026', 'rollout-original.jsonl');
  const copy = join(archive, 'rollout-copy.jsonl.zst');
  const body = trace('shared');
  put(live, body);
  put(copy, body);
  const initial = query();
  assert.equal(initial.status, 'scanned');
  assert.equal(initial.bytes.join(''), body);
  assert.deepEqual(initial.hits, [initial.refs[1]]);
  put(copy, trace('shared', 'conflicting bytes') + message('untrusted suffix'));
  assert.deepEqual(query(), { ...initial, status: 'read-failed' });
  rmSync(live);
  assert.deepEqual(query(), { ...initial, status: 'read-failed' });
  put(copy, body);
  assert.deepEqual(query(), initial);
});

test('Codex rejects an in-place session ID change even when the previous tail still matches', (t) => {
  const { active, trace, query } = fixture(t);
  const file = join(active, 'rollout.jsonl');
  const tail = 'anchorword ' + 'x'.repeat(5000);
  put(file, trace('old', tail));
  const initial = query();
  assert.deepEqual(initial.sessions, ['old']);
  assert.equal(initial.status, 'scanned');
  // Keep the inode, header length and last 4096 bytes of the committed prefix.
  writeFileSync(file, trace('new', tail), { flag: 'r+' });
  appendFileSync(file, message('belongs to new'));
  assert.deepEqual(query(), { ...initial, status: 'read-failed' });
});

test('Codex reconciles plain and compressed siblings without advancing a conflicting cursor', (t) => {
  const { active, trace, query, script } = fixture(t);
  writeFileSync(script, `export default api => ({
    ...(${inspect.toString()})(api),
    cursors: api.sql("SELECT segment, byte_end FROM file_offsets WHERE source='codex' ORDER BY segment"),
  })`);
  const plain = join(active, 'rollout.jsonl');
  const compressed = plain + '.zst';
  const body = trace('siblings');
  const suffix = message('compressed addition');
  put(plain, body);
  const initial = query();
  assert.equal(initial.bytes.join(''), body);
  put(compressed, body + suffix);
  const extended = query();
  assert.equal(extended.status, 'scanned');
  assert.deepEqual(extended.bytes, [...initial.bytes, suffix]);
  assert.deepEqual(extended.refs.slice(0, -1), initial.refs);
  assert.equal(extended.watermark, initial.watermark + 1);
  assert.ok(extended.cursors.some((c) => c.byte_end === Buffer.byteLength(body + suffix)));
  assert.deepEqual(query(), extended);
  put(compressed, body + message('conflicting addition') + message('untrusted suffix'));
  assert.deepEqual(query(), { ...extended, status: 'read-failed' });
  put(compressed, body + suffix);
  assert.deepEqual(query(), extended);
});

test('Codex explicit roots and manual import stay within the requested directories', (t) => {
  const { root, active, archive, trace, query, env, run } = fixture(t);
  const extra = join(root, 'other sessions');
  put(join(active, 'rollout-live.jsonl'), trace('live'));
  put(join(archive, 'rollout-old.jsonl'), trace('old'));
  put(join(extra, 'rollout-extra.jsonl'), trace('extra'));
  env.OBELISK_CODEX_ROOT = active;
  assert.deepEqual(query().sessions, ['live']);
  env.OBELISK_CODEX_ROOTS = JSON.stringify([archive, extra]);
  assert.deepEqual(query().sessions, ['live']);
  const db = join(root, 'manual.sqlite');
  assert.equal(run(cli, 'import', db, '--source', 'codex', archive).added, 2);
  const script = join(root, 'manual.mjs');
  writeFileSync(script, 'export default ({sql}) => sql("SELECT id FROM sessions ORDER BY id")');
  assert.deepEqual(run(cli, 'query', db, script), [{ id: 'old' }]);
  delete env.OBELISK_CODEX_ROOT;
  env.OBELISK_DATA_HOME = join(root, 'multi-root-index');
  assert.deepEqual(query().sessions, ['extra', 'old']);
});
