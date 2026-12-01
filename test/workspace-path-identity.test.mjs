import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const runner = join(repo, 'skills', 'history-research', 'scripts', 'query.mjs');

function fixture(t, dir) {
  const home = mkdtempSync(join(dir, '.scope-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, OBELISK_DATA_HOME: join(home, 'data') };
  for (const source of ['CODEX','CLAUDE','PENGUIN','DSH']) env['OBELISK_' + source + '_ROOT'] = join(home, source);
  mkdirSync(env.OBELISK_CLAUDE_ROOT);
  const write = (id, cwds) => {
    const file = join(env.OBELISK_CLAUDE_ROOT, id + '.jsonl');
    writeFileSync(file, cwds.map((cwd,i) => JSON.stringify({
      type: 'user', cwd, sessionId:id, message:{role:'user',content:'scopeword ' + id + i},
    })+'\r\n').join(''));
    return file;
  };
  const script = join(home, 'q.mjs');
  writeFileSync(script, [
    'export default ({fts,sql,resolve})=>({seq:sql("SELECT max(seq) AS n FROM ingest_changes")[0].n,',
    'hits:fts("scopeword").map(h=>({id:h.session,ref:h.stable_ref,raw:resolve(h.stable_ref).toString("hex")}))',
    '.sort((a,b)=>a.raw.localeCompare(b.raw))})',
  ].join('\n'));
  const query = cwd => JSON.parse(execFileSync(process.execPath, [runner, script], {cwd, env}));
  return {home,write,query,env};
}

test('a case alias on the repository volume can claim its own history and reopen the same archive', t => {
  const {home,write,query,env} = fixture(t, repo);
  const actual = join(home,'WorkSpace'), alias = join(home,'workspace'), other = join(home,'external');
  mkdirSync(actual); mkdirSync(other); mkdirSync(join(actual,'src'));
  if (!existsSync(alias) || statSync(actual,{bigint:true}).ino !== statSync(alias,{bigint:true}).ino)
    return t.skip('requires a volume with case aliases');
  const ownerLink = join(home,'owner');
  symlinkSync(other,ownerLink,'dir');
  symlinkSync(other,join(actual,'outside'),'dir');
  write('foreign',[other]);
  write('retarget',[ownerLink]);
  const valid = write('valid',[alias,join(alias,'src')]);
  write('escape',[alias,join(alias,'outside')]);
  write('missingescape',[alias,join(alias,'outside','gone')]);
  const first = query(actual);
  const lines = readFileSync(valid,'utf8').match(/[^\n]*\n/g);
  assert.deepEqual(first.hits.map(h=>h.raw).sort(), lines.map(s=>Buffer.from(s).toString('hex')).sort());
  assert.deepEqual(query(alias), first);
  rmSync(ownerLink); symlinkSync(alias,ownerLink,'dir');
  const after = query(actual);
  assert.deepEqual(after.hits.filter(h=>h.id==='valid'), first.hits);
  assert.deepEqual(after.hits.map(h=>h.id).sort(), ['retarget','valid','valid']);
  assert.deepEqual(query(alias), after);
  assert.equal(readdirSync(join(env.OBELISK_DATA_HOME,'projects')).length,1);
});

test('case-distinct directories on a sensitive volume keep separate archives and evidence', t => {
  const {home,write,query,env} = fixture(t, tmpdir());
  const a = join(home,'Repo'), b = join(home,'repo');
  mkdirSync(a);
  if (existsSync(b)) return t.skip('requires a case-sensitive volume');
  mkdirSync(b);
  assert.notEqual(statSync(a,{bigint:true}).ino,statSync(b,{bigint:true}).ino);
  for (const [id,cwd] of [['upper',a],['lower',b]]) write(id,[cwd]);
  const upper=query(a), lower=query(b);
  assert.deepEqual(upper.hits.map(h=>h.id),['upper']);
  assert.deepEqual(lower.hits.map(h=>h.id),['lower']);
  assert.deepEqual(query(a),upper);
  assert.deepEqual(query(b),lower);
  assert.equal(readdirSync(join(env.OBELISK_DATA_HOME,'projects')).length,2);
});

test('new workspace discovery skips broken, unreadable and locked neighbors', t => {
  const {home, query, env, write} = fixture(t, tmpdir());
  const archives = join(env.OBELISK_DATA_HOME, 'projects');
  const file = cwd => join(archives, createHash('sha256').update(cwd).digest('hex'), 'history.sqlite');
  const newSpace = name => {
    const cwd = join(home, name);
    mkdirSync(cwd);
    return cwd;
  };
  const damaged = newSpace('damaged'), denied = newSpace('denied'), healthy = newSpace('healthy');
  for (const space of [damaged, denied, healthy]) query(space);
  const locked = [0,1,2].map(i => newSpace('locked' + i));
  for (const space of locked) query(space);
  writeFileSync(file(damaged), 'this is not a sqlite file');
  assert.deepEqual(query(newSpace('after-corruption')).hits, []);
  const connections = [];
  try {
    for (const space of locked) {
      const lock = new DatabaseSync(file(space));
      lock.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
      connections.push(lock);
    }
    chmodSync(file(denied), 0);
    const cwd = newSpace('new');
    write('mine', [cwd]);
    // Three 5-second waits would exhaust this deadline. Discovering neighbors must not wait.
    const result = spawnSync(process.execPath, [runner, join(home,'q.mjs')], {cwd, env, timeout:12_000, encoding:'utf8'});
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).hits.map(h=>h.id), ['mine']);
    assert.deepEqual(query(healthy).hits, []);
    const broken = spawnSync(process.execPath, [runner, join(home,'q.mjs')], {cwd:damaged, env, encoding:'utf8'});
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /file is not a database/i);
    if (process.getuid?.() > 0) {
      const unreadable = spawnSync(process.execPath, [runner, join(home,'q.mjs')], {cwd:denied, env, encoding:'utf8'});
      assert.equal(unreadable.status, 1);
      assert.match(unreadable.stderr, /unable to open|permission denied/i);
    }
  } finally {
    for (const db of connections) db.close();
    chmodSync(file(denied), 0o600);
  }
});

test('binding discovery passes a damaged candidate to recover a readable legacy alias', t => {
  const {home, query, env, write} = fixture(t, repo);
  const canonical = join(home, 'WorkSpace'), legacy = join(home, 'workspace');
  mkdirSync(canonical);
  if (!existsSync(legacy) || statSync(canonical,{bigint:true}).ino !== statSync(legacy,{bigint:true}).ino)
    return t.skip('requires a volume with case aliases');

  const projects = join(env.OBELISK_DATA_HOME, 'projects');
  const key = createHash('sha256').update(legacy).digest('hex');
  const archive = join(projects, key);
  mkdirSync(archive, {recursive:true});
  const db = new DatabaseSync(join(archive, 'history.sqlite'));
  try {
    db.exec('CREATE TABLE archive_space(singleton INTEGER PRIMARY KEY,workspace TEXT NOT NULL)');
    db.prepare('INSERT INTO archive_space VALUES(1,?)').run(legacy);
  } finally {
    db.close();
  }
  const source = write('legacy', [legacy]);
  const saved = query(legacy);
  assert.deepEqual(saved.hits.map(h=>h.id), ['legacy']);
  rmSync(source);
  const firstKey = '0'.repeat(64);
  mkdirSync(join(projects, firstKey));
  writeFileSync(join(projects, firstKey, 'history.sqlite'), 'invalid database');
  assert.deepEqual(query(canonical), saved);
  assert.deepEqual(readdirSync(projects).sort(), [firstKey, key]);
});

test('a first lookup while an unknown legacy alias is locked retries after unlock', t => {
  const {home, query, env, write} = fixture(t, repo);
  const actual = join(home, 'MixedCase'), legacy = join(home, 'mIXEDcASE');
  mkdirSync(actual);
  if (!existsSync(legacy) || statSync(actual,{bigint:true}).ino !== statSync(legacy,{bigint:true}).ino)
    return t.skip('requires a volume with case aliases');
  const archive = cwd => join(env.OBELISK_DATA_HOME, 'projects', createHash('sha256').update(cwd).digest('hex'));
  mkdirSync(archive(legacy), {recursive:true});
  const original = join(archive(legacy), 'history.sqlite');
  const seed = new DatabaseSync(original);
  try {
    seed.exec('CREATE TABLE archive_space(singleton INTEGER PRIMARY KEY,workspace TEXT NOT NULL)');
    seed.prepare('INSERT INTO archive_space VALUES(1,?)').run(legacy);
  } finally {
    seed.close();
  }
  const source = write('archived', [legacy]);
  const before = query(legacy);
  assert.deepEqual(before.hits.map(h=>h.id), ['archived']);
  rmSync(source);
  const lock = new DatabaseSync(original);
  try {
    lock.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    const first = spawnSync(process.execPath, [runner, join(home,'q.mjs')], {cwd:actual,env,encoding:'utf8'});
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout).hits, []);
  } finally {
    lock.close();
  }
  assert.deepEqual(query(actual), before);
  assert.deepEqual(query(actual), before);
  assert.deepEqual(query(legacy), before);

  // After discovery the same archive is a known target; its errors must surface.
  writeFileSync(original, 'corrupt selected archive');
  const broken = spawnSync(process.execPath, [runner, join(home,'q.mjs')], {cwd:actual,env,encoding:'utf8'});
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /file is not a database/i);
});

test('an exact pre-existing key still selects its own archive even when it contains no records', t => {
  const {home, query, env, write} = fixture(t, repo);
  const actual = join(home,'MixedCase'), legacy = join(home,'mIXEDcASE');
  mkdirSync(actual);
  if (!existsSync(legacy) || statSync(actual,{bigint:true}).ino !== statSync(legacy,{bigint:true}).ino)
    return t.skip('requires a volume with case aliases');
  assert.deepEqual(query(actual).hits, []);
  const dir = join(env.OBELISK_DATA_HOME,'projects',createHash('sha256').update(legacy).digest('hex'));
  mkdirSync(dir);
  const db = new DatabaseSync(join(dir,'history.sqlite'));
  try {
    db.exec('CREATE TABLE archive_space(singleton INTEGER PRIMARY KEY,workspace TEXT NOT NULL)');
    db.prepare('INSERT INTO archive_space VALUES(1,?)').run(legacy);
  } finally {
    db.close();
  }
  const source = write('historic', [legacy]);
  const saved = query(legacy);
  rmSync(source);
  assert.deepEqual(saved.hits.map(h=>h.id), ['historic']);
  assert.deepEqual(query(actual).hits, []);
  assert.deepEqual(query(legacy), saved);
  const canonicalSource = write('canonical', [actual]);
  const other = query(actual);
  rmSync(canonicalSource);
  assert.deepEqual(other.hits.map(h=>h.id), ['canonical']);
  assert.deepEqual(query(legacy), saved);
  assert.deepEqual(query(actual), other);
});
