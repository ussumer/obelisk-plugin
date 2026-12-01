import { refresh } from './store/refresh.mjs';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export function runQuery(database, script) {
  const dir = dirname(fileURLToPath(import.meta.url));
  const db = realpathSync(database);
  const query = realpathSync(script);
  refresh(db);
  const child = spawnSync(process.execPath, ['--permission', ...[dir, db, query].map(p => '--allow-fs-read=' + p),
    dir + '/run.mjs', db, query, process.env.PENGUIN_SESSION_ID?.trim() ?? ''], { stdio: ['ignore', 'inherit', 'inherit'], env: {}, timeout: 60_000, killSignal: 'SIGKILL' });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

if (import.meta.main) {
  const [database, script, ...extra] = process.argv.slice(2);
  if (!database || !script || extra.length) throw new Error('Usage: node query.mjs DATABASE SCRIPT.mjs');
  process.exitCode = runQuery(database, script);
}
