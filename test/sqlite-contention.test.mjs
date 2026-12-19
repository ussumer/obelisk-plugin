import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { agentStateDir, installPlugin, readLibraryPackage, tracesDir } from '@prismshadow/penguin-core';
import { importDirectory } from '../src/trace.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = join(repo, 'trace.mjs');
const node = promisify(execFile);
const line = (text) =>
  JSON.stringify({ type: 'model_msg', payload: { type: 'text', role: 'user', text } }) + '\r\n';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'obelisk-sqlite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'workspace');
  mkdirSync(work);
  const script = join(work, 'review.mjs');
  writeFileSync(
    script,
    `export default ({sql,fts,resolve}) => ({
    hits:fts('history', {limit:10}).map(h=>({ref:h.stable_ref,text:resolve(h.stable_ref).toString()}))
      .sort((a,b)=>a.text.localeCompare(b.text)),
    seq:sql('SELECT max(seq) AS seq FROM ingest_changes')[0].seq
  })`,
  );
  const header =
    JSON.stringify({ type: 'session_meta', payload: { session_id: 's', workspace: work } }) + '\n';
  return { root, work, script, header };
}

test(
  'ordinary import: single-file copy supports query, search and resolve in a read-only directory',
  {
    skip: !process.getuid || process.getuid() === 0 ? 'requires an unprivileged POSIX user' : false,
  },
  (t) => {
    const { root, script, header } = setup(t);
    const traces = join(root, 'traces');
    const sourceDir = join(root, 'source');
    const destination = join(root, 'read only');
    for (const dir of [traces, sourceDir, destination]) mkdirSync(dir);
    const fileName = 'history.sqlite';
    const source = join(sourceDir, fileName);
    const copy = join(destination, fileName);
    const raw = Buffer.from(line('history 单文件'));
    writeFileSync(join(traces, 's.jsonl'), Buffer.concat([Buffer.from(header), raw]));
    execFileSync(process.execPath, [cli, 'import', source, traces]);
    assert.deepEqual(readdirSync(sourceDir), [fileName]);
    copyFileSync(source, copy);
    const before = readFileSync(copy);
    const snapshot = JSON.parse(execFileSync(process.execPath, [cli, 'query', source, script]));
    const ref = snapshot.hits[0].ref;
    const expectedSearch = JSON.parse(execFileSync(process.execPath, [cli, 'search', source, 'history']));

    chmodSync(copy, 0o444);
    chmodSync(destination, 0o555);
    try {
      for (const path of [copy, destination])
        assert.throws(() => accessSync(path, constants.W_OK), { code: 'EACCES' });
      const results = [
        ['query', script],
        ['search', 'history'],
        ['resolve', ref],
      ].map(([command, arg]) => {
        const result = spawnSync(process.execPath, [cli, command, copy, arg]);
        return { command, ...result };
      });
      for (const r of results)
        assert.equal(r.status, 0, results.map((x) => x.command + ': ' + x.stderr).join('\n'));
      const [query, search, resolved] = results;
      const actual = JSON.parse(query.stdout);
      assert.deepEqual(actual, snapshot);
      assert.equal(actual.hits.length, 1);
      assert.deepEqual(Buffer.from(actual.hits[0].text), raw);
      const hits = JSON.parse(search.stdout);
      assert.deepEqual(hits, expectedSearch);
      assert.equal(hits.length, 1);
      assert.deepEqual(execFileSync(process.execPath, [cli, 'resolve', copy, JSON.stringify(hits[0])]), raw);
      assert.deepEqual(resolved.stdout, raw);
      assert.deepEqual(readFileSync(copy), before);
      assert.deepEqual(readdirSync(destination), [fileName]);
    } finally {
      chmodSync(destination, 0o755);
      chmodSync(copy, 0o600);
    }
  },
);

test('track promotes an imported archive to WAL; ordinary imports preserve its live journal', (t) => {
  const { root, script, header } = setup(t);
  const dbPath = join(root, 'history.sqlite');
  const traces = join(root, 'traces');
  mkdirSync(traces);
  writeFileSync(join(traces, 's.jsonl'), header + line('history A'));
  const run = (command, arg) => JSON.parse(execFileSync(process.execPath, [cli, command, dbPath, arg]));
  run('import', traces);
  const before = run('query', script);
  run('track', traces);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM records').get();
    assert.equal(run('import', traces).added, 0);
    assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  } finally {
    reader.close();
  }
  assert.deepEqual(run('query', script), before);
});

test('DELETE archive: query, search and direct evidence reads wait for a short exclusive lock; expiry reports SQLITE_BUSY', async (t) => {
  const { root, script, header } = setup(t);
  const traces = join(root, 'traces');
  mkdirSync(traces);
  writeFileSync(join(traces, 's.jsonl'), header + line('history A'));
  const dbPath = join(root, 'legacy.sqlite');
  execFileSync(process.execPath, [cli, 'import', dbPath, traces]);
  const holder = new DatabaseSync(dbPath);
  try {
    assert.equal(holder.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    const ref = holder.prepare('SELECT stable_ref FROM records ORDER BY start DESC LIMIT 1').get().stable_ref;
    holder.exec('BEGIN EXCLUSIVE');
    const reads = Promise.all([
      node(process.execPath, [cli, 'query', dbPath, script]),
      node(process.execPath, [cli, 'search', dbPath, 'history']),
      node(process.execPath, [cli, 'resolve', dbPath, ref]),
      node(process.execPath, [join(repo, 'skills/history-research/scripts/run.js'), dbPath, script]),
    ]);
    const release = setTimeout(() => holder.exec('COMMIT'), 650);
    try {
      const [query, search, resolved, worker] = await reads;
      assert.deepEqual(JSON.parse(query.stdout), { hits: [{ ref, text: line('history A') }], seq: 2 });
      assert.deepEqual(JSON.parse(worker.stdout), JSON.parse(query.stdout));
      assert.equal(JSON.parse(search.stdout)[0].body, 'history A');
      assert.equal(resolved.stdout, line('history A'));
    } finally {
      clearTimeout(release);
    }
    holder.exec('BEGIN EXCLUSIVE');
    const start = performance.now();
    await assert.rejects(
      node(process.execPath, [cli, 'query', dbPath, script], { timeout: 15_000 }),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /database is locked/);
        assert.match(error.stderr, /errcode: 5\b/);
        return true;
      },
    );
    assert.ok(performance.now() - start >= 4500);
    holder.exec('ROLLBACK');
    assert.equal(holder.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally {
    holder.close();
  }
  chmodSync(dbPath, 0o444);
  try {
    const before = readFileSync(dbPath);
    assert.equal(JSON.parse((await node(process.execPath, [cli, 'query', dbPath, script])).stdout).seq, 2);
    assert.deepEqual(readFileSync(dbPath), before);
    assert.equal(existsSync(dbPath + '-wal'), false);
  } finally {
    chmodSync(dbPath, 0o600);
  }
});

async function installFixture(t) {
  const { root, work, script, header } = setup(t);
  const server = join(root, 'server');
  const project = 'test_project',
    agent = 'test_agent';
  const plugin = readLibraryPackage(repo);
  await installPlugin(server, project, agent, plugin);
  const state = agentStateDir(server, project, agent);
  const hookDir = join(state, 'hooks', plugin.name);
  const cmd = JSON.parse(readFileSync(join(hookDir, 'hooks.json'))).user_prompt[0].command;
  const skill = join(state, 'skills', 'history-research', 'scripts', 'query.mjs');
  const traces = tracesDir(server, project, agent);
  mkdirSync(join(traces, 'day'), { recursive: true });
  const trace = join(traces, 'day', 's.jsonl');
  const data = join(root, 'indexes');
  const env = {
    ...process.env,
    OBELISK_DATA_HOME: data,
    OBELISK_PENGUIN_ROOT: traces,
    OBELISK_CLAUDE_ROOT: join(root, 'no-claude'),
    OBELISK_CODEX_ROOT: join(root, 'no-codex'),
    OBELISK_DSH_ROOT: join(root, 'no-dsh'),
  };
  return { work, script, header, traces, trace, data, env, hookDir, cmd, skill };
}

test('installed hook and Skill: active WAL exposes only committed evidence and preserves its watermark', async (t) => {
  const { work, script, header, traces, trace, data, env, hookDir, cmd, skill } = await installFixture(t);
  const hook = () =>
    execFileSync(process.execPath, [join(hookDir, cmd)], {
      cwd: hookDir,
      env,
      input: JSON.stringify({ hook: 'user_prompt', session_id: 's', trace_path: trace, prompt: 'review' }),
    });
  const query = async (...args) =>
    JSON.parse((await node(process.execPath, [skill, ...args, script], { cwd: work, env })).stdout);
  writeFileSync(trace, header + line('history A'));
  hook();
  const projects = join(data, 'projects');
  const dbPath = join(projects, readdirSync(projects)[0], 'history.sqlite');
  const writer = new DatabaseSync(dbPath);
  try {
    assert.equal(writer.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    appendFileSync(trace, line('history B'));
    hook();
    const committed = await query();
    assert.equal(committed.seq, 3);
    assert.deepEqual(
      committed.hits.map((hit) => hit.text),
      [line('history A'), line('history B')],
    );
    assert.ok(statSync(dbPath + '-wal').size > 32 && existsSync(dbPath + '-shm'));

    // A default Skill query performs its own refresh before it opens the read snapshot.
    // Hold that snapshot while the installed hook commits C. The script's own
    // file is the release signal, inside its existing read permission.
    const heldScript = join(work, 'held.mjs');
    writeFileSync(
      heldScript,
      readFileSync(script, 'utf8').replace('export default', 'const snapshot =') +
        `
      import {readFileSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      export default async api => {
        const before = snapshot(api);
        process.stderr.write('snapshot ready\\n');
        while (!readFileSync(import.meta.filename,'utf8').endsWith('// released')) await delay(20);
        return [before,snapshot(api)];
      }`,
    );
    const held = node(process.execPath, [skill, heldScript], { cwd: work, env, timeout: 15_000 });
    const ready = new Promise((resolve) => {
      let output = '';
      held.child.stderr.on('data', (chunk) => {
        output += chunk;
        if (output.includes('snapshot ready')) resolve();
      });
    });
    try {
      await Promise.race([
        ready,
        held.then(() => {
          throw new Error('Reader exited before acquiring snapshot');
        }),
      ]);
      appendFileSync(trace, line('history C'));
      writer.exec('BEGIN IMMEDIATE');
      assert.equal(importDirectory(writer, traces), 1);
      assert.equal(writer.prepare('SELECT max(seq) seq FROM ingest_changes').get().seq, 4);
      assert.deepEqual(await query(dbPath), committed);
      writer.exec('ROLLBACK');
      assert.deepEqual(await query(dbPath), committed);
      hook();
      assert.equal(writer.prepare('SELECT max(seq) seq FROM ingest_changes').get().seq, 4);
    } finally {
      appendFileSync(heldScript, '\n// released');
    }
    const snapshots = JSON.parse((await held).stdout);
    assert.deepEqual(snapshots, [committed, committed]);
    const after = await query();
    assert.equal(after.seq, 4);
    assert.deepEqual(after.hits.slice(0, 2), committed.hits);
    assert.equal(after.hits[2].text, line('history C'));
    hook();
    // Starting a default query also runs a writer for auto-sync. Let a short
    // competing write roll back and verify that this path reads the committed rows.
    writer.exec('BEGIN IMMEDIATE; DELETE FROM messages_fts');
    const release = setTimeout(() => writer.exec('ROLLBACK'), 500);
    try {
      assert.deepEqual(await query(), after);
    } finally {
      clearTimeout(release);
      if (writer.isTransaction) writer.exec('ROLLBACK');
    }

    writeFileSync(
      script,
      `import {readFileSync} from 'node:fs';
      export default () => {try {readFileSync(${JSON.stringify(dbPath + '-wal')});return 'read';} catch(e){return e.code;}}`,
    );
    assert.equal(await query(dbPath), 'ERR_ACCESS_DENIED');
  } finally {
    writer.close();
  }
});

test('installed user_prompt defers unavailable optional sync and resumes at the committed cursor', async t => {
  const {work, script, header, trace, data, env, hookDir, cmd, skill} = await installFixture(t);
  const secret = 'prompt-that-must-not-appear-in-hook-output';
  const event = path => JSON.stringify({hook:'user_prompt', trace_path:path, prompt:secret});
  const invoke = input => spawnSync(process.execPath, [join(hookDir,cmd)], {
    cwd:hookDir, env, input, encoding:'utf8', timeout:5000,
  });
  function quiet(input) {
    const result = invoke(input);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(secret));
  }
  for (const input of ['', '  ', '{"prompt":"' + secret, 'null', '[]', '{}', event(12), event('relative'), event(trace+'\0')])
    quiet(input);
  quiet(event(trace)); // Missing file.
  writeFileSync(trace, header + line('history A'));
  if (process.getuid?.() > 0) {
    chmodSync(trace, 0);
    try { quiet(event(trace)); } finally { chmodSync(trace, 0o600); }
  }
  assert.equal(existsSync(data), false);

  quiet(event(trace));
  const projects = join(data, 'projects');
  const path = join(projects, readdirSync(projects)[0], 'history.sqlite');
  const db = new DatabaseSync(path);
  const defaultQuery = () => JSON.parse(execFileSync(process.execPath, [skill, script], {cwd:work,env}));
  try {
    const checkpoint = () => ({
      seq:db.prepare('SELECT max(seq) AS n FROM ingest_changes').get().n,
      end:db.prepare("SELECT byte_end FROM file_offsets WHERE source='penguin'").get().byte_end,
    });
    const original = defaultQuery();
    const before = checkpoint();
    assert.deepEqual(original.hits.map(h=>h.text), [line('history A')]);
    for (const [i, text] of ['history B', 'history C'].entries()) {
      const previous = checkpoint();
      appendFileSync(trace, line(text));
      db.exec('BEGIN IMMEDIATE');
      try {
        const start = performance.now();
        quiet(event(trace));
        t.diagnostic('installed hook with writer held: ' + Math.round(performance.now()-start) + ' ms');
        assert.deepEqual(checkpoint(), previous);
      } finally { db.exec('ROLLBACK'); }
      assert.deepEqual(checkpoint(), previous);
      if (i === 0) {
        quiet(event(trace));
        assert.equal(checkpoint().seq, previous.seq + 1);
      }
      const result = defaultQuery(); // The default Skill itself catches up C.
      assert.equal(result.seq, before.seq + i + 1);
      assert.deepEqual(result.hits[0], original.hits[0]);
      assert.equal(result.hits.at(-1).text, line(text));
      const committed = checkpoint();
      assert.equal(committed.end, statSync(trace).size);
      quiet(event(trace));
      assert.deepEqual(checkpoint(), committed);
    }
  } finally { db.close(); }

  if (process.getuid?.() > 0) {
    chmodSync(path, 0);
    try { quiet(event(trace)); } finally { chmodSync(path, 0o600); }
    assert.equal(defaultQuery().seq, 4);
  }
  writeFileSync(path, 'invalid SQLite archive');
  const corrupt = invoke(event(trace));
  assert.ifError(corrupt.error);
  assert.equal(corrupt.status, 1);
  assert.equal(corrupt.stdout, '');
  assert.match(corrupt.stderr, /file is not a database|database disk image is malformed/i);
  assert.ok(!corrupt.stderr.includes(secret));
});
