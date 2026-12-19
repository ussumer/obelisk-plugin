import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

const runner = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));

test('workspace refresh skips stable histories and rechecks file and owner changes', t => {
  const home = mkdtempSync(join(tmpdir(), 'workspace-cache-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const a = join(home, 'a'), b = join(home, 'b'), root = join(home, 'codex');
  for (const path of [a, b, root]) mkdirSync(path);
  const env = { ...process.env, OBELISK_DATA_HOME: join(home, 'index'), OBELISK_CODEX_ROOT: root };
  for (const other of ['CLAUDE','PENGUIN','DSH']) env['OBELISK_' + other + '_ROOT'] = join(home, other);
  const probe = join(home, 'probe.cjs');
  writeFileSync(probe, [
    "const fs=require('node:fs'), z=require('node:zlib'), {DatabaseSync}=require('node:sqlite');",
    "const counts={opens:0,inflates:0,savepoints:0};",
    "const open=fs.openSync; fs.openSync=function(p,...args){",
    " if(String(p).startsWith(process.env.OBELISK_CODEX_ROOT+require('node:path').sep)){counts.opens++;",
    " if(p===process.env.DENIED_FILE)throw Object.assign(new Error('temporary read failure'),{code:'EACCES'});}",
    " return open(p,...args)};",
    "const decompress=z.zstdDecompressSync; z.zstdDecompressSync=(...args)=>{counts.inflates++;return decompress(...args)};",
    "const exec=DatabaseSync.prototype.exec; DatabaseSync.prototype.exec=function(s){",
    " if(s==='SAVEPOINT trace_file') counts.savepoints++;return exec.call(this,s)};",
    "require('node:module').syncBuiltinESMExports();",
    "process.on('exit',()=>console.error('probe '+JSON.stringify(counts)));",
  ].join('\n'));
  const script = join(home, 'q.mjs');
  writeFileSync(script, [
    'export default ({sql,fts,resolve})=>({',
    'sessions:sql("SELECT id FROM sessions ORDER BY id").map(r=>r.id),',
    'issues:sql("SELECT segment,message FROM import_issues ORDER BY segment"),',
    'seq:sql("SELECT max(seq) AS n FROM ingest_changes")[0].n,',
    'bytes:fts("anchor").map(h=>[h.stable_ref,resolve(h.stable_ref).toString("hex")])})',
  ].join('\n'));
  function query(denied) {
    const r = spawnSync(process.execPath, ['-r', probe, runner, script], {
      cwd:a, env:{...env, DENIED_FILE:denied ?? ''}, encoding:'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return {data:JSON.parse(r.stdout), counts:JSON.parse(r.stderr.match(/^probe (.*)$/m)[1])};
  }
  function header(id, cwd) {
    return JSON.stringify({type:'session_meta',payload:{id,cwd}}) + '\n';
  }
  function put(name, body) {
    writeFileSync(join(root,name), name.endsWith('.zst') ? zstdCompressSync(Buffer.from(body)) : body);
  }
  const alias = join(home, 'alias');
  symlinkSync(b, alias, 'dir');
  const anchor = JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'anchor'}}) + '\r\n';
  put('a.jsonl', header('a', a) + anchor);
  put('plain.jsonl', header('plain', b));
  put('packed.jsonl.zst', header('packed', b));
  put('alias.jsonl', header('alias', alias));
  const first = query();
  assert.deepEqual(first.data.sessions, ['a']);
  assert.equal(first.data.bytes[0][1], Buffer.from(anchor).toString('hex'));
  assert.deepEqual(query(), {data:first.data,counts:{opens:0,inflates:0,savepoints:0}});

  // An in-place edit, atomic replacement and owner symlink retarget each invalidate the exclusion.
  put('plain.jsonl', header('plain', a));
  put('replacement.zst', header('packed', a));
  renameSync(join(root,'replacement.zst'),join(root,'packed.jsonl.zst'));
  rmSync(alias);
  symlinkSync(a, alias, 'dir');
  const changed = query().data;
  assert.deepEqual(changed.sessions, ['a','alias','packed','plain']);
  assert.deepEqual(changed.bytes, first.data.bytes);
  put('late.jsonl.zst', header('late'));
  put('denied.jsonl', header('denied', a));
  assert.deepEqual(query(join(root,'denied.jsonl')).data.sessions, changed.sessions);
  put('late.jsonl.zst', header('late') + JSON.stringify({type:'turn_context',payload:{cwd:a}}) + '\n');
  const recovered = query().data;
  assert.deepEqual(recovered.sessions, ['a','alias','denied','late','packed','plain']);

  const local = join(root,'a.jsonl');
  appendFileSync(local, '{invalid}\n');
  const damaged = query().data;
  assert.deepEqual(damaged.bytes, first.data.bytes);
  assert.equal(damaged.issues.length, 1);
  assert.equal(damaged.seq, recovered.seq);
  assert.deepEqual(query().data, damaged);
  const next = JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'additional'}}) + '\n';
  put('a.jsonl', header('a', a) + anchor + next);
  const fixed = query().data;
  assert.deepEqual(fixed.issues, []);
  assert.equal(fixed.seq, recovered.seq + 1);
  assert.deepEqual(fixed.bytes, first.data.bytes);
  assert.deepEqual(query(), {data:fixed, counts:{opens:0,inflates:0,savepoints:0}});
});
