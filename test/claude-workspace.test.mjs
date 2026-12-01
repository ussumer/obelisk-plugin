import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const workflow = 'same/subagents/workflows/';
  for (const run of ['one', 'two'])
    put('project-a/' + workflow + run + '/agent-one.jsonl', 'workflowa');
  put('project-b/' + workflow + 'one/agent-one.jsonl', 'workflowb');
  // A similarly named ancestor with an extra level cannot confer ownership.
  put('project-a/' + workflow + 'one/extra/agent-one.jsonl', 'wronglayout');
  writeFileSync(script, `export default ({fts,sql,resolve}) => ({
    seq:sql('SELECT max(seq) AS n FROM ingest_changes')[0].n,
    hits:fts('workflowa OR workflowb OR wronglayout').map(h => ({
      ref:h.stable_ref, raw:resolve(h.stable_ref).toString('hex'),
      segment:sql('SELECT segment FROM records WHERE stable_ref=?',h.stable_ref)[0].segment
    })).sort((x,y)=>x.segment.localeCompare(y.segment))
  })`);
  for (const [project, cwd, word, runs] of [
    ['project-a',a,'workflowa',['one','two']], ['project-b',b,'workflowb',['one']],
  ]) {
    const snapshot = query(cwd);
    assert.deepEqual(snapshot.hits.map(h=>h.segment), runs.map(run=>project+'/'+workflow+run+'/agent-one.jsonl'));
    assert.equal(new Set(snapshot.hits.map(h=>h.ref)).size, runs.length);
    for (const hit of snapshot.hits) {
      assert.deepEqual(Buffer.from(hit.raw, 'hex'), readFileSync(join(env.OBELISK_CLAUDE_ROOT, hit.segment)));
      assert.equal(JSON.parse(Buffer.from(hit.raw, 'hex')).message.content,word+' 中文');
    }
    assert.deepEqual(query(cwd), snapshot);
  }
});

for (const layout of ['subagents', 'subagents/workflows/run']) {
  test('late Claude parent behind existing cursor: ' + layout, (t) => {
    const home = mkdtempSync(join(tmpdir(), 'claude-late-parent-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const a = join(home, 'a');
    const b = join(home, 'b');
    for (const dir of [a, b]) mkdirSync(dir);
    const env = { ...process.env, OBELISK_DATA_HOME: join(home, 'hot') };
    for (const source of ['CLAUDE', 'PENGUIN', 'CODEX', 'DSH'])
      env['OBELISK_' + source + '_ROOT'] = join(home, source);
    const root = join(env.OBELISK_CLAUDE_ROOT, 'project');
    const segment = 'project/other/' + layout + '/agent-two.jsonl';
    const child = join(env.OBELISK_CLAUDE_ROOT, segment);
    mkdirSync(dirname(child), { recursive: true });
    function line(sessionId, text, cwd) {
      return Buffer.from(JSON.stringify({ type: 'user', sessionId, cwd, message: { content: text } }) + '\r\n');
    }
    const script = join(home, 'query.mjs');
    function query(cwd, saved = null, index = env.OBELISK_DATA_HOME) {
      writeFileSync(script, [
        'export default ({fts,sql,resolve}) => {',
        'const ref = ' + JSON.stringify(saved) + ';',
        'return {ref:fts("selfowned")[0]?.stable_ref, saved:ref && resolve(ref).toString("hex"),',
        'conflict:fts("afterconflict").length, normal:fts("normalappend").map(h=>resolve(h.stable_ref).toString("hex")),',
        'cursor:sql("SELECT byte_end FROM file_offsets WHERE source=? AND segment=?", "claude",' +
          JSON.stringify(segment) + ')[0]?.byte_end,',
        'watermark:sql("SELECT max(seq) AS n FROM ingest_changes")[0].n}; }',
      ].join('\n'));
      return JSON.parse(execFileSync(process.execPath, [runner, script], {
        cwd, env: { ...env, OBELISK_DATA_HOME: index },
      }));
    }
    const original = line('other', 'selfowned 中文', a);
    writeFileSync(child, original);
    const before = query(a);
    assert.ok(before.ref);
    assert.equal(before.cursor, original.length);
    writeFileSync(join(root, 'other.jsonl'), line('other', 'parentb', b));
    appendFileSync(child, line('other', 'afterconflict'));
    assert.equal(query(a, null, join(home, 'cold')).conflict, 0);
    const expected = { ...before, saved: original.toString('hex') };
    assert.deepEqual(query(a, before.ref), expected);
    assert.deepEqual(query(a, before.ref), expected);
    const foreign = query(b);
    assert.equal(foreign.conflict, 0);
    assert.equal(foreign.cursor, undefined);
    assert.deepEqual(query(b), foreign);

    const normal = join(root, 'local/' + layout + '/agent-one.jsonl');
    mkdirSync(dirname(normal), { recursive: true });
    writeFileSync(join(root, 'local.jsonl'), line('local', 'parenta', a));
    writeFileSync(normal, line('local', 'normalstart'));
    const initial = query(a, before.ref);
    const raw = line('local', 'normalappend 中文');
    appendFileSync(normal, raw);
    const after = query(a, before.ref);
    assert.deepEqual(after.normal, [raw.toString('hex')]);
    assert.ok(after.watermark > initial.watermark);
    assert.equal(after.cursor, before.cursor);
    assert.equal(after.conflict, 0);
    assert.equal(after.saved, expected.saved);
    assert.deepEqual(query(a, before.ref), after);
  });
}
