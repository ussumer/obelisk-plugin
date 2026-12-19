import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  copyFileSync,
  chmodSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { graphQueries } from '../skills/history-research/scripts/graph/queries.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const runner = process.env.M4_INSTALLED_RUNNER ?? join(root, 'skills/history-research/scripts/query.mjs');
const example = join(root, 'test/support/graph/downstream.mjs');
const { graphMain } = await import(pathToFileURL(join(dirname(runner), 'graph/cli.js')));
const line = (row) => JSON.stringify(row) + '\r\n';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'skill-graph-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'workspace');
  mkdirSync(cwd);
  const env = { ...process.env, OBELISK_DATA_HOME: join(dir, 'data') };
  for (const src of ['CLAUDE', 'PENGUIN', 'CODEX', 'DSH']) {
    env['OBELISK_' + src + '_ROOT'] = join(dir, src);
    mkdirSync(join(dir, src));
  }
  const q = join(dir, 'query.mjs');
  const run = (opts, script, params = []) =>
    JSON.parse(
      execFileSync(process.execPath, [runner, ...opts, script, '--', ...params], {
        cwd,
        env,
        stdio: 'pipe',
        timeout: 30000,
      }),
    );
  const query = (opts, body) => {
    writeFileSync(q, 'export default ' + body);
    return run(opts, q);
  };
  return { dir, cwd, env, q, query, run };
}
test('paired M0 queries paginate, traverse, resolve and fall back within the selected archive', async (t) => {
  const { dir, run, query } = fixture(t);
  execFileSync('tar', [
    'xzf',
    join(root, 'test/fixtures/graph/baseline-evidence.tar.gz'),
    '-C',
    dir,
    'summary.json',
    'frozen/11/A/history.sqlite',
    'frozen/12/A/history.sqlite',
    'frozen/11/B/history.sqlite',
  ]);
  const phase = join(dir, 'phase');
  execFileSync(process.execPath, [join(root, 'test/support/graph/prepare.mjs'), runner, dir, '11', phase], {
    stdio: 'pipe',
  });
  const flags = ['--snapshot', phase],
    report = run(flags, example);
  assert.equal(report.mode, 'graph');
  assert.equal(report.phase, '11');
  assert.equal(report.context.length, 3);
  assert.ok(report.context.every((x) => x.raw.endsWith('\r\n')));
  const installed = run(flags, join(dirname(runner), '../examples/downstream.mjs'), ['archive format']);
  assert.equal(installed.mode, 'graph');
  assert.deepEqual([...new Set(installed.context.flatMap((r) => r.roles))].sort(), [
    'current',
    'dependent',
    'depends_on',
    'prior',
    'replaces',
  ]);
  assert.deepEqual(installed.context.map((r) => r.ref).sort(), report.context.map((r) => r.ref).sort());
  assert.ok(installed.context.every((r) => r.raw.endsWith('\r\n')));
  assert.equal(report.calls[0].tool, 'searchGraph');
  const overview = query(flags, '({graph:g})=>g.graphOverview()');
  assert.equal(overview.processed, overview.head);
  assert.ok(overview.coverageGaps.some((c) => c.source === 'claude'));
  const pages = query(
    flags,
    "({graph:g})=>{const a=g.claimHistory('archive format',{limit:1}).versions;const b=g.claimHistory('archive format',{limit:1,cursors:{versions:a.nextCursor}}).versions;const e=g.graphSql('select id from entity where name=?','Local replay')[0];return [a,b,g.linkedMemories(e.id,{type:'depends_on'}),g.claimHistory('archive format',{before:'2026-11-01'}),g.graphOverview({after:'2026-12-01'}).topics]}",
  );
  const top = query(flags, '({graph:g})=>g.graphOverview({limit:1}).topics');
  assert.equal(top.items.length, 1);
  assert.ok(top.truncated);
  assert.ok(top.nextCursor);
  const second = query(
    flags,
    '({graph:g})=>g.graphOverview({limit:1,cursors:{topics:' + JSON.stringify(top.nextCursor) + '}}).topics',
  );
  assert.notEqual(top.items[0].id, second.items[0].id);
  assert.equal(top.items[0].count, Math.max(...overview.topics.items.map((t) => t.count)));
  assert.throws(() => query(flags, '({graph:g})=>g.graphOverview({cursor:"x"})'), /individual overview/);
  const coverage = query(
    flags,
    `({graph:g,resolve})=>{
    const history=g.claimHistory('archive format',{sessions:true});
    const refs=history.sessions.items.map(s=>s.witness);
    const opened=()=>g.graphOverview().topics.items.find(t=>t.topic==='archive format').readSessions;
    const page=g.graphOverview({limit:1}).topics;
    const before=opened(); resolve(refs[0]); resolve(refs[0]);
    if (!g.graphOverview({limit:1,cursors:{topics:page.nextCursor}}).topics.items.length) throw Error('missing page');
    const seen=g.graphOverview({bucket:'week',readRefs:refs.concat(refs)});
    return [history,seen.topics.items.find(t=>t.topic==='archive format'),seen.timeline,before,opened()];
  }`,
  );
  assert.deepEqual(coverage.slice(3), [0, 1]);
  assert.equal(coverage[1].sessions, coverage[0].sessions.items.length);
  assert.equal(coverage[1].readSessions, coverage[1].sessions);
  assert.equal(coverage[1].readEvidence, coverage[1].sessions);
  assert.ok(coverage[2].items.every((r) => /^\d{4}-W\d\d$/.test(r.bucket)));
  assert.ok(coverage[0].versions.items.some((v) => v.state === 'superseded'));
  assert.ok(coverage[0].versions.items.some((v) => v.state === 'active'));
  assert.ok(pages[3].versions.items.every((v) => v.state !== 'superseded'));
  const hits = query(
    flags,
    `({graph:g}) => {
    const search = (q,kind) => g.searchGraph(q,{kind}).items;
    const c=g.graphSql("select * from claim_version where topic='archive format' order by id")[0];
    return [search(c.topic,'claim'), search(c.subject,'claim'), search(c.statement,'claim'),
      search('Where is the Local replay?', 'entity'), g.searchGraph('   ').items, c.id];
  }`,
  );
  for (const matches of hits.slice(0, 3))
    assert.ok(matches.some((h) => h.id === hits[5] && h.topicId === 'topic:archive format'));
  assert.ok(hits[3].some((h) => h.subject === 'Local replay' && h.topic === null));
  assert.deepEqual(hits[4], []);
  assert.ok(pages[0].truncated);
  assert.notEqual(pages[0].items[0].id, pages[1].items[0].id);
  assert.equal(pages[2].edges.items[0].family, 'RELATES_TO');
  assert.ok(pages[3].versions.items.every((x) => x.event_time < '2026-11-01'));
  assert.deepEqual(pages[4].items, []);
  assert.throws(
    () =>
      query(
        flags,
        "({graph:g})=>g.claimHistory('archive format',{after:'2026-12-01',cursors:{versions:" +
          JSON.stringify(pages[0].nextCursor) +
          '}})',
      ),
    /cursor/,
  );
  const db = new DatabaseSync(join(phase, 'history.sqlite'), { readOnly: true });
  const known = new Set(
    db
      .prepare('select stable_ref from records')
      .all()
      .map((x) => x.stable_ref),
  );
  db.close();
  const excluded = [];
  for (const folder of ['12/A', '11/B']) {
    const f = new DatabaseSync(join(dir, 'frozen', folder, 'history.sqlite'), { readOnly: true });
    excluded.push(
      ...f
        .prepare('select stable_ref from records')
        .all()
        .map((r) => r.stable_ref)
        .filter((r) => !known.has(r)),
    );
    f.close();
  }
  const isolation =
    "({resolve,fts,graph})=>({foreign:fts('canary OR verification').length,blocked:" +
    JSON.stringify(excluded) +
    ".every(ref=>{try{resolve(ref);return false}catch{return true}}),graph:graph?.graphSql('select count(*) AS n from evidence where stable_ref=?'," +
    JSON.stringify(excluded[0]) +
    ')[0].n??null})';
  assert.deepEqual(query(flags, isolation), { foreign: 0, blocked: true, graph: 0 });
  const gfile = join(phase, 'graph.sqlite');
  const permission =
    "({graph,graphStatus})=>({allowed:process.permission.has('fs.read'," +
    JSON.stringify(gfile) +
    '),reason:graphStatus.reason,graph:!!graph})';
  assert.equal(query(flags, permission).allowed, true);
  rmSync(gfile);
  assert.deepEqual(query(flags, permission), { allowed: false, reason: 'missing_graph', graph: false });
  const fallback = run(flags, example);
  assert.equal(fallback.mode, 'raw');
  assert.equal(fallback.reason, 'missing_graph');
  assert.deepEqual(query(flags, isolation), { foreign: 0, blocked: true, graph: null });
  writeFileSync(gfile, 'damaged');
  assert.equal(query(flags, permission).allowed, false);
  assert.deepEqual(query(flags, isolation), { foreign: 0, blocked: true, graph: null });
  const raw = join(phase, 'history.sqlite');
  chmodSync(raw, 0o600);
  appendFileSync(raw, 'changed');
  assert.throws(() => run(flags, example), /digest/);
});

test('a directional two-hop route preserves its intermediate ID, cap and exact relation witnesses', async (t) => {
  const { dir, query } = fixture(t),
    history = join(dir, 'history.sqlite'),
    graph = join(dir, 'graph.sqlite');
  execFileSync('tar', ['xzf', join(root, 'test/fixtures/graph/v5-frozen.tar.gz'), '-C', dir]);
  copyFileSync(join(dir, 'phase/history.sqlite'), history);
  const flags = ['--snapshot', join(dir, 'phase')];
  const data = query(
    flags,
    "({graph:g,resolve})=>{const rows=g.graphSql('select id,subject from claim_version where stance=?','prerequisite_state');const id=s=>rows.find(r=>r.subject===s).id;const walk=(a,b,h,d)=>g.linkedMemories(id(a),{target:id(b),hops:h,direction:d,type:'depends_on'});const f=walk('Checking','all-libctf',2,'out');const evidence=f.edges.items.map(e=>g.drillDown(e.id).evidence.items.every(s=>{const doc=JSON.parse(resolve(s.stable_ref));const field=s.path.reduce((v,k)=>v[k],doc);return field.slice(s.start,s.end)===s.excerpt}));return [f,walk('all-libctf','Checking',2,'in'),walk('Checking','all-libctf',1,'out'),walk('all-libctf','Checking',2,'out'),evidence]}",
  );
  for (const found of data.slice(0, 2)) {
    assert.equal(found.reachable, true);
    assert.equal(found.edges.items.length, 2);
    assert.equal(found.bridges[0].label, 'all-ld');
  }
  assert.equal(data[2].reachable, false);
  assert.equal(data[2].boundaries.hops, true);
  assert.equal(data[3].reachable, false);
  assert.deepEqual(data[4], [true, true]);
  const rights = query(
    flags,
    "({graph:g,sql})=>{const blocked=f=>{try{f();return false}catch{return true}};return [blocked(()=>g.graphSql('CREATE TABLE extra(id)')),blocked(()=>g.graphSql('ATTACH DATABASE ? AS neighbor',':memory:')),blocked(()=>sql('DELETE FROM records')),process.permission.has('fs.read'," +
      JSON.stringify(join(dir, 'neighbor.sqlite')) +
      ')]}',
  );
  assert.deepEqual(rights, [true, true, true, false]);
  copyFileSync(join(dir, 'phase/graph.sqlite'), graph);
  chmodSync(graph, 0o600);
  const db = new DatabaseSync(graph);
  db.prepare('UPDATE graph_state SET archive_generation=?').run('different');
  db.close();
  const fallback = query(
    ['--graph', history],
    "({graph:g,graphStatus,fts})=>[g===null,graphStatus.reason,fts('Checking').length,process.permission.has('fs.read'," +
      JSON.stringify(graph) +
      ')]',
  );
  assert.deepEqual(fallback, [true, 'graph_binding_mismatch', 1, false]);
  rmSync(graph);
  const bad = new DatabaseSync(graph);
  bad.exec('CREATE TABLE unrelated(id)');
  bad.close();
  assert.deepEqual(
    query(
      ['--graph', history],
      "({graph,graphStatus,fts})=>[graph,graphStatus.reason,fts('Checking').length]",
    ),
    [null, 'schema_incompatible', 1],
  );
});

test('Chinese fragments survive unicode61 token boundaries in the installed Skill and CLI', (t) => {
  const { cwd, env, run, query } = fixture(t);
  const decision = '我们把数据库换成了本地文件，因为部署时不能依赖外部服务。';
  writeFileSync(join(env.OBELISK_PENGUIN_ROOT, 'han.jsonl'),
    line({ type: 'session_meta', payload: { session_id: 'han', workspace: cwd } }) +
    [decision, '参见数据库备份。'].map(text =>
      line({ type: 'model_msg', payload: { type: 'message', role: 'user', text } })).join(''));
  const example = join(dirname(runner), '../examples/research.mjs');
  for (const question of ['数据库', '为什么把数据库换成了本地文件？']) {
    const report = run([], example, [question]);
    assert.ok(report.evidence.some(row => row.text === decision));
  }
  const result = query([], String(({ fts }) => [
    fts(['数据库', '本地文件', '数据库'], { limit: 1 })[0].excerpt,
    fts(['数据库'], { projectPath: '/another' }),
    fts(['数据库'], { limit: 0 }),
    fts('"数据库"'),
  ]));
  assert.deepEqual(result, [decision, [], [], []]);
  const history = join(env.OBELISK_DATA_HOME, 'projects', createHash('sha256').update(cwd).digest('hex'), 'history.sqlite');
  const hits = JSON.parse(execFileSync(process.execPath, [join(root, 'trace.mjs'), 'search', history, '数据库']));
  assert.equal(hits.length, 2);
});

// Exercise the installed example against a real published graph. Only the
// extraction proposals are controlled. Both readers still use native FTS.
async function researchFixture(t, rows) {
  const { cwd, env, query, run } = fixture(t);
  const file = join(env.OBELISK_PENGUIN_ROOT, 'chain.jsonl');
  writeFileSync(file, line({ type: 'session_meta', payload: { session_id: 'chain', workspace: cwd } }));
  for (const [index, [, , text, opts]] of rows.entries())
    appendFileSync(
      file,
      line({
        type: 'model_msg',
        timestamp: new Date(Date.UTC(2026, 0, 1, 1, index)).toISOString(),
        payload: { type: 'message', role: opts?.role ?? 'user', text },
      }),
    );
  query([], "({sql})=>sql('select count(*) from records')");
  const history = join(
    env.OBELISK_DATA_HOME,
    'projects',
    createHash('sha256').update(cwd).digest('hex'),
    'history.sqlite',
  );
  const graph = join(dirname(history), 'graph.sqlite');
  const adapter = {
    recipe: 'query-paths',
    async run(p) {
      const claims = [],
        entities = [],
        dependencies = [];
      for (const u of p.evidence) {
        const pos = rows.findIndex(([, , text]) => text === u.text);
        assert.notEqual(pos, -1, u.text);
        const [anchor, topic, quote, opts = {}] = rows[pos];
        const id = 'c' + pos;
        claims.push({
          id,
          e: u.e,
          anchor,
          topic,
          quote,
          condition: opts.condition ?? null,
          authority: 'attributed_report',
          stance: 'reported',
        });
        if (opts.mention) entities.push({ id: 'n' + pos, e: u.e, name: opts.mention });
        if (opts.needs !== undefined)
          dependencies.push({ from: id, to: 'c' + opts.needs, type: 'depends_on', e: u.e, quote });
      }
      return {
        model: 'fixture',
        usage: {},
        raw: JSON.stringify({ claims, entities, dependencies, relations: [] }),
      };
    },
  };
  await graphMain('update', ['--history', history, '--graph', graph, '--max-calls', '10'], adapter);
  const script = join(dirname(runner), '../examples/research.mjs');
  const verify = () =>
    query(
      ['--graph', history],
      "({graph:g})=>[g.graphOverview().extractionGapCount,g.graphSql('SELECT count(*) AS n FROM graph_relation')[0].n]",
    );
  const before = verify();
  assert.deepEqual(before, [0, rows.filter((r) => r[3]?.needs !== undefined).length]);
  return (question, intent = 'auto') => {
    const result = run(['--graph', history], script, [question, intent]);
    assert.deepEqual(verify(), before);
    return result;
  };
}

test('research: Chinese questions recover graph evidence without narrowing the raw search', async (t) => {
  const decision = '我们把数据库换成了本地文件。';
  const reason = '部署环境不能依赖外部服务。';
  const search = await researchFixture(t, [
    ['存储方案', '架构', decision, { needs: 1 }],
    ['部署环境', '约束', reason],
    ['文件路径', '导出', '请选择文件路径。'],
  ]);
  const answer = search('为什么把数据库换成了本地文件？');
  assert.equal(answer.rawLimit, 40);
  assert.ok(answer.evidence.some((r) => r.text === decision && r.link === 'claim'));
  assert.ok(answer.evidence.some((r) => r.text === reason && r.link === 'depends_on'));
  assert.ok(!answer.evidence.some((r) => r.text === '请选择文件路径。' && r.link));
});

test('research: follow missing mentions, preserve both versions, reject partial names and break cycles', async (t) => {
  const search = await researchFixture(t, [
    [
      'OrbitRelease',
      'bundle',
      'OrbitRelease uses Copper Yard and Skylark without Missing.',
      { mention: 'Copper Yard' },
    ],
    ['Copper Yard', 'line', 'Copper Yard relies on violet ferry.'],
    ['violet ferry', 'departure', 'The violet ferry leaves Old Pier.'],
    ['Old Pier', 'dock', 'Old Pier is staffed by Station Omega.'],
    ['Station Omega', 'code', 'Station Omega used code Birch.'],
    ['Station Omega', 'code', 'Station Omega now uses code Iris.'],
    ['Station Omega', 'link', 'Station Omega sends reports to OrbitRelease.'],
    ['Sky', 'code', 'Sky uses code FalsePrefix.'],
    ['lark', 'code', 'lark uses code FalseSuffix.'],
    ['Missing', 'label', 'No name here.'],
  ]);
  const result = search('OrbitRelease');
  assert.equal(result.reason, 'focused');
  assert.equal(result.graphTruncated, false);
  const linked = result.evidence.filter((r) => r.link);
  assert.ok(linked.some((r) => r.link === 'mention' && r.text.startsWith('Copper Yard')));
  assert.ok(linked.some((r) => r.link === 'subject_candidate' && r.text.includes('Old Pier')));
  for (const value of ['Birch', 'Iris']) assert.ok(linked.some((r) => r.text.includes(value)));
  assert.ok(!linked.some((r) => r.text.includes('False') || r.text.includes('No name')));
  assert.equal(new Set(result.evidence.map((r) => r.ref)).size, result.evidence.length);
});

test('research: a truncated keyword-only seed search cannot shrink the raw evidence budget', async (t) => {
  const search = await researchFixture(t, Array.from({ length: 6 }, (_, i) =>
    ['Beacon' + i, 'rollout', 'Beacon' + i + ' uses Lighthouse.']));
  const result = search('Lighthouse');
  assert.equal(result.searchTruncated, true);
  assert.equal(result.reason, 'incomplete_search');
  assert.equal(result.rawLimit, 40);
  assert.equal(result.evidence.length, 6);
});

test('research: truncated depth and high fanout preserve both full raw passes', async (t) => {
  const search = await researchFixture(t, [
    ['Trailroot', 'map', 'Trailroot goes to Alder.'],
    ['Alder', 'path', 'Alder points to Silver.'],
    ['Silver', 'path', 'Silver meets Indigo.'],
    ['Indigo', 'path', 'Indigo continues to Russet.'],
    ['Russet', 'path', 'Russet ends at Castle.'],
    ['Castle', 'hours', 'Castle opens late.'],
    ['Wideanchor', 'map', 'Wideanchor uses Wharf.'],
    ...Array.from({ length: 26 }, (_, i) => ['Wharf', 'slots', 'Wharf reservation ' + i + '.']),
  ]);
  for (const q of ['Trailroot', 'Wideanchor']) {
    const result = search(q);
    assert.equal(result.reason, 'incomplete_links', q);
    assert.equal(result.graphTruncated, true);
    assert.equal(result.rawLimit, 40);
  }
});

test('research: follow a change of prerequisite name through a second conditional version', async (t) => {
  const search = await researchFixture(t, [
    ['Amber', 'engine', 'Amber runs here.'],
    ['Northdock', 'driver', 'Northdock uses that engine.', { condition: 'during Amber', needs: 0 }],
    ['Northdock', 'driver', 'Northdock was installed.'],
    ['Packaging', 'tool', 'Packaging takes one step.', { condition: 'during Northdock', needs: 2 }],
    ['Citrine', 'engine', 'We migrated to Citrine.'],
    ['Nightfall', 'engine', 'Consider trying Nightfall.', { role: 'assistant' }],
    ['Citrine', 'locale', 'My copy uses a foreign layout.'],
  ]);
  const result = search('Packaging');
  const hints = result.evidence.filter((r) => r.link === 'condition_candidate');
  assert.ok(hints.some((r) => r.text === 'We migrated to Citrine.'));
  assert.ok(result.evidence.some((r) => r.link && r.text === 'Northdock uses that engine.'));
  assert.ok(!hints.some((r) => r.text.includes('Nightfall') || r.text.includes('foreign')));
});

test('one explicit workspace update, condition search, attribution of partial gaps and raw fallback', (t) => {
  const { cwd, env, dir, query, run } = fixture(t);
  const file = join(env.OBELISK_PENGUIN_ROOT, 'native.jsonl');
  writeFileSync(file, line({ type: 'session_meta', payload: { session_id: 'native', workspace: cwd } }));
  const add = (date, text) =>
    appendFileSync(
      file,
      line({
        type: 'model_msg',
        timestamp: date + 'T11:00:00Z',
        payload: { type: 'message', role: 'user', text },
      }),
    );
  add('2026-10-01', 'For the export format, choose Nook.');
  for (let i = 0; i < 11; i++) add('2026-10-01', 'Export format checklist ' + i);
  add('2026-11-15', 'Our adapter was changed yesterday.');
  const stub = join(dir, 'model.mjs');
  writeFileSync(
    stub,
    `globalThis.fetch=async (_,opts)=>{
    const p=JSON.parse(JSON.parse(opts.body).messages[1].content);
    const claims=p.evidence.map((u,i)=>{
      const main=u.text.startsWith('For the');
      return {id:'c'+i,e:u.e,quote:main?'choose Nook.':u.text,anchor:main?'export format':'change',
        topic:main?'format':'notes',authority:'user_decision',stance:'adopted',
        condition:main?'if adapter changes':null};
    });
    const broken=claims[0]?.condition?[{id:'n1',e:claims[0].e,name:'name not in source'}]:[];
    const content=JSON.stringify({claims,entities:broken,relations:[],dependencies:[],syntheses:[]});
    return Response.json({model:'fixture',choices:[{finish_reason:'stop',message:{content}}]});
  };`,
  );
  const update = (...params) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', pathToFileURL(stub).href, join(dirname(runner), 'cli.js'), 'graph', 'update', ...params],
        {
          cwd,
          env: {
            ...env,
            OBELISK_EXTRACT_MODEL: 'fixture',
            OBELISK_EXTRACT_BASE_URL: 'http://localhost',
            OBELISK_EXTRACT_KEY: 'offline',
          },
          stdio: 'pipe',
        },
      ),
    );
  assert.throws(() => update(), /max-calls/);
  assert.throws(() => update('--max-calls', '2', '--before', '2026-10-12'), /Invalid --before/);
  const build = update('--max-calls', '2');
  assert.equal(build.calls, 2);
  assert.equal(build.H, build.crystals.H);
  assert.equal(update('--max-calls', '0').calls, 0);
  const item = query(
    ['--graph'],
    `({graph:g})=>{
    const hit=g.searchGraph('Nook').items[0];
    return g.drillDown(hit.id);
  }`,
  );
  assert.ok(item.evidence.items[0].start > 0);
  assert.match(item.missing[0], /Entity name outside mention/);
  const code = join(cwd, 'coverage.js');
  writeFileSync(code, `
    const ref = graph.drillDown(graph.searchGraph('Nook').items[0].id).evidence.items[0].stable_ref;
    const count = () => graph.overview({limit: 20}).topics.items.find(t => t.topic === 'format').readEvidence;
    raw(ref, {limit: 5});
    const preview = count();
    raw(ref);
    const full = count();
    resolve(ref);
    return [preview, full, count()];
  `);
  assert.deepEqual(run(['--graph'], code), [0, 1, 1]);
  assert.deepEqual(
    query(
      ['--graph'],
      `({graph:g})=>[g.graphOverview().extractionGapCount,
    g.graphOverview({before:'2026-11-01'}).extractionGapCount,
    g.graphOverview({after:'2026-11-01'}).extractionGapCount]`,
    ),
    [1, 1, 0],
  );
  const script = join(dirname(runner), '../examples/research.mjs');
  const point = run(['--graph'], script, ['Which export format?']);
  assert.equal(point.searchTruncated, true);
  assert.equal(point.reason, 'focused');
  assert.ok(point.evidence.some((r) => r.link === 'condition_candidate' && r.text.includes('adapter')));
  const all = run(['--graph'], script, ['List all export format entries']);
  const control = run([], script, ['List all export format entries']);
  assert.equal(all.reason, 'coverage');
  assert.equal(all.rawLimit, 40);
  assert.deepEqual(
    all.evidence.slice(0, control.evidence.length).map((r) => r.ref),
    control.evidence.map((r) => r.ref),
  );
  add('2026-12-10', 'One more export format');
  const late = run(['--graph'], script, ['Which export format?']);
  assert.equal(late.mode, 'raw');
  assert.equal(late.reason, 'lagging');
  assert.ok(late.evidence.some((r) => r.text.startsWith('One more')));
  assert.equal(update('--max-calls', '1').evidence_reads, 1);
});

test('default bound WAL pair stays pinned while a later workflow revision and history head are published', async (t) => {
  const { dir, cwd, env, query } = fixture(t),
    src = env.OBELISK_CLAUDE_ROOT,
    side = join(src, 'owner', 'workflows');
  mkdirSync(side, { recursive: true });
  writeFileSync(
    join(src, 'owner.jsonl'),
    line({ type: 'user', sessionId: 'owner', cwd, message: { role: 'user', content: 'Initial message.' } }),
  );
  for (const [text, time] of [
    ['Keep bundle for release.', '2026-09-01T00:00:00Z'],
    ['package challenges bundle release.', '2026-10-01T00:00:00Z'],
  ])
    appendFileSync(
      join(src, 'owner.jsonl'),
      line({
        type: 'user',
        sessionId: 'owner',
        cwd,
        timestamp: time,
        message: { role: 'user', content: text },
      }),
    );
  const wf = (n) =>
    JSON.stringify({
      runId: 'step',
      status: 'complete',
      result: 'Workflow revision ' + n + '.',
      timestamp: '2026-10-31T23:00:00Z',
    }) + '\r\n';
  writeFileSync(join(side, 'run.json'), wf(1));
  query([], "({sql})=>sql('select count(*) from records')");
  const history = join(
      env.OBELISK_DATA_HOME,
      'projects',
      createHash('sha256').update(cwd).digest('hex'),
      'history.sqlite',
    ),
    graph = join(dirname(history), 'graph.sqlite');
  const args = ['--history', history, '--graph', graph];
  const adapter = {
    recipe: 'workflow-queries-v1',
    async run(p) {
      const claims = p.evidence
        .filter((u) => u.text.startsWith('Workflow revision') || u.text.includes('bundle'))
        .map((u, i) => ({
          id: 'c' + i,
          e: u.e,
          quote: u.text,
          anchor: u.text.startsWith('Workflow')
            ? 'Workflow'
            : u.text.startsWith('Keep')
              ? 'bundle'
              : 'package',
          topic: u.text.startsWith('Workflow') ? 'revision' : 'release',
          authority: 'attributed_report',
          stance: 'reported',
        }));
      const old = [...p.known, ...claims].find((c) => c.anchor === 'bundle'),
        next = claims.find((c) => c.anchor === 'package');
      const relations =
        old && next ? [{ from: old.id, to: next.id, e: next.e, quote: next.quote, type: 'challenges' }] : [];
      return {
        model: 'fixture',
        usage: {},
        raw: JSON.stringify({ claims, entities: [], relations, dependencies: [] }),
      };
    },
  };
  await graphMain('build', args);
  await graphMain('extract', [...args, '--max-calls', '3'], adapter);
  using writer = new DatabaseSync(graph);
  writer.exec('PRAGMA journal_mode=WAL');
  const read =
    "({graph:g,resolve})=>{const h=g.claimHistory('revision').versions.items[0];const s=g.drillDown(h.id).evidence.items[0];return [g.graphOverview().head,s.ref_type,resolve(s.stable_ref).toString('hex')]}";
  const objection = query(
    ['--graph'],
    "({graph:g})=>{const e=g.graphOverview().disputes.items[0];return [e.type,g.drillDown(e.from_id).evidence.items.filter(s=>s.role==='refutation').map(s=>s.excerpt)]}",
  );
  assert.deepEqual(objection, ['challenges', ['package challenges bundle release.']]);
  const status = () =>
    JSON.parse(
      execFileSync(process.execPath, [join(dirname(runner), 'cli.js'), 'graph', 'status', ...args], {
        cwd,
        env,
      }),
    );
  const baseline = status();
  writer.exec(
    "INSERT INTO evidence SELECT 'foreign','foreign-ref',source,session,segment,speaker,NULL,ref_type,NULL FROM evidence LIMIT 1",
  );
  try {
    const scoped = status();
    assert.equal(scoped.unknown_time, baseline.unknown_time);
    assert.deepEqual(scoped.coverage, baseline.coverage);
  } finally {
    writer.exec("DELETE FROM evidence WHERE stable_ref='foreign-ref'");
  }
  writer.exec('SAVEPOINT review');
  try {
    const api = graphQueries(writer, { coverage: [] });
    const overview = api.graphOverview();
    assert.deepEqual(overview.unreviewed.items, []);
    assert.equal(overview.staleCount, 0);
    assert.deepEqual(overview.excludedUnknownTime, { evidence: 0, claims: 0 });
    writer.exec("UPDATE claim_version SET event_time=NULL WHERE topic='revision'");
    for (const range of [{ before: '2026-11-01' }, { after: '2026-10-01' }])
      assert.deepEqual(api.graphOverview(range).excludedUnknownTime, { evidence: 1, claims: 1 });
    assert.throws(() => api.searchGraph('release', { cursor: 'x' }), /cursor/);
    assert.throws(() => api.searchGraph('release', { limit: 21 }), /integer/);
    assert.throws(() => api.searchGraph(null), /string/);
    writer.exec("INSERT INTO entity VALUES('alex','City residence Alex'),('other','City residence Bob')");
    const names = (q) => api.searchGraph(q, { kind: 'entity' }).items.map((hit) => hit.subject);
    assert.deepEqual(names('What is the current residence of Alex?'), ['City residence Alex']);
    assert.deepEqual(names('^Alex'), ['City residence Alex']);
    writer.exec("INSERT INTO entity VALUES('han','本地数据库迁移')");
    assert.deepEqual(names('数据库'), ['本地数据库迁移']);
    assert.deepEqual(names('为什么迁移本地数据库？'), ['本地数据库迁移']);
    assert.deepEqual(names('为什么迁移远程服务？'), []);
    assert.deepEqual(api.searchGraph('为什么迁移本地数据库？', { kind: 'entity', before: '2026-01-01' }).items, []);
    assert.deepEqual(api.searchGraph('数据库', { kind: 'entity', before: '2026-01-01' }).items, []);
    const entityHits = (options = {}) => api.searchGraph('atlas', { kind: 'entity', ...options }).items;
    writer.exec("INSERT INTO entity VALUES('atlas-node','Atlas')");
    assert.equal(entityHits()[0].id, 'atlas-node');
    const refs = writer
      .prepare('SELECT stable_ref,event_time FROM evidence WHERE event_time IS NOT NULL ORDER BY event_time')
      .all();
    const mention = writer.prepare("INSERT INTO mention VALUES('atlas-node',?,'[]',0,'Atlas')");
    mention.run(refs[0].stable_ref);
    mention.run(refs.at(-1).stable_ref);
    writer.exec("UPDATE entity SET name='Atlas II' WHERE id='atlas-node'");
    assert.equal(entityHits({ before: '2026-10-01' })[0].event_time, refs[0].event_time);
    assert.deepEqual(entityHits({ after: '2027-01-01' }), []);
    writer.exec("UPDATE entity SET name='Orion' WHERE id='atlas-node'");
    assert.deepEqual(entityHits(), []);
    assert.equal(api.searchGraph('Orion').items[0].subject, 'Orion');
    writer.exec("DELETE FROM entity WHERE id='atlas-node'");
    assert.deepEqual(api.searchGraph('Orion').items, []);
    writer.exec('SAVEPOINT legacy; DROP TABLE graph_fts');
    assert.ok(
      api
        .searchGraph('where is the bundle?', { kind: 'claim' })
        .items.some((hit) => hit.subject === 'bundle'),
    );
    writer.exec('ROLLBACK TO legacy; RELEASE legacy');
    const edge = api.graphOverview().disputes.items[0];
    assert.equal(api.claimHistory('release').versions.items[0].state, 'disputed');
    const early = { before: '2026-10-01' };
    assert.equal(api.claimHistory('release', early).versions.items[0].state, 'active');
    assert.equal(api.drillDown(edge.id, early).evidence.items.length, 0);
    writer.exec('SAVEPOINT extra');
    writer
      .prepare('INSERT INTO support SELECT ?,stable_ref,path,start,excerpt FROM support WHERE owner=?')
      .run(edge.from_id, edge.to_id);
    assert.equal(api.claimHistory('release', early).versions.items.length, 0);
    assert.equal(api.graphOverview(early).topics.items.length, 0);
    assert.equal(api.searchGraph('bundle', early).items.length, 0);
    assert.equal(api.drillDown(edge.from_id, early).evidence.items.length, 0);
    assert.equal(api.linkedMemories(edge.from_id, { ...early, target: edge.from_id }).reachable, false);
    writer.exec('ROLLBACK TO extra; RELEASE extra');
    for (const [type, role] of [
      ['challenges', 'refutation'],
      ['confirms', 'corroboration'],
    ]) {
      writer.prepare('UPDATE graph_relation SET type=? WHERE id=?').run(type, edge.id);
      for (const id of [edge.from_id, edge.to_id])
        assert.ok(
          api
            .drillDown(id)
            .evidence.items.some(
              (s) => s.role === role && s.excerpt === 'package challenges bundle release.',
            ),
        );
    }
    writer.prepare("UPDATE graph_relation SET type='challenges' WHERE id=?").run(edge.id);
    writer
      .prepare("INSERT INTO graph_relation VALUES('new','EVOLVES','replaces',?,?, '')")
      .run(edge.to_id, edge.from_id);
    writer.exec(
      "INSERT INTO support SELECT 'new',stable_ref,path,start,excerpt FROM support WHERE owner IN (SELECT id FROM claim_version WHERE topic='revision')",
    );
    assert.equal(api.graphOverview().disputes.items.length, 0);
    assert.equal(api.graphOverview({ before: '2026-10-15' }).disputes.items.length, 1);
    const insert = writer.prepare("INSERT INTO graph_relation VALUES(?, 'memory_link','same_topic',?,?, '')");
    insert.run('first', edge.from_id, edge.to_id);
    for (let i = 0; i < 300; i++) insert.run('fan' + i, edge.to_id, 'leaf' + i);
    const walk = api.linkedMemories(edge.from_id, { hops: 1, direction: 'out', type: 'same_topic' });
    assert.deepEqual(walk.boundaries, { work: false, hops: true });
    assert.equal(walk.edges.items.length, 1);
    // Several spans of one record count as one witness, including on later pages.
    writer.exec(`INSERT INTO support SELECT 'fan1',stable_ref,'[]',0,'first' FROM evidence;
      INSERT INTO support SELECT 'fan1',stable_ref,'[]',9,'second' FROM evidence`);
    const opts = { type: 'same_topic', limit: 1 };
    const first = api.linkedMemories(edge.to_id, opts).edges;
    const second = api.linkedMemories(edge.to_id, { ...opts, cursor: first.nextCursor }).edges;
    const witnesses = writer.prepare('SELECT stable_ref FROM evidence ORDER BY stable_ref').all();
    assert.equal(second.items[0].id, 'fan1');
    assert.deepEqual(second.items[0].witnesses, witnesses.slice(0, 3).map((r) => r.stable_ref));
    assert.equal(second.items[0].moreWitnesses, true);
    // Paging must not hide a gap attached to the last span or move it onto
    // another entity. Check the transition from mentions to corroboration.
    writer.exec(`INSERT INTO entity VALUES('database','SQLite');
      INSERT INTO mention SELECT 'database',stable_ref,'[]',2,'SQLite' FROM evidence;
      INSERT INTO graph_relation VALUES('extra','RELATES_TO','supports','other','database','extra');
      INSERT INTO support SELECT 'extra',stable_ref,'[]',20,'later' FROM evidence ORDER BY stable_ref LIMIT 1;
      INSERT INTO extraction_gap SELECT stable_ref,'[]',1,3,'last mention' FROM evidence ORDER BY stable_ref DESC LIMIT 1`);
    const mentions = api.drillDown('database', { limit: witnesses.length });
    assert.deepEqual(mentions.evidence.items.map((r) => r.stable_ref), witnesses.map((r) => r.stable_ref));
    assert.deepEqual(mentions.missing, ['last mention']);
    const last = api.drillDown('database', { cursor: mentions.evidence.nextCursor });
    assert.deepEqual(last.evidence.items.map((r) => r.role), ['corroboration']);
    assert.equal(last.evidence.nextCursor, null);
    assert.deepEqual(last.missing, mentions.missing);
  } finally {
    writer.exec('ROLLBACK TO review; RELEASE review');
  }
  const initial = query(['--graph'], read);
  assert.equal(initial[1], 'workflow');
  assert.equal(initial[2], Buffer.from(wf(1)).toString('hex'));
  const holding = join(dir, 'hold.mjs');
  writeFileSync(
    holding,
    "import {readFileSync} from 'node:fs';export default async api=>{const read=" +
      read +
      "; const first=read(api);process.stdout.write('ready\\n');while(!readFileSync(new URL(import.meta.url),'utf8').endsWith('//ok'))await new Promise(r=>setTimeout(r,20));return [first,read(api)];}",
  );
  const child = spawn(process.execPath, [runner, '--graph', holding], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const output = [];
  let errors = '';
  const done = new Promise((res, rej) => {
    child.stdout.on('data', (x) => output.push(x.toString()));
    child.stderr.on('data', (x) => (errors += x));
    child.once('close', (code) => (code === 0 ? res() : rej(Error(errors))));
  });
  await Promise.race([new Promise((res) => child.stdout.once('data', res)), done]);
  writeFileSync(join(side, 'run.json'), wf(2));
  const lag = query(['--graph'], '({graph:g,graphStatus})=>[g.graphOverview(),graphStatus.status]');
  assert.equal(lag[1], 'lagging');
  assert.ok(lag[0].head > lag[0].processed);
  assert.ok(lag[0].verify);
  await graphMain('refresh', args);
  await graphMain('extract', [...args, '--max-calls', '3'], adapter);
  appendFileSync(holding, '//ok');
  await done;
  assert.deepEqual(JSON.parse(output.join('').slice(6)), [initial, initial]);
  assert.equal(query(['--graph'], read)[2], Buffer.from(wf(2)).toString('hex'));
  const raw = new DatabaseSync(history);
  raw.exec("INSERT INTO ingest_changes(kind,source,session) VALUES('future-format','claude','owner')");
  await assert.rejects(graphMain('refresh', args), /Unknown ingest/);
  assert.equal(
    query(['--graph', history], "({graph:g,fts})=>g.graphOverview().lagging && fts('Initial').length===1"),
    true,
  );
  raw.exec("UPDATE ingest_changes SET project_path='different-prefix' WHERE seq=1");
  raw.close();
  assert.deepEqual(
    query(
      ['--graph', history],
      "({graph,graphStatus,fts})=>[graph,graphStatus.reason,fts('Initial').length]",
    ),
    [null, 'prefix_mismatch', 1],
  );
});

test('graph evidence previews resolve at UTF-16 boundaries in the default workspace', async (t) => {
  const { cwd, env, query } = fixture(t);
  const texts = [158, 159, 160].map((pos, i) => 'Keep archive '.padEnd(pos, String(i)) + '😀中文尾句。');
  writeFileSync(
    join(env.OBELISK_PENGUIN_ROOT, 'spans.jsonl'),
    line({ type: 'session_meta', payload: { session_id: 'spans', workspace: cwd } }) +
      texts
        .map((text) =>
          line({
            type: 'model_msg',
            timestamp: '2026-11-01T00:00:00Z',
            payload: { type: 'text', role: 'user', text: 'Header.\n' + text },
          }),
        )
        .join(''),
  );
  query([], "({sql})=>sql('select count(*) from records')");
  const dir = join(env.OBELISK_DATA_HOME, 'projects', createHash('sha256').update(cwd).digest('hex'));
  const args = ['--history', join(dir, 'history.sqlite'), '--graph', join(dir, 'graph.sqlite')];
  await graphMain('build', args);
  await graphMain('extract', [...args, '--max-calls', '10'], {
    recipe: 'preview-spans',
    async run(p) {
      const units = p.evidence.filter((u) => texts.includes(u.text));
      return {
        model: 'fixture',
        usage: {},
        raw: JSON.stringify({
          claims: units.map((u, i) => ({
            id: 'c' + i,
            e: u.e,
            quote: u.text,
            anchor: 'archive',
            topic: 'archive',
            authority: 'attributed_report',
            stance: 'reported',
          })),
          entities: units.map((u, i) => ({ id: 'n' + i, e: u.e, name: u.text })),
          relations: [],
          dependencies: [],
        }),
      };
    },
  });
  const rows = query(
    ['--graph'],
    String(({ graph: g, resolve }) => {
      const versions = g.claimHistory('archive').versions.items;
      const entities = g.graphSql('select id from entity');
      return [...versions, ...entities].map((v) => {
        const s = g.drillDown(v.id).evidence.items[0];
        const field = s.path.reduce((x, k) => x[k], JSON.parse(resolve(s.stable_ref)));
        return {
          excerpt: s.excerpt,
          version: v.excerpt,
          role: s.role,
          start: s.start,
          end: s.end,
          fullEnd: s.fullEnd,
          full: field.slice(s.start, s.fullEnd),
          reproduced: field.slice(s.start, s.end),
        };
      });
    }),
  );
  assert.equal(rows.length, 6);
  for (const text of texts) {
    const matching = rows.filter((r) => r.full === text);
    assert.deepEqual(matching.map((r) => r.role).sort(), ['mention', 'support']);
    const expected = text.slice(0, text.indexOf('😀') === 159 ? 159 : 160);
    for (const r of matching) {
      assert.equal(r.start, 'Header.\n'.length);
      assert.equal(r.end, r.start + expected.length);
      assert.equal(r.fullEnd, r.start + text.length);
      assert.ok(r.excerpt.isWellFormed());
      assert.equal(r.excerpt, expected);
      assert.equal(r.reproduced, r.excerpt);
      if (r.role === 'support') assert.equal(r.version, expected);
    }
  }
});

test('pilot retrieval keeps the last reached claim at page boundaries and cycles', async () => {
  const { retrieve } = await import('./support/graph/pilot-retrieval.mjs');
  for (const target of ['off-page', 'old']) {
    const api = {
      graph: {
        searchGraph: () => ({
          items: [
            {
              kind: 'claim',
              topicId: 'topic:other',
              id: 'irrelevant',
              subject: 'occupation',
              excerpt: 'engineer',
            },
            {
              kind: 'claim',
              topicId: 'topic:residence',
              id: 'indirect',
              subject: 'residence',
              excerpt: 'location',
            },
            { kind: 'claim', topicId: 'topic:tie', id: 'tie', subject: 'residence', excerpt: 'home' },
          ],
        }),
        claimHistory: (topic, { limit }) => {
          assert.equal(topic, 'topic:residence');
          assert.equal(limit, 100);
          return {
            versions: {
              truncated: true,
              items: [
                { id: 'indirect', subject: 'location', excerpt: 'place' },
                { id: 'old', subject: 'residence', excerpt: 'original residence' },
                { id: 'new', subject: 'address', excerpt: 'updated address' },
              ],
            },
            relations: {
              truncated: true,
              items: [
                { type: 'replaces', from_id: 'old', to_id: 'new' },
                { type: 'replaces', from_id: 'new', to_id: target },
              ],
            },
          };
        },
        drillDown: (id) => ({ evidence: { items: [{ role: 'support', stable_ref: id }] } }),
      },
      resolve: () => Buffer.from(JSON.stringify({ payload: { text: '2. Updated address' } })),
      fts: (_, { limit }) => {
        assert.equal(limit, 4);
        return [];
      },
    };
    assert.deepEqual(retrieve(api, 'residence').graphRefs, ['new']);
  }
});
