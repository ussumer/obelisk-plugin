import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  chmodSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
const skill = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));
const line = (x) => JSON.stringify(x) + '\r\n';
const stamp = '2026-10-31T23:30:00Z',
  later = '2026-11-01T01:00:00Z';
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

test('native contributions, local withdrawals, adjudication and a frozen phase', async () => {
  const root = mkdtempSync(join(tmpdir(), 'review-')),
    work = join(root, 'work');
  try {
    mkdirSync(work);
    const env = { ...process.env, OBELISK_DATA_HOME: join(root, 'data') };
    for (const source of ['CLAUDE', 'CODEX', 'DSH', 'PENGUIN']) {
      const path = join(root, source);
      mkdirSync(path);
      env['OBELISK_' + source + '_ROOT'] = path;
    }
    const stub = join(root, 'model.mjs');
    function proposals(packet) {
      if (packet.members)
        return {
          members: packet.members.map((m) => m.id),
          conclusion:
            'The bundle choice for ' +
            packet.topic +
            ' has compiler and integration evidence for the tested artifacts only.',
        };
      const claims = packet.evidence
        .filter((u) => /release|logging|copied|aliascheck/.test(u.text))
        .map((u, i) => ({
          id: 'c' + i,
          e: u.e,
          quote: u.text,
          anchor: u.text.startsWith('Replace ') ? 'package' : 'bundle',
          topic: u.text.match(/release|logging|copied|aliascheck/)[0],
          authority:
            u.speaker === 'tool'
              ? 'tool_fact'
              : /^(?:Keep|Replace) /.test(u.text)
                ? 'user_decision'
                : 'attributed_report',
          stance:
            u.speaker === 'tool' ? 'observed' : /^(?:Keep|Replace) /.test(u.text) ? 'adopted' : 'reported',
        }));
      const next = claims.find((c) => c.quote.startsWith('Replace ')),
        prior = [...packet.known, ...claims].find(
          (c) => c.anchor === 'bundle' && c.topic === 'release' && c.stance === 'adopted',
        );
      return {
        claims,
        syntheses: ['release', 'logging'].flatMap((topic) => {
          const members = [...packet.known, ...claims]
            .filter((c) => c.topic === topic && (c.kind === 'claim' || c.quote))
            .map((c) => c.id);
          return members.length >= 3
            ? [
                {
                  members,
                  conclusion:
                    'The bundle choice for ' +
                    topic +
                    ' has compiler and integration evidence for the tested artifacts only.',
                },
              ]
            : [];
        }),
        entities: [],
        relations:
          next && prior
            ? [{ from: prior.id, to: next.id, type: 'replaces', e: next.e, quote: next.quote }]
            : [],
        dependencies: [],
      };
    }
    writeFileSync(
      stub,
      'const propose=' +
        proposals.toString() +
        ';globalThis.fetch=async (_,opts)=>{const packet=JSON.parse(JSON.parse(opts.body).messages[1].content);return Response.json({model:"deepseek-v4.1-flash",choices:[{finish_reason:"stop",message:{content:JSON.stringify(propose(packet))}}]})};',
    );
    const offline = join(root, 'offline.mjs');
    writeFileSync(offline, "globalThis.fetch=()=>{throw Error('unexpected network request')}");
    const invoke = (args, model = false) =>
      execFileSync(process.execPath, ['--import', pathToFileURL(model ? stub : offline).href, cli, ...args], {
        cwd: work,
        env: model
          ? {
              ...env,
              OBELISK_EXTRACT_BASE_URL: 'https://fixture.invalid/v1',
              OBELISK_EXTRACT_MODEL: 'fixture',
              OBELISK_EXTRACT_KEY: 'fixtureonly',
            }
          : env,
        stdio: 'pipe',
      });
    const manage = (...args) =>
      JSON.parse(invoke(['graph', ...args], args[0] === 'extract' || args[1] === 'synthesize'));
    const extract = (...extra) => {
      const result = manage('extract', '--max-calls', '30', ...extra);
      manage('crystal', 'synthesize', '--max-calls', '30', ...extra);
      return result;
    };
    const crystals = (action, ...opts) => manage('crystal', action, ...opts);
    const q = join(root, 'q.mjs');
    writeFileSync(q, 'export default ({sql})=>sql("select max(seq) from ingest_changes")');
    const sync = () => execFileSync(process.execPath, [skill, q], { cwd: work, env, stdio: 'pipe' });
    const decision = (topic) => 'Keep bundle for ' + topic + ' for this cycle.';
    const cx = join(root, 'CODEX', 'owner.jsonl');
    writeFileSync(
      cx,
      line({ type: 'session_meta', payload: { id: 'owner', cwd: work } }) +
        ['release']
          .map((topic) =>
            line({
              type: 'response_item',
              timestamp: stamp,
              payload: { type: 'message', role: 'user', content: [{ text: decision(topic) }] },
            }),
          )
          .join(''),
    );
    writeFileSync(
      join(root, 'CODEX', 'logging.jsonl'),
      line({ type: 'session_meta', payload: { id: 'logging-owner', cwd: work } }) +
        line({
          type: 'event_msg',
          payload: { type: 'user_message', message: decision('logging') },
        }),
    );
    function observation(id, cmd, output) {
      writeFileSync(
        join(root, 'PENGUIN', id + '.jsonl'),
        line({ type: 'session_meta', payload: { session_id: id, workspace: work } }) +
          line({
            type: 'model_msg',
            timestamp: stamp,
            payload: { type: 'tool_call', tool_call_id: id, name: 'exec_command', arguments: { cmd } },
          }) +
          line({
            type: 'model_msg',
            timestamp: later,
            payload: { type: 'tool_call_output', tool_call_id: id, output },
          }),
      );
    }
    writeFileSync(
      join(root, 'CODEX', 'alias.jsonl'),
      line({ type: 'session_meta', payload: { id: 'alias-owner', cwd: work } }) +
        line({
          type: 'event_msg',
          timestamp: stamp,
          payload: { type: 'user_message', message: decision('aliascheck') },
        }),
    );
    for (const [i, input] of ['project', './project/tsconfig.json'].entries())
      observation(
        'alias' + i,
        'tsc --noEmit -p ' + input,
        'Compiler checked aliascheck bundle in ' + (i + 10) + ' ms.',
      );
    for (const topic of ['release', 'logging']) {
      if (topic === 'logging') {
        const sessionId = 'multi-result';
        const record = (role, content, timestamp) =>
          line({ type: role, sessionId, cwd: work, timestamp, message: { role, content } });
        writeFileSync(
          join(root, 'CLAUDE', sessionId + '.jsonl'),
          record(
            'assistant',
            [
              {
                type: 'tool_use',
                id: 'compiler',
                name: 'Bash',
                input: { command: 'tsc --noEmit -p logging/tsconfig.json' },
              },
            ],
            stamp,
          ) +
            record(
              'user',
              [
                { type: 'tool_result', tool_use_id: 'unrelated', content: 'Other output.' },
                {
                  type: 'tool_result',
                  tool_use_id: 'compiler',
                  content: 'Compiler accepted the logging bundle.',
                },
              ],
              later,
            ),
        );
      } else
        observation(
          topic + '-a',
          'tsc --noEmit -p ' + topic + '/tsconfig.json',
          'Compiler accepted the ' + topic + ' bundle.',
        );
      observation(
        topic + '-b',
        'node --test ' + topic + '/wire.test.mjs',
        'Integration test passed for ' + topic + ' bundle.',
      );
    }
    for (let i = 0; i < 3; i++)
      observation('copy' + i, 'node --test copy' + i + '/test.mjs', 'One copied bundle observation.');
    // Three different session IDs and paraphrases of the same document are not primary evidence.
    for (let i = 0; i < 3; i++)
      writeFileSync(
        join(root, 'PENGUIN', 'retelling' + i + '.jsonl'),
        line({ type: 'session_meta', payload: { session_id: 'retelling' + i, workspace: work } }) +
          line({
            type: 'model_msg',
            timestamp: stamp,
            payload: {
              type: 'message',
              role: 'user',
              text: 'Retelling ' + i + ' of the copied bundle report.',
            },
          }),
      );
    writeFileSync(
      join(root, 'PENGUIN', 'orphan-result.jsonl'),
      line({ type: 'session_meta', payload: { session_id: 'orphan', workspace: work } }) +
        line({
          type: 'model_msg',
          timestamp: stamp,
          payload: {
            type: 'tool_call_output',
            tool_call_id: 'copy0',
            output: 'Unmatched copied bundle result.',
          },
        }),
    );
    const dsh = join(root, 'DSH', 'child');
    mkdirSync(dsh);
    const gen = (v) =>
      line({ type: 'session', id: 'child', version: v, cwd: work, isSeeded: true, parentSession: 'parent' }) +
      line({
        type: 'user/message',
        seq: 0,
        data: { content: [{ type: 'text', text: 'Keep copied bundle for a release.' }] },
      }) +
      line({ type: 'session/end-seed', seq: 1, data: { inherited: true } }) +
      line({
        type: 'user/message',
        seq: 2,
        timestamp: stamp,
        data: { content: [{ type: 'text', text: 'Archive of release bundle generation ' + v + '.' }] },
      });
    writeFileSync(join(dsh, 'session.v2.jsonl'), gen(2));
    const side = join(root, 'CLAUDE', 'owner', 'workflows');
    mkdirSync(side, { recursive: true });
    writeFileSync(
      join(root, 'CLAUDE', 'owner.jsonl'),
      line({
        sessionId: 'owner',
        cwd: work,
        type: 'user',
        message: { role: 'user', content: 'Owner record.' },
      }),
    );
    const workflow = (i) =>
      JSON.stringify({
        runId: 'step',
        result: 'Workflow records release bundle revision ' + i + '.',
        timestamp: later,
      });
    writeFileSync(join(side, 'run.json'), workflow(1));
    sync();
    manage('build');
    extract();
    crystals('sync');
    const listed = crystals('list');
    assert.deepEqual(listed.map((x) => x.topic).sort(), ['logging', 'release']);
    const first = listed.find((x) => x.topic === 'release'),
      other = listed.find((x) => x.topic === 'logging');
    const detail = crystals('show', '--id', first.id);
    assert.equal(first.groups_count, 3);
    assert.equal(detail.members.filter((m) => m.group).length, 3);
    const history = join(
      root,
      'data',
      'projects',
      createHash('sha256').update(work).digest('hex'),
      'history.sqlite',
    );
    assert.equal(manage('status').crystals.unknown_time, 1);
    assert.ok(manage('status').claims.unknown_time >= 1);
    assert.equal(crystals('list', '--after', '2026-10-01').length, 1);
    const check = new DatabaseSync(join(history, '..', 'graph.sqlite'), { readOnly: true });
    try {
      const discarded = JSON.parse(
        check.prepare("select detail from crystal_basis where topic='copied'").get().detail,
      );
      const sameProject = JSON.parse(
        check.prepare("select detail from crystal_basis where topic='aliascheck'").get().detail,
      );
      assert.equal(sameProject.groups, 2);
      assert.equal(sameProject.members.filter((m) => m.origin?.channel === 'artifact').length, 2);
      assert.equal(discarded.groups, 1);
      assert.equal(discarded.members.filter((m) => m.origin === null).length, 4);
    } finally {
      check.close();
    }
    const graphDb = new DatabaseSync(join(history, '..', 'graph.sqlite'));
    const historyDb = new DatabaseSync(history, { readOnly: true });
    try {
      graphDb.exec('SAVEPOINT labels; DELETE FROM crystal_watermark');
      const alias = graphDb
        .prepare("SELECT id FROM claim_version WHERE topic='aliascheck' ORDER BY id")
        .all();
      graphDb.prepare("UPDATE claim_version SET topic='z-alias' WHERE id=?").run(alias[0].id);
      graphDb
        .prepare("INSERT INTO graph_relation VALUES('alias-link','memory_link','same_topic',?,?, '')")
        .run(alias[0].id, alias[1].id);
      const { reconcileCrystals } = await import('../skills/history-research/scripts/graph/crystals.js');
      reconcileCrystals(historyDb, graphDb, graphDb.prepare('SELECT H FROM extraction_state').get().H);
      const merged = JSON.parse(
        graphDb.prepare("SELECT detail FROM crystal_basis WHERE topic='aliascheck'").get().detail,
      );
      assert.equal(merged.members.length, alias.length);
    } finally {
      graphDb.exec('ROLLBACK TO labels; RELEASE labels');
      graphDb.close();
      historyDb.close();
    }
    for (const m of detail.members) {
      for (const s of m.citations) {
        const raw = JSON.parse(invoke(['resolve', history, s.stable_ref]));
        const field = JSON.parse(s.path).reduce((v, k) => v[k], raw);
        assert.equal(field.slice(s.start, s.start + s.excerpt.length), s.excerpt);
      }
      if (m.origin?.channel === 'artifact' && m.origin.target.endsWith('tsconfig.json'))
        assert.match(invoke(['resolve', history, m.origin.proof]).toString(), /tsc --noEmit/);
    }
    assert.equal(
      crystals('confirm', '--id', first.id, '--text', 'Initial release review').status,
      'confirmed',
    );
    const revised = crystals('confirm', '--id', first.id, '--text', 'Reviewed release evidence');
    assert.equal(revised.status, 'confirmed');
    assert.equal(revised.conclusion, 'Reviewed release evidence');
    assert.equal(revised.history.at(-1).action, 'edit-confirm');
    assert.equal(revised.history.at(-1).text, revised.conclusion);
    assert.throws(() => crystals('confirm', '--id', first.id), /current unreviewed version/);
    assert.throws(() => crystals('dismiss', '--id', first.id), /current unreviewed version/);
    assert.equal(
      crystals('dismiss', '--id', other.id, '--text', 'Insufficient operational relevance').status,
      'dismissed',
    );
    const dismissed = crystals('show', '--id', other.id);
    const directory = join(root, 'before');
    manage('freeze', '--out', directory, '--phase', 'before');
    const early = manage(
      'status',
      '--snapshot',
      directory,
      '--after',
      '2026-10-31',
      '--before',
      '2026-11-02',
      '--bucket',
      'week',
    );
    const overviewScript = join(root, 'graph-overview.mjs');
    writeFileSync(
      overviewScript,
      'export default ({graph:g})=>{const list=g.graphOverview().confirmed.items;return [list,g.searchGraph("Reviewed release evidence",{kind:"crystal"}).items,g.drillDown(list[0].id,{limit:100}).evidence.items]}',
    );
    const [confirmed, crystalHits, witnesses] = JSON.parse(
      execFileSync(
        process.execPath,
        [process.env.M4_INSTALLED_RUNNER ?? skill, '--snapshot', directory, overviewScript],
        { cwd: work, env, stdio: 'pipe' },
      ),
    );
    assert.deepEqual(
      confirmed.map((v) => v.id),
      [first.id],
    );
    assert.ok(
      crystalHits.some(
        (h) => h.id === first.id && h.status === 'confirmed' && h.excerpt === 'Reviewed release evidence',
      ),
    );
    assert.ok(witnesses.some((s) => s.role === 'provenance'));
    assert.equal(early.phase, 'before');
    assert.equal(early.crystals.buckets[0].bucket, '2026-W44');
    assert.equal(early.crystals.buckets[0].count, 1);
    assert.equal(early.claims.buckets.length, 1);
    assert.ok(early.unknown_time > 0);
    assert.equal(manage('status', '--before', later).crystals.buckets.length, 0);
    assert.equal(
      manage('status', '--after', later, '--bucket', 'month').crystals.buckets[0].bucket,
      '2026-11',
    );
    const files = ['history.sqlite', 'graph.sqlite', 'phase.json'].map((f) => join(directory, f)),
      hashes = files.map(sha);
    // Exercise each M1 change independently, retaining the old bytes after every retirement.
    let prior = first.id;
    for (const change of [
      () =>
        appendFileSync(
          cx,
          line({
            type: 'event_msg',
            timestamp: stamp,
            payload: { type: 'user_message', message: decision('release') },
          }),
        ),
      () => writeFileSync(join(dsh, 'session.v3.jsonl'), gen(3)),
      () => writeFileSync(join(side, 'run.json'), workflow(2)),
    ]) {
      change();
      sync();
      manage('refresh');
      assert.equal(crystals('show', '--id', prior).status, 'stale');
      assert.equal(crystals('list').length, 0);
      const update = extract();
      assert.equal(update.crystals.touched.length, 1);
      const replacement = crystals('reevaluate', '--id', prior).reevaluation.current;
      assert.notEqual(prior, replacement);
      assert.equal(crystals('show', '--id', replacement).status, 'unreviewed');
      writeFileSync(overviewScript, 'export default ({graph:g})=>g.graphOverview()');
      const overview = JSON.parse(
        execFileSync(process.execPath, [skill, '--graph', overviewScript], { cwd: work, env }),
      );
      assert.deepEqual(
        overview.unreviewed.items.map((v) => v.id),
        [replacement],
      );
      assert.equal(
        overview.staleCount,
        crystals('list', '--include', 'all').filter((v) => v.status === 'stale').length,
      );
      assert.ok(overview.staleCount > 0);
      assert.equal(crystals('confirm', '--id', replacement).status, 'confirmed');
      prior = replacement;
      const cold = join(root, 'cold-' + replacement + '.sqlite');
      manage('build', '--graph', cold);
      extract('--graph', cold);
      crystals('sync', '--graph', cold);
      assert.equal(
        crystals('list', '--graph', cold).find((v) => v.topic === 'release').signature,
        crystals('show', '--id', prior).signature,
      );

      assert.deepEqual(crystals('show', '--id', other.id), dismissed);
    }
    manage('build');
    extract();
    assert.equal(crystals('list').length, 1);
    assert.equal(crystals('show', '--id', other.id).status, 'dismissed');
    assert.deepEqual(
      manage(
        'status',
        '--snapshot',
        directory,
        '--after',
        '2026-10-31',
        '--before',
        '2026-11-02',
        '--bucket',
        'week',
      ),
      early,
    );
    assert.equal(crystals('list', '--snapshot', directory)[0].conclusion, 'Reviewed release evidence');
    for (const m of detail.members)
      for (const citation of m.citations) {
        assert.deepEqual(
          invoke(['resolve', files[0], citation.stable_ref]),
          invoke(['resolve', history, citation.stable_ref]),
        );
      }
    // A replacement may drop support below threshold without deleting an old byte.
    appendFileSync(
      cx,
      line({
        type: 'event_msg',
        timestamp: '2026-12-01T12:00:00Z',
        payload: { type: 'user_message', message: 'Replace bundle with package as release.' },
      }),
    );
    sync();
    manage('refresh');
    extract();
    const reduced = crystals('reevaluate', '--id', prior);
    assert.equal(reduced.status, 'stale');
    assert.equal(reduced.reevaluation.groups, 2);
    assert.equal(reduced.reevaluation.current, null);
    assert.ok(reduced.reevaluation.relations.some((e) => e.type === 'replaces' && e.citations.length));
    assert.deepEqual(crystals('show', '--id', other.id), dismissed);
    // Drop and re-offer the same propositions under another M2 recipe. Persist
    // the dismissal even though the new recipe produces different claim IDs.
    const { graphMain } = await import('../skills/history-research/scripts/graph/cli.js');
    const options = [
      '--history',
      history,
      '--graph',
      join(history, '..', 'graph.sqlite'),
      '--max-calls',
      '30',
    ];
    for (const [recipe, fn] of [
      ['empty', () => ({ claims: [], entities: [], relations: [], dependencies: [] })],
      ['new-aliases', proposals],
    ]) {
      await graphMain('extract', options, {
        recipe,
        async run(p) {
          return { model: 'fixture', raw: JSON.stringify(fn(p)), usage: {} };
        },
      });
    }
    manage('crystal', 'synthesize', '--max-calls', '30');
    assert.equal(crystals('list').length, 0);
    assert.equal(crystals('show', '--id', other.id).reevaluation.current, other.id);
    assert.deepEqual(crystals('show', '--id', other.id).history, dismissed.history);
    assert.deepEqual(files.map(sha), hashes);
    assert.throws(() => crystals('sync', '--snapshot', directory));
    assert.throws(() => manage('refresh', '--history', files[0], '--graph', files[1]));
    assert.throws(() => manage('freeze', '--out', directory, '--phase', 'overwrite'));
    const corrupted = join(root, 'bad-phase');
    mkdirSync(corrupted);
    for (const name of ['history.sqlite', 'graph.sqlite', 'phase.json'])
      copyFileSync(join(directory, name), join(corrupted, name));
    chmodSync(join(corrupted, 'graph.sqlite'), 0o644);
    appendFileSync(join(corrupted, 'graph.sqlite'), 'tampered');
    assert.throws(() => crystals('list', '--snapshot', corrupted), /digest/);
    assert.deepEqual(files.map(sha), hashes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('frozen GCC graph retains its eight prior claims, two dependencies and no crystal', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'frozen-gcc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('tar', [
    'xzf',
    fileURLToPath(new URL('../eval/graph-rewrite/v5-frozen.tar.gz', import.meta.url)),
    '-C',
    dir,
  ]);
  const db = new DatabaseSync(join(dir, 'phase/graph.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('select count(*) n from claim_version').get().n, 8);
    assert.equal(db.prepare('select count(*) n from memory_link').get().n, 2);
    assert.equal(db.prepare('select count(*) n from crystal_version').get().n, 0);
  } finally {
    db.close();
  }
});
