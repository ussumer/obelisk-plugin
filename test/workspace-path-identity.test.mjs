import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
