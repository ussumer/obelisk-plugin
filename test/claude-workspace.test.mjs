import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));

test('Claude subagents inherit only from their own project transcript in default Skill queries', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'claude-subagent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const a = join(home, 'work-a'), b = join(home, 'work-b');
  for (const dir of [a, b]) mkdirSync(dir);
  const env = { ...process.env, OBELISK_DATA_HOME: join(home, 'index') };
  for (const source of ['CLAUDE', 'PENGUIN', 'CODEX', 'DSH']) {
    env['OBELISK_' + source + '_ROOT'] = join(home, source);
  }
  function put(path, word, cwd, sessionId = 'same') {
    const file = join(env.OBELISK_CLAUDE_ROOT, path);
    mkdirSync(dirname(file), { recursive: true });
    const raw = Buffer.from(JSON.stringify({ type: 'user', sessionId, cwd, message: { content: word + ' 中文' } }) + '\r\n');
    writeFileSync(file, raw);
    return raw;
  }
  const script = join(home, 'query.mjs');
  const words = ['parenta', 'parentb', 'childa', 'childb', 'conflict', 'ancestor', 'selfowned', 'badparent'];
  writeFileSync(script, 'export default ({fts,sql,resolve}) => ({' +
    'watermark:sql("SELECT max(seq) AS n FROM ingest_changes")[0].n,' +
    'hits:' + JSON.stringify(words) + '.map(word=>fts(word).map(({session,project_path,stable_ref})=>' +
    '({session,project_path,stable_ref,bytes:resolve(stable_ref).toString("hex")})))})');
  const query = (cwd) => JSON.parse(execFileSync(process.execPath, [runner, script], { cwd, env }));
  const counts = (snapshot) => snapshot.hits.map(hits => hits.length);

  const child = 'same/subagents/agent-one.jsonl';
  const rawA = put('project-a/' + child, 'childa');
  const rawB = put('project-b/' + child, 'childb');
  put('project-b/same.jsonl', 'parentb', b);
  put('project-b/same/subagents/agent-conflict.jsonl', 'conflict', a);
  // Plant valid decoys for either a broad ancestor match or a blind two-directory ascent.
  put('project-a.jsonl', 'decoy', a, 'decoy-root');
  put('project-a/subagents.jsonl', 'decoy', a, 'decoy-nested');
  put('project-a/subagents/nested/agent-other.jsonl', 'ancestor');
  put('independent/solo/subagents/agent-own.jsonl', 'selfowned', a, 'solo');
  put('broken/mixed.jsonl', 'mixed', a, 'mixed');
  const mixed = join(env.OBELISK_CLAUDE_ROOT, 'broken/mixed.jsonl');
  appendFileSync(mixed, JSON.stringify({type:'user', sessionId:'mixed', cwd:b}) + '\n');
  put('broken/mixed/subagents/agent-one.jsonl', 'badparent', undefined, 'mixed');
  assert.deepEqual(counts(query(a)), [0,0,0,0,0,0,1,0]);
  const beforeB = query(b);
  assert.deepEqual(counts(beforeB), [0,1,0,1,0,0,0,0]);

  put('project-a/same.jsonl', 'parenta', a);
  const afterA = query(a), afterB = query(b);
  assert.deepEqual(counts(afterA), [1,0,1,0,0,0,1,0]);
  assert.deepEqual(afterB, beforeB);
  for (const [snapshot, index, raw, workspace] of [[afterA, 2, rawA, a], [afterB, 3, rawB, b]]) {
    const [hit] = snapshot.hits[index];
    assert.equal(hit.session, 'same/agent-one');
    assert.equal(hit.project_path, workspace);
    assert.deepEqual(Buffer.from(hit.bytes, 'hex'), raw);
    assert.deepEqual(query(workspace), snapshot);
  }
});
