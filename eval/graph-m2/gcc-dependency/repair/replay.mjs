// Re-score unedited real responses, including failed attempts, without a provider request.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { graphMain } from '../../../../skills/history-research/scripts/graph/cli.js';
import {
  prompt,
  recipe,
  hash,
  combinedRecipe,
  systemPrompt,
} from '../../../../skills/history-research/scripts/graph/extractor.js';
import { validate } from '../../../../skills/history-research/scripts/graph/validate.js';
const read = (f) => readFileSync(new URL(f, import.meta.url));
const attempts = JSON.parse(read('attempts.json')),
  previous = JSON.parse(read('../result.json'));
const reg = JSON.parse(read('../registration.json'));
const counts = [0, null, null, 1, 1, 2, 2];
for (const [i, a] of attempts.entries()) {
  assert.equal(
    a.packet.build,
    hash('graph-extract-v3-operational-prerequisites\n' + a.dispatch.model + '\n' + a.system),
  );
  if (a.sample === 'gcc') {
    assert.deepEqual(
      a.packet.evidence.map(({ document, ...unit }) => unit),
      previous.packet.evidence,
    );
    if (a.packet.evidence[0].document.text) assert.equal(a.packet.evidence[0].document.text, reg.source.text);
  }
  if (!a.response) {
    assert.equal(a.observed.error, 'Extraction endpoint HTTP 400');
    continue;
  }
  if (a.observed.error) {
    assert.throws(() => validate(a.response.content, a.packet), /Invalid extraction object/);
    continue;
  }
  assert.equal(validate(a.response.content, a.packet).edges.length, counts[i]);
}
for (const a of attempts.slice(-2)) {
  const gcc = a.sample === 'gcc';
  assert.equal(a.system, prompt);
  assert.equal(a.packet.build, recipe);
  const temp = mkdtempSync(join(tmpdir(), 'operational-replay-'));
  try {
    const history = join(temp, 'history.sqlite'),
      graph = join(temp, 'graph.sqlite');
    writeFileSync(history, gunzipSync(read(gcc ? '../history.sqlite.gz' : 'native-history.sqlite.gz')));
    const args = ['--history', history, '--graph', graph];
    await graphMain('build', args);
    let replays = 0;
    const adapter = {
      recipe,
      async run(packet) {
        assert.deepEqual(JSON.parse(JSON.stringify(packet)), a.packet);
        replays++;
        return {
          model: a.response.model,
          raw: a.response.content,
          usage: a.response.usage,
          finish: a.response.finish_reason,
        };
      },
    };
    if (gcc) {
      await graphMain('extract', [...args, '--max-calls', '1'], {
        recipe: previous.packet.build,
        async run(packet) {
          assert.deepEqual(JSON.parse(JSON.stringify(packet)), previous.packet);
          return {
            raw: previous.response.content,
            model: previous.response.model,
            usage: previous.response.usage,
          };
        },
      });
      await assert.rejects(graphMain('extract', [...args, '--max-calls', '0'], adapter), /budget/);
      const oldGraph = new DatabaseSync(graph, { readOnly: true });
      assert.equal(oldGraph.prepare('select count(*) as n from claim_version').get().n, 5);
      assert.equal(oldGraph.prepare('select count(*) as n from memory_link').get().n, 0);
      oldGraph.close();
    }
    await graphMain('extract', [...args, '--max-calls', '1'], adapter);
    await graphMain('extract', [...args, '--max-calls', '0'], adapter);
    assert.equal(replays, 1);
    const db = new DatabaseSync(graph, { readOnly: true });
    const edges = db.prepare('SELECT * FROM memory_link').all();
    const nodes = db.prepare('SELECT * FROM claim_version').all();
    const support = db.prepare('SELECT * FROM support').all();
    assert.equal(edges.length, 2);
    assert.equal(nodes.length, 3);
    const path = db
      .prepare(
        'SELECT a.from_id x,a.to_id y,b.to_id z FROM memory_link a JOIN memory_link b ON a.to_id=b.from_id',
      )
      .all();
    assert.equal(path.length, 1);
    const ordered = Object.values(path[0]).map((id) => nodes.find((n) => n.id === id));
    assert.deepEqual(
      ordered.map((n) => n.subject),
      gcc ? ['Checking', 'all-ld', 'all-libctf'] : ['Smoke testing', 'Bundle assembly', 'source inventory'],
    );
    const owner = gcc ? 'libctf' : 'renderer';
    assert.deepEqual(
      ordered.map((n) => n.condition),
      [owner, null, null],
    );
    assert.ok(ordered.every((n) => n.authority === 'attributed_report' && n.stance === 'prerequisite_state'));
    assert.ok(edges.every((edge) => edge.type === 'depends_on'));
    const witnesses = [a.packet.evidence[4], a.packet.evidence[1]];
    const raw = execFileSync(process.execPath, [
      fileURLToPath(new URL('../../../../trace.mjs', import.meta.url)),
      'resolve',
      history,
      witnesses[0].ref,
    ]);
    const field = JSON.parse(raw).payload[gcc ? 'text' : 'message'];
    if (gcc) assert.equal(field, reg.source.text);
    for (const s of support) {
      assert.equal(s.stable_ref, witnesses[0].ref);
      assert.equal(
        JSON.parse(s.path)
          .reduce((v, k) => v[k], JSON.parse(raw))
          .slice(s.start, s.start + s.excerpt.length),
        s.excerpt,
      );
    }
    witnesses.forEach((w, i) => {
      const edge = edges.find((e) => e.from_id === ordered[i].id && e.to_id === ordered[i + 1].id);
      assert.equal(edge.reason, w.text);
      assert.ok(support.some((s) => s.owner === edge.id && s.start === w.start && s.excerpt === w.text));
      if (i === 0)
        assert.ok(
          support.some(
            (s) =>
              s.owner === edge.id && s.excerpt === (gcc ? a.packet.evidence[2] : a.packet.evidence[3]).text,
          ),
        );
      if (gcc) {
        const start = reg.source.selected_range[0] + Buffer.byteLength(field.slice(0, w.start));
        assert.deepEqual([start, start + Buffer.byteLength(w.text)], i === 0 ? [439, 466] : [322, 367]);
      }
    });
    db.close();
    console.log(a.sample + ': 2/2 direct, 1/1 shared-ID path, no reverse/shortcut; all supports resolved.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Replay the deployed composition from empty databases. Check every published
// location against the archived bytes, including the non-operational control.
const ordinary = JSON.parse(read('ordinary.json'));
assert.deepEqual(JSON.parse(ordinary[0].response.content), {
  claims: [],
  entities: [],
  relations: [],
  dependencies: [],
});
for (const [i, a] of ordinary.slice(1).entries()) {
  const temp = mkdtempSync(join(tmpdir(), 'composed-replay-'));
  try {
    const history = join(temp, 'history.sqlite'),
      graph = join(temp, 'graph.sqlite');
    if (i === 0)
      writeFileSync(
        history,
        execFileSync('tar', [
          'xzOf',
          fileURLToPath(new URL('../../development-history.tar.gz', import.meta.url)),
          'obelisk/history.sqlite',
        ]),
      );
    else
      writeFileSync(history, gunzipSync(read(i === 1 ? '../history.sqlite.gz' : 'native-history.sqlite.gz')));
    const args = ['--history', history, '--graph', graph];
    await graphMain('build', args);
    const queue = i === 0 ? [a] : [a, attempts[i + 4]];
    const adapter = {
      recipe: combinedRecipe,
      async run(packet) {
        const saved = queue.shift();
        assert.ok(saved);
        assert.equal(systemPrompt(packet.build), saved.system);
        assert.deepEqual(JSON.parse(JSON.stringify(packet)), saved.packet);
        return {
          model: saved.response.model,
          raw: saved.response.content,
          usage: saved.response.usage,
          finish: saved.response.finish_reason,
        };
      },
    };
    if (i !== 0) {
      await assert.rejects(graphMain('extract', [...args, '--max-calls', '1'], adapter), /budget/);
      const partial = new DatabaseSync(graph, { readOnly: true });
      assert.equal(partial.prepare('select count(*) n from claim_version').get().n, 0);
      partial.close();
    }
    await graphMain('extract', [...args, '--max-calls', '1'], adapter);
    await graphMain('extract', [...args, '--max-calls', '0'], adapter);
    assert.equal(queue.length, 0);
    const db = new DatabaseSync(graph, { readOnly: true });
    const count = (t) => db.prepare('SELECT count(*) AS n FROM ' + t).get().n;
    assert.deepEqual(
      ['claim_version', 'mention', 'memory_link'].map(count),
      [
        [7, 8, 0],
        [8, 8, 2],
        [8, 9, 2],
      ][i],
    );
    assert.ok(
      db
        .prepare('SELECT authority FROM claim_version')
        .all()
        .every((c) => c.authority === 'attributed_report'),
    );
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM memory_link a JOIN memory_link b ON a.to_id=b.from_id').get().n,
      i ? 1 : 0,
    );
    const resolved = new Map();
    for (const s of db
      .prepare(
        'SELECT stable_ref,path,start,excerpt FROM support UNION ALL SELECT stable_ref,path,start,literal FROM mention',
      )
      .all()) {
      if (!resolved.has(s.stable_ref))
        resolved.set(
          s.stable_ref,
          JSON.parse(
            execFileSync(process.execPath, [
              fileURLToPath(new URL('../../../../trace.mjs', import.meta.url)),
              'resolve',
              history,
              s.stable_ref,
            ]),
          ),
        );
      const field = JSON.parse(s.path).reduce((v, k) => v[k], resolved.get(s.stable_ref));
      assert.equal(field.slice(s.start, s.start + s.excerpt.length), s.excerpt);
    }
    db.close();
    console.log(a.sample + ' verified ordinary recall, operational publication and every stored location.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
