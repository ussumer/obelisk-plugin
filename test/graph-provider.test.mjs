import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

test('compatible host endpoint, model and prompt identify the cached extraction', async (t) => {
  const received = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const bytes of req) data += bytes;
    received.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(data) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'served-version-42',
        choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const run = async (url, model, invoke = false) => {
    const program = [
      "import {configuredExtractor as x, recipe, requestCompletion} from './skills/history-research/scripts/graph/extractor.js'",
      invoke
        ? 'await x.run({build:recipe, evidence:[]}); await requestCompletion("synthesize", {}, {thinking:true})'
        : '',
      'console.log(x.recipe)',
    ].join('\n');
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program], {
      env: {
        PATH: process.env.PATH,
        OBELISK_EXTRACT_BASE_URL: url,
        OBELISK_EXTRACT_MODEL: model,
        OBELISK_EXTRACT_KEY: 'local-fixture',
      },
    });
    return stdout.trim();
  };
  const id = await run(base + '/v1', 'custom/model', true);
  assert.equal(await run(base + '/v1/', 'custom/model'), id);
  assert.notEqual(await run(base + '/v2', 'custom/model'), id);
  assert.notEqual(await run(base + '/v1', 'custom/model-2'), id);
  await assert.rejects(run('', '', true), /Set OBELISK_EXTRACT_BASE_URL/);
  assert.equal(received.length, 2);
  const [r] = received;
  assert.equal(r.path, '/v1/chat/completions');
  assert.equal(r.auth, 'Bearer local-fixture');
  assert.equal(r.body.model, 'custom/model');
  const format = r.body.response_format;
  assert.equal(format.type, 'json_schema');
  assert.equal(format.json_schema.strict, true);
  const schema = format.json_schema.schema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['claims', 'entities', 'relations', 'dependencies', 'syntheses']);
  for (const group of schema.required) {
    const rows = schema.properties[group];
    assert.equal(rows.type, 'array');
    assert.deepEqual(rows.items.required, Object.keys(rows.items.properties));
    assert.equal(rows.items.additionalProperties, false);
  }
  assert.deepEqual(received[1].body.response_format, { type: 'json_object' });
  assert.deepEqual(r.body.thinking, { type: 'disabled' });
  assert.equal(received[1].body.thinking, undefined);
  assert.ok(r.body.messages[0].content.includes('\n'));
  assert.ok(!r.body.messages[0].content.includes('\\n'));
});
