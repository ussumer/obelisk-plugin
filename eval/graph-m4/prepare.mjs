// Rebuild a paired M3 phase from the unchanged M0 history/manifest, via the installed management module.
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { mock } from './proposals.mjs';
const [runner, base, phase, destination] = process.argv.slice(2);
const { graphMain } = await import(pathToFileURL(join(dirname(runner), 'graph', 'cli.js')).href);
const history = join(base, 'frozen', phase, 'A', 'history.sqlite'),
  graph = join(base, phase + '-work.sqlite');
const db = new DatabaseSync(history, { readOnly: true });
const workspace = db.prepare('SELECT workspace FROM archive_space').get().workspace;
db.close();
const flags = [
  '--history',
  history,
  '--graph',
  graph,
  '--workspace',
  workspace,
  '--manifest',
  join(base, 'summary.json'),
];
await graphMain('build', flags);
await graphMain('extract', [...flags, '--max-calls', '20'], {
  recipe: 'm0-validated-fixture',
  async run(p) {
    return { model: 'fixture', raw: JSON.stringify(mock(p)), usage: {} };
  },
});
await graphMain('crystal', ['sync', ...flags]);
await graphMain('freeze', [...flags, '--phase', phase, '--out', destination]);
