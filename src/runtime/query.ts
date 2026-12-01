import { isEntry, queryEnvironment } from './platform.js';
import { syncWorkspace } from './store/project.js';
import { refresh } from './store/refresh.js';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export function runQuery(database: string, script: string) {
  const dir = dirname(fileURLToPath(import.meta.url));
  const db = realpathSync(database);
  const query = realpathSync(script);
  refresh(db);
  const child = spawnSync(
    process.execPath,
    [
      '--permission',
      ...[dir, db, query].map((p) => '--allow-fs-read=' + p),
      dir + '/run.js',
      db,
      query,
      process.env.PENGUIN_SESSION_ID?.trim() ?? '',
    ],
    {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: queryEnvironment(),
      timeout: 60_000,
      killSignal: 'SIGKILL',
    },
  );
  if (child.error) throw child.error;
  return child.status ?? 1;
}

export function queryMain() {
  const args = process.argv.slice(2);
  if (args.length === 1) process.exitCode = runQuery(syncWorkspace(), args[0]);
  else if (args.length === 2) process.exitCode = runQuery(args[0], args[1]);
  else throw new Error('Usage: node query.mjs [DATABASE] SCRIPT.mjs');
}

if (isEntry(import.meta.url)) queryMain();
