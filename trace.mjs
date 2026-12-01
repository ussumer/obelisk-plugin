import { DatabaseSync } from 'node:sqlite';
import { callRecords, importDirectory, resolve, search } from './src/trace.mjs';

import { sources } from './src/sources.mjs';

const [command, database, ...args] = process.argv.slice(2);
const arity = new Map([['import', 1], ['search', 1], ['call', 2], ['resolve', 1]]);
let source;
if (args[0] === '--source' && command !== 'resolve') {
  source = args[1];
  args.splice(0, 2);
  if (!sources.includes(source)) throw new Error('Expected --source penguin|codex|claude|dsh');
}
if (!database || arity.get(command) !== args.length) {
  console.error('Usage: node trace.mjs {import DB [--source NAME] DIR | search DB [--source NAME] PHRASE | call DB [--source NAME] SESSION CALL_ID | resolve DB CITATION_JSON}');
  process.exit(2);
}
const db = new DatabaseSync(database, { readOnly: command !== 'import' });
try {
  switch (command) {
    case 'import': console.log(JSON.stringify({ added: importDirectory(db, args[0], source) })); break;
    case 'search': console.log(JSON.stringify(search(db, args[0], source))); break;
    case 'call': console.log(JSON.stringify(callRecords(db, ...args, source))); break;
    case 'resolve': process.stdout.write(resolve(db, JSON.parse(args[0]))); break;
  }
} finally {
  db.close();
}
