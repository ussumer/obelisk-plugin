import { gunzipSync } from 'node:zlib';
import { mock as historicalDraft } from './support/graph/proposals.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { graphMain } from '../skills/history-research/scripts/graph/cli.js';
import { validate } from '../skills/history-research/scripts/graph/validate.js';

const root = fileURLToPath(new URL('../', import.meta.url)),
  cli = join(root, 'trace.mjs');
const runner = join(root, 'skills/history-research/scripts/query.mjs');
const corpus = JSON.parse(readFileSync(join(root, 'test/fixtures/graph/history.json')));
const line = (x) => JSON.stringify(x) + '\r\n';
const empty = () => ({ claims: [], entities: [], relations: [], dependencies: [] });
function query(file, sql, ...args) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
}
function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'extract-'));
  t.after(() => rmSync(temp, { force: true, recursive: true }));
  const env = { ...process.env, OBELISK_DATA_HOME: join(temp, 'data') };
  for (const src of ['CODEX', 'PENGUIN', 'DSH', 'CLAUDE']) {
    env['OBELISK_' + src + '_ROOT'] = join(temp, src);
    mkdirSync(join(temp, src));
  }
  for (const space of ['A', 'B']) mkdirSync(join(temp, space));
  function append(phase) {
    for (const [month, space, source, session, date, role, kind, call, text] of corpus.filter(
      (r) => r[0] === phase,
    )) {
      const folder = join(temp, source.toUpperCase(), space);
      mkdirSync(folder, { recursive: true });
      const log = join(folder, session + '.jsonl'),
        work = join(temp, space);
      const penguin = source === 'penguin';
      if (!existsSync(log))
        writeFileSync(
          log,
          line({
            type: 'session_meta',
            payload: penguin ? { session_id: session, workspace: work } : { id: session, cwd: work },
          }),
        );
      let payload;
      if (!penguin) payload = { type: role === 'user' ? 'user_message' : 'agent_message', message: text };
      else if (kind === 'call')
        payload = { type: 'tool_call', tool_call_id: call, name: 'migrate', arguments: text };
      else if (kind === 'result')
        payload = { type: 'tool_call_output', tool_call_id: call, status: 'failed', output: text };
      else payload = { type: 'message', role, text };
      appendFileSync(
        log,
        line({ type: penguin ? 'model_msg' : 'event_msg', timestamp: date + 'T12:00:00Z', payload }),
      );
    }
  }
  function sync(space, action = 'refresh') {
    const cwd = join(temp, space),
      script = join(cwd, 'q.mjs');
    writeFileSync(script, 'export default ({sql})=>sql("SELECT max(seq) FROM ingest_changes")');
    execFileSync(process.execPath, [runner, script], { cwd, env, stdio: 'pipe' });
    execFileSync(process.execPath, [cli, 'graph', action], { cwd, env, stdio: 'pipe' });
    const dir = join(env.OBELISK_DATA_HOME, 'projects', createHash('sha256').update(cwd).digest('hex'));
    return { history: join(dir, 'history.sqlite'), graph: join(dir, 'graph.sqlite') };
  }
  return { temp, env, append, sync };
}

// This adapter only sees the packet. Neither the query gold nor future turns are provided.

function mock(packet) {
  const draft = historicalDraft(packet);
  draft.dependencies = draft.dependencies.filter((edge, i) => i === 0);
  for (const c of draft.claims) if (c.quote.includes('for this release')) c.condition = 'for this release';
  return draft;
}
const args = (a, limit = 6) => ['--history', a.history, '--graph', a.graph, '--max-calls', String(limit)];
function data(file) {
  return Object.fromEntries(
    ['claim_version', 'support', 'entity', 'mention', 'graph_relation'].map((t) => [
      t,
      query(file, 'SELECT * FROM ' + t + ' ORDER BY 1,2'),
    ]),
  );
}
function verifySpans(a) {
  for (const s of [
    ...query(a.graph, 'SELECT * FROM support'),
    ...query(a.graph, 'SELECT *,literal AS excerpt FROM mention'),
  ]) {
    const doc = JSON.parse(execFileSync(process.execPath, [cli, 'resolve', a.history, s.stable_ref]));
    const field = JSON.parse(s.path).reduce((v, k) => v[k], doc);
    assert.equal(field.slice(s.start, s.start + s.excerpt.length), s.excerpt);
  }
}

test('M0 proposals publish grounded dependencies and evolution; cached retry equals cold projection', async (t) => {
  const f = fixture(t),
    seen = [];
  let fault = '';
  const adapter = {
    recipe: 'fixture-v1',
    async run(p) {
      seen.push(p);
      if (fault === 'timeout') throw Error('timeout');
      const d = mock(p);
      if (fault === 'quote')
        return {
          model: 'fixture',
          raw: JSON.stringify({ ...empty(), claims: [{ ...d.claims[0], quote: 'unseen future' }] }),
          usage: {},
        };
      return { model: 'fixture', usage: {}, raw: JSON.stringify(d) };
    },
  };
  f.append('10');
  const a = f.sync('A', 'build'),
    b = f.sync('B', 'build');
  await graphMain('extract', args(a), adapter);
  const october = data(a.graph);
  assert.equal(
    october.claim_version.find((c) => c.authority === 'user_decision').condition,
    'for this release',
  );
  assert.deepEqual(october.graph_relation.map((x) => x.family).sort(), ['RELATES_TO', 'memory_link']);
  assert.deepEqual(october.claim_version.map((c) => c.authority).sort(), [
    'assistant_suggestion',
    'attributed_report',
    'tool_fact',
    'user_decision',
  ]);
  assert.ok(!JSON.stringify(october).includes('Replace SQLite'));
  await graphMain('extract', args(b), adapter);
  assert.ok(
    query(b.graph, 'SELECT statement FROM claim_version').every((c) => c.statement.includes('canary')),
  );
  assert.equal(seen.length, 2);
  await graphMain('extract', args(a, 0), adapter);
  assert.equal(seen.length, 2);
  f.append('11');
  f.sync('A');
  assert.equal(query(a.graph, 'SELECT H FROM extraction_state')[0].H, 11);
  assert.deepEqual(data(a.graph), october);
  fault = 'quote';
  await assert.rejects(graphMain('extract', args(a), adapter), /span/);
  assert.equal(seen.length, 3); // October came from cache; only November failed.
  assert.equal(query(a.graph, 'SELECT H FROM extraction_state')[0].H, 11);
  assert.equal(query(a.graph, 'SELECT error FROM extraction_attempt WHERE error IS NOT NULL').length, 1);
  fault = '';
  await graphMain('extract', args(a, 1), adapter);
  const versions = query(
    a.graph,
    'SELECT o.statement AS old,n.statement AS new FROM evolution e JOIN claim_version o ON o.id=e.from_id JOIN claim_version n ON n.id=e.to_id',
  );
  assert.deepEqual(
    versions.map((x) => [x.old, x.new]),
    [
      [
        'Keep SQLite as the archive format for this release.',
        'Replace SQLite with a segmented journal as the archive format.',
      ],
    ],
  );
  f.append('12');
  f.sync('A');
  fault = 'timeout';
  await assert.rejects(graphMain('extract', args(a, 1), adapter), /timeout/);
  fault = '';
  await graphMain('extract', args(a, 1), adapter);
  const published = data(a.graph),
    edges = published.graph_relation;
  assert.equal(edges.length, 3);
  assert.ok(!published.claim_version.some((c) => /replay failed/i.test(c.statement)));
  verifySpans(a);
  const clean = { ...a, graph: join(f.temp, 'cold.sqlite') };
  execFileSync(process.execPath, [cli, 'graph', 'build', '--history', a.history, '--graph', clean.graph]);
  await graphMain('extract', args(clean), adapter);
  assert.deepEqual(data(clean.graph), published);
  // Failure on packet two of a fresh run persists the first validated response, not a partial publication.
  const fresh = { ...a, graph: join(f.temp, 'partial.sqlite') };
  execFileSync(process.execPath, [cli, 'graph', 'build', '--history', a.history, '--graph', fresh.graph]);
  await assert.rejects(graphMain('extract', args(fresh, 1), adapter), /budget/);
  assert.equal(query(fresh.graph, 'SELECT * FROM extraction_cache').length, 1);
  assert.equal(query(fresh.graph, 'SELECT * FROM claim_version').length, 0);
  await graphMain('extract', args(fresh, 2), adapter);
  assert.deepEqual(data(fresh.graph), published);
  assert.ok(
    !seen.some(
      (p) =>
        p.evidence.some((u) => u.text.includes('canary')) &&
        p.evidence.some((u) => u.text.includes('checksum mismatch')),
    ),
  );
});

test('structural validation rejects foreign references, unmatched spans, dangling endpoints and malformed output', () => {
  const u = {
    e: 'e1',
    ref: 'r1',
    source: 'codex',
    session: 'solo',
    speaker: 'assistant',
    time: '2026-10-01',
    path: ['payload', 'message'],
    start: 0,
    text: 'I suggest keeping SQLite.',
  };
  const p = { workspace: 'A', generation: 'g', H: 2, build: 'v', evidence: [u], known: [] };
  const c = {
    id: 'c1',
    e: 'e1',
    quote: u.text,
    anchor: 'SQLite',
    topic: 'SQLite',
    authority: 'assistant_suggestion',
    stance: 'proposed',
  };
  const run = (d) => validate(JSON.stringify(d), p);
  assert.throws(() => validate('{', p));
  assert.throws(() => run({ ...empty(), entities: {} }), /Invalid extraction object/);
  for (const [replacement, re] of [
    [{ e: 'future' }, /Unknown evidence/],
    [{ quote: 'Keep SQLite.' }, /span/],
  ])
    assert.throws(() => run({ ...empty(), claims: [{ ...c, ...replacement }] }), re);
  assert.throws(
    () => run({ ...empty(), claims: [{ ...c, authority: 'user_decision', stance: 'adopted' }] }),
    /authority/,
  );
  const mixed = run({
    ...empty(),
    claims: [c],
    dependencies: [{ from: 'c1', to: 'foreign', type: 'depends_on', e: 'e1', quote: u.text }],
  });
  assert.equal(mixed.claims.length, 1);
  assert.equal(mixed.edges.length, 0);
  assert.match(mixed.gaps[0], /endpoints/);
  assert.throws(() => run({ ...empty(), entities: [{ id: 'n1', e: 'e1', name: 'not in text' }] }), /mention/);
  const units = [
    'Keep SQLite as the archive format.',
    'Save local replay notes.',
    'Local replay and SQLite appear in the same report.',
  ];
  const pack = {
    ...p,
    evidence: units.map((text, i) => ({ ...u, e: 'e' + i, ref: 'r' + i, text, speaker: 'user' })),
  };
  const draft = {
    ...empty(),
    claims: [
      {
        ...c,
        id: 'c1',
        e: 'e0',
        quote: units[0],
        anchor: 'SQLite',
        topic: 'archive format',
        authority: 'user_decision',
        stance: 'adopted',
      },
      {
        ...c,
        id: 'c2',
        e: 'e1',
        quote: units[1],
        anchor: 'local replay',
        topic: 'local replay',
        authority: 'attributed_report',
        stance: 'reported',
      },
    ],
    dependencies: [{ from: 'c2', to: 'c1', type: 'depends_on', e: 'e2', quote: units[2] }],
  };
  assert.equal(validate(JSON.stringify(draft), pack).edges.length, 1); // Model owns semantics; the evidence is structurally valid.
});

test('the real adapter entry only sends its selected packet; model failures leave prior publication intact', async (t) => {
  const f = fixture(t);
  f.append('10');
  const a = f.sync('A', 'build');
  const stub = join(f.temp, 'offline.mjs'),
    capture = join(f.temp, 'request.json');
  writeFileSync(
    stub,
    `
    import {writeFileSync} from 'node:fs';
    globalThis.fetch=async (url,opts)=>{
      if(url!=='https://fixture.invalid/openai/v1/chat/completions'||opts.redirect!=='error'||opts.headers.Authorization!=='Bearer fixtureonly')throw Error('wrong endpoint or credentials');
      const b=JSON.parse(opts.body);writeFileSync(process.env.CAPTURE,JSON.stringify(b));
      return Response.json({model:'deepseek-v4-1-flash-260910',usage:{prompt_tokens:100},choices:[{finish_reason:'stop',message:{content:JSON.stringify({claims:[],entities:[],relations:[],dependencies:[]})}}]});
    };`,
  );
  const env = {
    ...f.env,
    OBELISK_EXTRACT_MODEL: 'provider-custom-v1',
    OBELISK_EXTRACT_BASE_URL: 'https://fixture.invalid/openai/v1/',
    OBELISK_EXTRACT_KEY: 'fixtureonly',
    CAPTURE: capture,
  };
  const invoke = () =>
    execFileSync(process.execPath, ['--import', pathToFileURL(stub).href, cli, 'graph', 'extract', ...args(a, 2)], {
      env,
      stdio: 'pipe',
    });
  assert.equal(JSON.parse(invoke()).calls, 1);
  const b = JSON.parse(readFileSync(capture));
  assert.equal(b.max_tokens, 4096);
  assert.equal(b.model, 'provider-custom-v1');
  assert.deepEqual(b.thinking, { type: 'disabled' });
  assert.ok(!JSON.stringify(b).includes('fixtureonly') && !JSON.stringify(b).includes('external canary'));
  assert.equal(query(a.graph, 'SELECT model FROM extraction_attempt')[0].model, 'deepseek-v4-1-flash-260910');
  assert.equal(JSON.parse(invoke()).unchanged, true);
  const script = join(f.temp, 'env.mjs');
  writeFileSync(
    script,
    'export default ()=>Object.keys(process.env).filter(k=>k.startsWith("OBELISK_EXTRACT"))',
  );
  assert.deepEqual(
    JSON.parse(
      execFileSync(process.execPath, [runner, a.history, script], {
        env: { ...env, OBELISK_EXTRACT_KEY_FILE: 'fixture' },
        stdio: 'pipe',
      }),
    ),
    [],
  );
  const prepared = {
    recipe: 'fault',
    async run() {
      throw Error('upstream unavailable');
    },
  };
  await assert.rejects(graphMain('extract', args(a), prepared), /unavailable/);
  assert.equal(query(a.graph, 'SELECT H FROM extraction_state')[0].H, 11);
  // M1's verified prefix check runs before any model adapter on a fork.
  const db = new DatabaseSync(a.history);
  db.prepare("UPDATE ingest_changes SET project_path='fork' WHERE seq=2").run();
  db.close();
  let sent = false;
  await assert.rejects(
    graphMain('extract', args(a), {
      recipe: 'probe',
      async run() {
        sent = true;
        throw Error('unexpected');
      },
    }),
    /prefix/,
  );
  assert.equal(sent, false);
});

test('late mirror suppression and workflow revision withdraw unsupported claims before model retry', async (t) => {
  const f = fixture(t),
    work = join(f.temp, 'A'),
    cx = join(f.env.OBELISK_CODEX_ROOT, 'x.jsonl'),
    claude = f.env.OBELISK_CLAUDE_ROOT,
    dir = join(claude, 'owner', 'workflows');
  writeFileSync(
    cx,
    line({ type: 'session_meta', payload: { id: 'x', cwd: work } }) +
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'text', text: 'Visible mirror.' }] },
      }),
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(claude, 'owner.jsonl'),
    line({
      type: 'user',
      sessionId: 'owner',
      cwd: work,
      message: { role: 'user', content: 'Owner record.' },
    }),
  );
  const side = join(dir, 'run.json');
  writeFileSync(side, JSON.stringify({ runId: 'step', status: 'running' }));
  const adapter = {
    recipe: 'verbatim',
    async run(p) {
      return {
        model: 'verbatim',
        usage: {},
        raw: JSON.stringify({
          ...empty(),
          claims: p.evidence.map((u, i) => ({
            id: 'c' + i,
            e: u.e,
            quote: u.text,
            anchor: u.text,
            topic: u.text,
            authority: 'attributed_report',
            stance: 'reported',
          })),
        }),
      };
    },
  };
  const a = f.sync('A', 'build');
  await graphMain('extract', args(a), adapter);
  const early = query(
    a.graph,
    'SELECT c.statement,s.stable_ref FROM support s JOIN claim_version c ON c.id=s.owner',
  );
  const obsolete = early
    .filter((r) => ['Visible mirror.', 'running'].includes(r.statement))
    .map((r) => r.stable_ref);
  assert.equal(obsolete.length, 2);
  writeFileSync(side, JSON.stringify({ runId: 'step', status: 'complete' }));
  appendFileSync(
    cx,
    line({ type: 'event_msg', payload: { type: 'user_message', message: 'Visible mirror.' } }),
  );
  f.sync('A');
  const survivor = early.find((r) => r.statement === 'Owner record.');
  assert.ok(survivor);
  const checkWithdrawal = () => {
    assert.deepEqual(query(a.graph, 'SELECT * FROM extraction_state'), []);
    assert.deepEqual(
      query(a.graph, 'SELECT stable_ref FROM support').map((r) => r.stable_ref),
      [survivor.stable_ref],
    );
    assert.deepEqual(
      query(a.graph, 'SELECT statement FROM graph_fts').map((r) => r.statement),
      [survivor.statement],
    );
  };
  checkWithdrawal();
  await assert.rejects(graphMain('extract', args(a, 0), adapter), /budget/);
  checkWithdrawal();
  await graphMain('extract', args(a), adapter);
  assert.ok(query(a.graph, 'SELECT stable_ref FROM support').every((r) => !obsolete.includes(r.stable_ref)));
  verifySpans(a);
  for (const ref of obsolete)
    assert.ok(execFileSync(process.execPath, [cli, 'resolve', a.history, ref]).length);
});

test('reopening the frozen October M0 archive after December still provides only October evidence', async (t) => {
  const f = fixture(t),
    pack = join(root, 'test/fixtures/graph/baseline-evidence.tar.gz');
  execFileSync('tar', [
    'xzf',
    pack,
    '-C',
    f.temp,
    'summary.json',
    'frozen/10/A/history.sqlite',
    'frozen/12/A/history.sqlite',
  ]);
  for (const month of ['12', '10']) {
    const a = {
      history: join(f.temp, 'frozen', month, 'A', 'history.sqlite'),
      graph: join(f.temp, 'g' + month),
    };
    const digest = () => createHash('sha256').update(readFileSync(a.history)).digest('hex');
    const before = digest(),
      fixed = ['--manifest', join(f.temp, 'summary.json')];
    execFileSync(process.execPath, [
      cli,
      'graph',
      'build',
      '--history',
      a.history,
      '--graph',
      a.graph,
      ...fixed,
    ]);
    await graphMain('extract', [...args(a), ...fixed], {
      recipe: 'fixture-v1',
      async run(p) {
        assert.ok(p.evidence.every((u) => !u.time || u.time.slice(5, 7) <= month));
        return { model: 'fixture', raw: JSON.stringify(mock(p)), usage: {} };
      },
    });
    assert.equal(query(a.graph, 'SELECT * FROM evolution').length, month === '10' ? 0 : 1);
    assert.equal(digest(), before);
  }
});

test('publication accepts a complete dependency and retains a repudiated quote only as a claim', async (t) => {
  const f = fixture(t),
    work = join(f.temp, 'A');
  const target = '归档保存了格式版本。',
    positive = '回放依赖归档。',
    negative = '回放依赖归档，这个说法是错的。';
  writeFileSync(
    join(f.env.OBELISK_PENGUIN_ROOT, 'assertions.jsonl'),
    [
      { type: 'session_meta', payload: { session_id: 'assertions', workspace: work } },
      ...[target, positive, negative].map((text) => ({
        type: 'model_msg',
        payload: { type: 'message', role: 'user', text },
      })),
    ]
      .map(line)
      .join(''),
  );
  const a = f.sync('A', 'build');
  const adapter = {
    recipe: 'complete-assertion-fixture',
    async run(p) {
      const d = empty();
      for (const [i, text] of [target, positive, negative].entries()) {
        const u = p.evidence.find((u) => u.text === text),
          id = 'c' + i,
          anchor = i ? '回放' : '归档';
        d.claims.push({
          id,
          e: u.e,
          quote: text,
          anchor,
          topic: anchor,
          authority: 'attributed_report',
          stance: 'reported',
        });
        if (i === 1) d.dependencies.push({ from: id, to: 'c0', type: 'depends_on', e: u.e, quote: text });
      }
      return { model: 'fixture', raw: JSON.stringify(d), usage: {} };
    },
  };
  await graphMain('extract', args(a, 1), adapter);
  const check = () => {
    const rows = query(a.graph, 'SELECT from_id,to_id,reason FROM memory_link');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, positive);
    const claims = query(a.graph, 'SELECT id,statement FROM claim_version');
    assert.equal(claims.find((c) => c.id === rows[0].from_id).statement, positive);
    assert.equal(claims.find((c) => c.id === rows[0].to_id).statement, target);
    assert.ok(claims.some((c) => c.statement === negative));
    assert.equal(JSON.parse(query(a.graph, 'SELECT gaps FROM extraction_state')[0].gaps).length, 0);
    verifySpans(a);
  };
  check();
  // A pre-fix completed state must not bypass validation of its cached answer.
  const db = new DatabaseSync(a.graph);
  db.exec('ALTER TABLE extraction_state DROP COLUMN validator');
  db.prepare("INSERT INTO graph_relation SELECT 'stale',family,type,from_id,to_id,? FROM memory_link").run(
    negative,
  );
  db.close();
  const status = () =>
    JSON.parse(
      execFileSync(process.execPath, [cli, 'graph', 'status', '--history', a.history, '--graph', a.graph]),
    );
  assert.equal(status().extraction.status, 'requires-revalidation');
  await graphMain('extract', args(a, 0), adapter);
  check();
  assert.equal(status().extraction.status, undefined);
});

test('semantic model abstains from inferring causality from shared names', async (t) => {
  const f = fixture(t);
  f.append('10');
  const a = f.sync('A', 'build');
  await graphMain('extract', args(a), {
    recipe: 'claims-only',
    async run(p) {
      const draft = mock(p);
      return {
        model: 'fixture',
        raw: JSON.stringify({ ...draft, dependencies: [], relations: [] }),
        usage: {},
      };
    },
  });
  assert.ok(query(a.graph, 'select * from claim_version').length > 0);
  assert.equal(query(a.graph, 'select * from graph_relation').length, 0);
});

test('an extractor waiting on a provider releases both databases and rejects an outdated reply', async (t) => {
  const f = fixture(t);
  f.append('10');
  const a = f.sync('A', 'build');
  let entered, resume;
  const waiting = new Promise((resolve) => (entered = resolve));
  const released = new Promise((resolve) => (resume = resolve));
  const old = graphMain('extract', args(a), {
    recipe: 'paused',
    async run() {
      entered();
      await released;
      return { model: 'fixture', raw: JSON.stringify(empty()), usage: {} };
    },
  });
  await Promise.race([waiting, old]);
  try {
    const independent = new DatabaseSync(a.graph, { timeout: 0 });
    try {
      independent.exec('BEGIN IMMEDIATE; CREATE TABLE other_writer(id INTEGER); COMMIT');
    } finally {
      independent.close();
    }
    f.append('11');
    f.sync('A');
  } finally {
    resume();
  }
  await assert.rejects(old, /changed during extraction/);
  assert.equal(query(a.graph, 'select H from extraction_state').length, 0);
});

test('incremental packets retain mentions, rank prior labels and offer every UTF-16 span within budget', async (t) => {
  const f = fixture(t);
  const file = join(f.env.OBELISK_CODEX_ROOT, 'new.jsonl');
  writeFileSync(file, line({ type: 'session_meta', payload: { id: 'new', cwd: join(f.temp, 'A') } }));
  const add = (date, message) =>
    appendFileSync(
      file,
      line({ type: 'event_msg', timestamp: date + 'T12:00:00Z', payload: { type: 'user_message', message } }),
    );
  add('2026-10-01', 'Alpha Beta Alpha');
  const packets = [];
  const adapter = {
    recipe: 'packet-regression',
    async run(p) {
      packets.push(p);
      const d = empty();
      for (const u of p.evidence) {
        const claim = (anchor, topic, quote) =>
          d.claims.push({
            id: 'c' + d.claims.length,
            e: u.e,
            quote,
            anchor,
            topic,
            authority: 'attributed_report',
            stance: 'reported',
          });
        if (u.text === 'Alpha Beta Alpha') {
          claim('SQLite Archive', 'Database Retention', 'Alpha Beta');
          claim('Gamma', '数据库'.repeat(300), 'Beta');
          for (let i = 0; i < 20; i++) claim('irrelevant' + i, 'noise', 'Beta');
          for (const [name, start] of [
            ['Alpha', 0],
            ['Beta', 6],
            ['Alpha', 11],
          ])
            d.entities.push({ id: 'n' + d.entities.length, name, start, e: u.e });
          d.relations.push({ from: 'n0', to: 'n1', type: 'supports', e: u.e, quote: 'Beta' });
        } else if (u.text.includes('retention')) {
          assert.ok(!p.known.some((x) => x.anchor === 'Gamma'));
          const old = p.known.find((x) => x.anchor === 'SQLite Archive');
          assert.ok(old);
          const alpha = p.known.find((x) => x.anchor === 'Alpha');
          assert.ok(alpha);
          d.entities.push({ id: 'n0', name: 'Gamma', e: u.e });
          d.relations.push({ from: alpha.id, to: 'n0', type: 'supports', e: u.e, quote: 'Gamma' });
        } else if (u.text.startsWith('prefix')) {
          const { inputBytes } = await import('../skills/history-research/scripts/graph/extractor.js');
          assert.ok(inputBytes(p) <= 18000);
          assert.ok(inputBytes({ ...p, evidence: [{ ...u, text: u.text + '😀' }] }) > 18000);
          assert.ok(u.text.isWellFormed());
          claim('long', 'prefix', u.text.slice(-2));
          d.claims.at(-1).start = u.text.length - 2;
        } else if (u.text.endsWith('tail')) {
          claim('suffix', 'prefix', 'tail');
        }
      }
      return { model: 'fixture', usage: {}, raw: JSON.stringify(d) };
    },
  };
  const a = f.sync('A', 'build');
  await graphMain('extract', args(a), adapter);
  packets.length = 0;
  add('2026-12-01', 'December first');
  add('2026-11-01', 'Gamma Alpha retention of data with archive in ｓｑｌｉｔｅ');
  add('2026-12-02', 'December second');
  add('2027-01-01', '  prefix' + '😀'.repeat(6000) + '"\\tail');
  f.sync('A');
  await graphMain('extract', args(a), adapter);
  assert.deepEqual(
    packets.map((p) => p.evidence.map((u) => u.time.slice(0, 10))),
    [['2026-11-01'], ['2026-12-01', '2026-12-02'], ['2027-01-01'], ['2027-01-01']],
  );
  const witnesses = query(
    a.graph,
    "SELECT s.start FROM support s JOIN graph_relation r ON r.id=s.owner WHERE s.excerpt='Alpha' ORDER BY s.start",
  );
  assert.deepEqual(
    witnesses.map((x) => x.start),
    [0, 11],
  );
  assert.deepEqual(JSON.parse(query(a.graph, 'SELECT gaps FROM extraction_state')[0].gaps), []);
  const prefix = packets.at(-2).evidence[0],
    suffix = packets.at(-1).evidence[0];
  assert.equal(suffix.start, prefix.start + prefix.text.length);
  assert.ok(suffix.text.isWellFormed());
  const { inputBytes } = await import('../skills/history-research/scripts/graph/extractor.js');
  assert.ok(packets.every((p) => inputBytes(p) <= 18000));
  assert.ok(packets.every((p) => Buffer.byteLength(JSON.stringify(p.known)) <= 2200));
  assert.equal(
    query(a.graph, "SELECT start FROM support JOIN claim_version ON owner=id WHERE subject='long'")[0].start,
    2 + prefix.text.length - 2,
  );
  const raw = JSON.parse(execFileSync(process.execPath, [cli, 'resolve', a.history, prefix.ref]));
  const field = prefix.path.reduce((value, key) => value[key], raw);
  assert.equal(field.slice(prefix.start, prefix.start + prefix.text.length), prefix.text);
  assert.equal(field.slice(prefix.start), prefix.text + suffix.text);
  assert.equal(query(a.graph, "SELECT start FROM support WHERE excerpt='tail'")[0].start, field.length - 4);
});

test('equal-time native records retain file order even with an incremental refresh', async (t) => {
  const f = fixture(t),
    file = join(f.env.OBELISK_CODEX_ROOT, 'ordered.jsonl');
  const texts = Array.from({ length: 42 }, (_, i) => 'Step ' + i);
  writeFileSync(file, line({ type: 'session_meta', payload: { id: 'ordered', cwd: join(f.temp, 'A') } }));
  const add = (message) =>
    appendFileSync(
      file,
      line({
        type: 'event_msg',
        timestamp: '2026-11-08T12:00:00Z',
        payload: { type: 'user_message', message },
      }),
    );
  const received = [];
  const adapter = {
    recipe: 'native-order',
    async run(p) {
      received.push(...p.evidence.map((u) => u.text));
      const claims = p.evidence
        .map((u, i) => ({
          id: 'c' + i,
          e: u.e,
          anchor: 'Step',
          topic: 'steps',
          quote: u.text,
          authority: 'attributed_report',
          stance: 'reported',
        }))
        .reverse();
      return { model: 'fixture', usage: {}, raw: JSON.stringify({ ...empty(), claims }) };
    },
  };
  texts.slice(0, 36).forEach(add);
  const a = f.sync('A', 'build');
  await graphMain('extract', args(a), adapter);
  texts.slice(36).forEach(add);
  f.sync('A');
  await graphMain('extract', args(a), adapter);
  assert.deepEqual(received, texts);
  const q = join(f.temp, 'order.mjs');
  writeFileSync(
    q,
    `export default ({graph:g})=>{
    let versions=[],cursor;
    do {const page=g.claimHistory('steps',{limit:11,cursors:{versions:cursor}}).versions;
      versions.push(...page.items.map(r=>r.excerpt));cursor=page.nextCursor;} while(cursor);
    return versions;
  }`,
  );
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [runner, '--graph', a.history, q])), texts);
});

test('budgeted update merges only the two affected components and preserves unrelated rows', async (t) => {
  const f = fixture(t),
    file = join(f.env.OBELISK_CODEX_ROOT, 'scope.jsonl');
  writeFileSync(file, line({ type: 'session_meta', payload: { id: 'scope', cwd: join(f.temp, 'A') } }));
  const append = (day, message) =>
    appendFileSync(
      file,
      line({ type: 'event_msg', timestamp: day + 'T12:30:00Z', payload: { type: 'user_message', message } }),
    );
  for (const name of ['Alpha', 'Beta', 'Archive', 'Extra']) append('2026-12-31', name);
  const a = { ...f.sync('A', 'build'), graph: join(f.temp, 'view.sqlite') };
  const adapter = {
    recipe: 'affected-components',
    async run(p) {
      const out = empty();
      for (const u of p.evidence) {
        const name = u.text.split(' ')[0],
          id = 'c' + out.claims.length;
        out.claims.push({
          id,
          e: u.e,
          quote: u.text,
          anchor: name,
          topic: name,
          authority: 'user_decision',
          stance: 'adopted',
        });
        out.entities.push({ id: 'n' + out.entities.length, e: u.e, name });
        if (u.text.includes('joined')) {
          const beta = p.known.find((c) => c.kind === 'claim' && c.anchor === 'Beta');
          out.relations.push({ from: beta.id, to: id, e: u.e, quote: u.text, type: 'same_topic' });
        }
      }
      return { model: 'fixture', usage: {}, raw: JSON.stringify(out) };
    },
  };
  let last;
  t.mock.method(console, 'log', (json) => {
    last = JSON.parse(json);
  });
  const update = async (limit = 2) => {
    await graphMain('update', args(a, limit), adapter);
    return last;
  };
  const status = async () => {
    await graphMain('status', args(a).slice(0, 4));
    return last;
  };
  assert.equal((await update()).crystals.scanned_claims, 4);
  assert.equal((await status()).query_ready, true);
  const stable = () =>
    query(
      a.graph,
      `SELECT b.rowid,b.*,f.rowid FROM crystal_basis b
      JOIN graph_fts f ON f.topic=b.topic WHERE b.topic='Archive'`,
    );
  const before = stable();
  assert.equal(before.length, 1);
  append('2027-01-01', 'Alpha joined Beta');
  f.sync('A');
  await assert.rejects(update(0), /budget/);
  const pending = await status();
  assert.equal(pending.status, 'current');
  assert.equal(pending.query_ready, false);
  assert.equal(pending.crystal_state.current, false);
  const result = await update();
  assert.equal(result.append, true);
  assert.equal(result.crystals.incremental, true);
  assert.equal(result.crystals.scanned_claims, 3);
  assert.equal(query(a.graph, 'SELECT count(DISTINCT cluster) n FROM crystal_partition')[0].n, 3);
  assert.deepEqual(stable(), before);
  assert.equal(
    query(a.graph, "SELECT event_time FROM graph_fts WHERE kind='entity' AND name='Alpha'")[0].event_time,
    '2027-01-01T12:30:00.000Z',
  );
  assert.deepEqual((await status()).buckets, [
    { bucket: '2026-12-31', count: 4 },
    { bucket: '2027-01-01', count: 1 },
  ]);
  assert.equal((await update(0)).crystals.scanned_claims, 0);
  assert.equal((await status()).query_ready, true);
});

test('late parent changes source independence without a new claim; lag never publishes stale conclusions', async (t) => {
  const f = fixture(t);
  function add(id, text, parent) {
    const file = join(f.env.OBELISK_PENGUIN_ROOT, id + '.jsonl');
    writeFileSync(
      file,
      line({
        type: 'session_meta',
        payload: { session_id: id, workspace: join(f.temp, 'A'), parent_session_id: parent },
      }),
    );
    if (text)
      appendFileSync(
        file,
        line({
          type: 'model_msg',
          timestamp: '2026-12-10T12:00:00Z',
          payload: { type: 'message', role: 'user', text },
        }),
      );
  }
  add('a', 'Adopt the format in staging.');
  add('b', 'Use the format in production.');
  add('c', 'Approve the format for offline work.', 'p');
  const a = f.sync('A', 'build');
  const adapter = {
    recipe: 'late-parent',
    async run(p) {
      const claims = p.evidence.map((u, i) => ({
        id: 'c' + i,
        e: u.e,
        quote: u.text,
        topic: 'format',
        anchor: 'archive',
        authority: 'user_decision',
        stance: 'adopted',
      }));
      const syntheses =
        claims.length === 3
          ? [{ members: claims.map((c) => c.id), conclusion: 'Approved in staging, production and offline.' }]
          : [];
      return { model: 'fixture', usage: {}, raw: JSON.stringify({ ...empty(), claims, syntheses }) };
    },
  };
  let output;
  t.mock.method(console, 'log', (json) => {
    output = JSON.parse(json);
  });
  const groups = () =>
    JSON.parse(query(a.graph, "SELECT detail FROM crystal_basis WHERE topic='format'")[0].detail).groups;
  await graphMain('update', args(a), adapter);
  assert.equal(groups(), 2);
  add('p');
  f.sync('A');
  await graphMain('update', args(a), adapter);
  assert.equal(groups(), 3);
  const [version] = query(a.graph, 'SELECT id,signature FROM crystal_version');
  const cold = { ...a, graph: join(f.temp, 'clean.sqlite') };
  await graphMain('update', args(cold), adapter);
  assert.equal(query(cold.graph, 'SELECT signature FROM crystal_version')[0].signature, version.signature);
  const flags = args(a).slice(0, 4);
  const rankScript = join(f.temp, 'rank.mjs');
  writeFileSync(
    rankScript,
    "export default ({graph})=>graph.searchGraph('format',{kind:'crystal'}).items[0].rank",
  );
  const rank = () => JSON.parse(execFileSync(process.execPath, [runner, '--graph', a.history, rankScript]));
  const initialRank = rank();
  assert.ok(initialRank < 0);
  await graphMain('crystal', ['confirm', '--id', version.id, ...flags]);
  assert.equal(rank(), initialRank * 1.1);
  add('new', 'Review the format.');
  f.sync('A');
  await assert.rejects(graphMain('update', args(a, 0), adapter), /budget/);
  await graphMain('crystal', ['list', ...flags]);
  assert.deepEqual(output, []);
  await graphMain('crystal', ['show', '--id', version.id, ...flags]);
  assert.equal(output.reevaluation.pending, true);
  await graphMain('crystal', ['list', '--include', 'all', ...flags]);
  assert.equal(output[0].id, version.id);
  // A deliberate rebuild of the same file for a different archive must not
  // disclose any prior-generation material through graphSql or FTS.
  const writer = new DatabaseSync(a.graph);
  writer.exec(
    "CREATE TABLE synthesis_attempt(id INTEGER PRIMARY KEY,recipe TEXT,input TEXT,answer TEXT,error TEXT); INSERT INTO synthesis_attempt VALUES(1,'fixture','old input','old answer',NULL)",
  );
  writer.close();
  const b = f.sync('B', 'build');
  await graphMain('build', ['--history', b.history, '--graph', a.graph]);
  for (const table of [
    'extraction_attempt',
    'extraction_cache',
    'extraction_endpoint',
    'synthesis_attempt',
    'synthesis_proposal',
    'crystal_partition',
    'crystal_version',
    'crystal_member',
    'crystal_review',
    'claim_locator',
    'graph_fts',
    'graph_fts_key',
    'extraction_gap',
  ]) {
    assert.equal(query(a.graph, 'SELECT count(*) n FROM ' + table)[0].n, 0, table);
  }
});

test('455 numbered MAB facts retain their original spans in at most 20 packets', async (t) => {
  const f = fixture(t);
  const rows = gunzipSync(readFileSync(join(root, 'test/fixtures/mab-facts.jsonl.gz')))
    .toString('utf8')
    .trimEnd()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s));
  rows[0].payload.workspace = join(f.temp, 'A');
  writeFileSync(join(f.env.OBELISK_PENGUIN_ROOT, 'facts.jsonl'), rows.map(line).join(''));
  const facts = rows.slice(1).map((r) => r.payload.text);
  assert.equal(facts.length, 455);
  const a = f.sync('A', 'build');
  const texts = [];
  let count = 0;
  const adapter = {
    recipe: 'numbered-facts',
    async run(p) {
      count++;
      assert.ok(p.evidence.length <= 32);
      const draft = empty();
      if (count === 1) {
        for (const u of p.evidence.filter((u) => u.text.includes('city')).slice(0, 2))
          draft.entities.push({ id: 'n1', name: 'city', e: u.e });
      }
      for (const u of p.evidence) {
        assert.equal(u.start, 0);
        assert.equal(u.document, undefined);
        texts.push(u.text);
      }
      return { model: 'fixture', raw: JSON.stringify(draft), usage: {} };
    },
  };
  await graphMain('extract', args(a, 20), adapter);
  assert.deepEqual(texts, facts);
  assert.ok(count <= 20);
  t.diagnostic(facts.length + ' numbered facts in ' + count + ' packets');
  const mentions = query(a.graph, 'SELECT entity,stable_ref FROM mention');
  assert.equal(mentions.length, 2);
  assert.equal(mentions[0].entity, mentions[1].entity);
  assert.notEqual(mentions[0].stable_ref, mentions[1].stable_ref);
  assert.deepEqual(JSON.parse(query(a.graph, 'SELECT gaps FROM extraction_state')[0].gaps), []);
});
