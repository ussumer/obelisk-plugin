import { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { graphMain } from './graph/cli.js';
import { ensureGeneration } from './store/generation.js';
import { prepareHistory } from './store/schema.js';
import { syncWorkspace } from './store/project.js';
import { track, refresh } from './store/refresh.js';
import { queryMain } from './query.js';
import { expand, resolveRef } from './archive.js';
import { openHistory } from './store/database.js';
import { callRecords, importDirectory, migratePenguinToolNames, resolve, search } from './store/trace.js';

import { sources } from './store/sources.js';

const [command, database, ...args] = process.argv.slice(2);
const arity = new Map([
  ['track', 1],
  ['migrate', 0],
  ['refresh', 0],
  ['import', 1],
  ['search', 1],
  ['call', 2],
  ['resolve', 1],
  ['expand', 1],
]);
let source;
if (args[0] === '--source' && ['search', 'call', 'import', 'track'].includes(command)) {
  source = args[1];
  args.splice(0, 2);
  if (!sources.includes(source)) throw new Error('Expected --source ' + sources.join('|'));
}
if (command === 'sync') {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      source: { type: 'string' },
      changed: { type: 'string', multiple: true },
      force: { type: 'boolean' },
    },
  });
  const file = syncWorkspace(process.cwd(), {
    source: values.source, changedPaths: values.changed, force: values.force,
  });
  console.log(JSON.stringify({ database: file }));
} else if (command === 'graph') {
  await graphMain(database, args);
} else if (command === 'query' || command === '--query') {
  await queryMain(process.argv.slice(command === 'query' ? 3 : 2));
} else if (!database || arity.get(command) !== args.length) {
  console.error(
    'Usage: node trace.mjs {sync [--source NAME] [--changed PATH ... | --force] | migrate DB | graph COMMAND [OPTIONS] | track DB [--source NAME] DIR | refresh DB | import DB [--source NAME] DIR | search DB [--source NAME] PHRASE | call DB [--source NAME] SESSION CALL_ID | resolve DB CITATION_JSON | expand DB CITATION_JSON | --query [DB] SCRIPT.js | query [DB] SCRIPT.mjs}',
  );
  process.exit(2);
} else if (command === 'refresh') {
  console.log(JSON.stringify(refresh(database)));
} else {
  if (command === 'search' || command === 'call') refresh(database);
  const mode = command === 'track' ? 'live' : ['import', 'migrate'].includes(command) ? 'write' : 'read';
  const db = openHistory(command === 'migrate' ? realpathSync(database) : database, mode);
  try {
    switch (command) {
      case 'migrate':
        db.exec('BEGIN IMMEDIATE');
        ensureGeneration(db);
        prepareHistory(db);
        migratePenguinToolNames(db);
        db.exec('COMMIT');
        break;
      case 'track':
        console.log(JSON.stringify(track(db, args[0], source)));
        break;
      case 'import':
        console.log(JSON.stringify({ added: importDirectory(db, args[0], source) }));
        break;
      case 'search':
        console.log(JSON.stringify(search(db, args[0], source)));
        break;
      case 'call':
        console.log(JSON.stringify(callRecords(db, args[0], args[1], source)));
        break;
      case 'expand':
        for (const bytes of expand(db, JSON.parse(args[0]))) process.stdout.write(bytes);
        break;
      case 'resolve':
        process.stdout.write(
          args[0].startsWith('obelisk://') ? resolveRef(db, args[0]) : resolve(db, JSON.parse(args[0])),
        );
        break;
    }
  } finally {
    db.close();
  }
}
