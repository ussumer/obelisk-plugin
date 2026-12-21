// Exercise the package exactly as Penguin sees it, including the files it
// copies to Agent State. Never point the test agent at the user's history.
import assert from 'node:assert/strict';
import { agentStateDir, installPlugin, readLibraryPackage } from '@prismshadow/penguin-core';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function checkInstallation(bundle, home) {
  const plugin = readLibraryPackage(realpathSync(bundle));
  const { modules } = JSON.parse(readFileSync(join(bundle, 'ifaces.json'), 'utf8'));
  for (const entries of Object.values(modules.HistoryPlugin.contributes)) {
    for (const { id } of entries) assert.ok(id.startsWith(plugin.packageName + '.'), id);
  }
  const skillText = readFileSync(join(bundle, 'skills/history-research/SKILL.md'), 'utf8');
  const [, metadata, body] = skillText.split(/^---\r?$/m);
  assert.match(metadata, /^description: [A-Za-z][ -~]+$/m);
  assert.doesNotMatch(metadata, /\p{Script=Han}/u);
  assert.match(body, /\p{Script=Han}/u);
  assert.equal(plugin.title, 'Obelisk');
  assert.ok(plugin.titleZh && plugin.descriptionZh && plugin.shortDescription && plugin.shortDescriptionZh);
  assert.equal(plugin.category, 'software-development');
  assert.equal(plugin.icon?.format, 'svg');
  assert.equal(plugin.icon.tint, true);
  assert.equal(plugin.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
  assert.ok(readFileSync(join(bundle, 'color-icon.svg'), 'utf8').includes('<svg'));
  assert.equal(plugin.modules, false);
  assert.deepEqual(plugin.quickStart.skills, ['history-research']);
  for (const prompt of [plugin.quickStart.prompt, plugin.quickStart.promptZh]) {
    assert.ok(prompt.includes('history-research') && prompt.includes('recent.mjs'));
  }

  const server = join(home, 'server');
  mkdirSync(server);
  await installPlugin(server, 'demo', 'reviewer', plugin);
  const state = agentStateDir(server, 'demo', 'reviewer');
  const skill = join(state, 'skills', 'history-research');
  const front = readFileSync(join(skill, 'SKILL.md'), 'utf8');
  assert.ok(front.includes(plugin.shortDescriptionZh) && front.includes(plugin.shortDescription));
  const hook = join(state, 'hooks', plugin.hooks.manifest.name);
  const manifest = JSON.parse(readFileSync(join(hook, 'hooks.json'), 'utf8'));
  assert.equal(manifest.user_prompt[0].command, 'sync.mjs');

  const cwd = join(home, 'workspace');
  mkdirSync(cwd);
  const env = { ...process.env, OBELISK_DATA_HOME: join(home, 'data'), PENGUIN_SESSION_ID: 'current' };
  for (const id of ['PENGUIN', 'CODEX', 'CLAUDE', 'DSH']) {
    delete env['OBELISK_' + id + '_ROOTS'];
    env['OBELISK_' + id + '_ROOT'] = join(home, id);
  }
  const run = (args, input) => execFileSync(process.execPath, args, { cwd, env, input, encoding: 'utf8' });
  const status = () => JSON.parse(run([join(skill, 'scripts', 'cli.js'), 'graph', 'status']));
  assert.equal(status().reason, 'missing_history');
  assert.ok(!existsSync(env.OBELISK_DATA_HOME));
  const log = join(env.OBELISK_PENGUIN_ROOT, '2026-12-01', 'history.jsonl');
  mkdirSync(dirname(log), { recursive: true });
  const request = 'Why did we keep SQLite?';
  writeFileSync(log, [
    { type: 'session_meta', payload: { session_id: 'previous', workspace: realpathSync(cwd) } },
    { type: 'model_msg', timestamp: '2026-12-01T12:00:00Z', payload: { type: 'text', role: 'user', text: request } },
    { type: 'model_msg', payload: { type: 'tool_call', name: 'read', tool_call_id: 'a', arguments: 'notes.txt' } },
  ].map((row) => JSON.stringify(row) + '\n').join(''));
  run([join(hook, 'sync.mjs')], JSON.stringify({ trace_path: log }));
  // Disable rediscovery. The query must find the record written by the hook.
  env.OBELISK_PENGUIN_ROOT = join(home, 'absent');
  const query = join(skill, 'scripts', 'query.mjs');
  const recent = JSON.parse(run([query, join(skill, 'examples', 'recent.mjs')]));
  assert.equal(recent.sessions.length, 1);
  assert.equal(recent.sessions[0].excerpt, request);
  const result = JSON.parse(run([query, join(skill, 'examples', 'research.mjs'), '--', 'SQLite']));
  assert.equal(result.evidence[0].ref, recent.sessions[0].stable_ref);
  assert.equal(result.evidence[0].text, request);
  const lookup = join(cwd, 'lookup.js');
  writeFileSync(lookup, `const [hit] = search(args[0], { contextLimit: 0 });
    return [hit.session.id, messages(hit.message.uuid).anchor.stable_ref,
      JSON.parse(raw(hit.message.uuid).text).payload.text];`);
  assert.deepEqual(JSON.parse(run([query, lookup, '--', 'SQLite'])),
    ['previous', recent.sessions[0].stable_ref, request]);
  const tools = join(cwd, 'tools.mjs');
  writeFileSync(tools, `export default ({ sql }) => sql(
    \`SELECT m.text,m.search_text,c.path,s.title,s.message_count FROM messages m
     JOIN tool_calls c ON c.message_uuid=m.uuid
     JOIN sessions s ON s.source=m.source AND s.id=m.session_id\`
  )`);
  assert.deepEqual(JSON.parse(run([query, tools])), [
    { text: null, search_text: 'read\nnotes.txt', path: '["payload"]', title: request, message_count: 2 },
  ]);
  const files = readdirSync(env.OBELISK_DATA_HOME, { recursive: true });
  assert.ok(files.some((name) => name.endsWith('history.sqlite')));
  assert.ok(!files.some((name) => name.endsWith('graph.sqlite')));
  assert.equal(status().reason, 'missing_graph');
  // Run the installed graph builder with a deterministic proposal, without a model or network.
  const { graphMain } = await import(pathToFileURL(join(skill, 'scripts', 'graph', 'cli.js')));
  const history = join(env.OBELISK_DATA_HOME, files.find(name => name.endsWith('history.sqlite')));
  await graphMain('update', ['--history', history, '--max-calls', '1'], {
    recipe: 'installed-package',
    async run(packet) {
      const unit = packet.evidence.find(u => u.text === request);
      const claim = { id: 'c1', e: unit.e, quote: request, anchor: 'SQLite', topic: 'storage',
        authority: 'attributed_report', stance: 'reported' };
      return { model: 'fixture', usage: {}, raw: JSON.stringify({
        claims: [claim], entities: [], relations: [], dependencies: [],
      }) };
    },
  });
  assert.equal(status().query_ready, true);
  writeFileSync(lookup, `const [hit] = graph.searchGraph('SQLite').items;
    const [proof] = graph.drillDown(hit.id).evidence.items;
    return [graphStatus.status, proof.stable_ref, JSON.parse(raw(proof.stable_ref).text).payload.text,
      graph.overview().topics.items[0].readEvidence];`);
  assert.deepEqual(JSON.parse(run([query, '--graph', lookup])), ['ready', recent.sessions[0].stable_ref, request, 1]);
  console.log(`Verified ${plugin.packageName}@${plugin.version} — card, icons, hook, CodeAct, cited search and Graph View`);
}
