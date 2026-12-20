import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { penguin } from './adapters/penguin.js';
import { fileProject } from './store/scope.js';
import { syncWorkspace, workspaceDatabase } from './store/project.js';

function syncPrompt(input: string) {
  let event: unknown;
  try {
    event = JSON.parse(input);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!event || typeof event !== 'object' || !('trace_path' in event)) return;
  const path = event.trace_path;
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return;
  const workspace = fileProject(penguin, path);
  if (!workspace || !isAbsolute(workspace)) return;
  try {
    // The next hook or default query can resume from the committed cursor.
    syncWorkspace(workspace, { source: 'penguin', root: dirname(dirname(path)), changedPaths: [path] }, 0);
  } catch (error) {
    // CANTOPEN is ambiguous. Only defer it when the filesystem confirms a known failure.
    if (sqliteResult(error) === 14) {
      const database = workspaceDatabase(realpathSync.native(workspace));
      accessSync(dirname(database), constants.W_OK | constants.X_OK);
      if (existsSync(database)) accessSync(database, constants.R_OK | constants.W_OK);
    }
    throw error;
  }
}

function sqliteResult(error: unknown) {
  if (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE') &&
      'errcode' in error && typeof error.errcode === 'number') {
    return error.errcode & 0xff; // Extended SQLite codes retain the primary result in the low byte.
  }
}

function canDefer(error: unknown) {
  if (!(error instanceof Error) || !('code' in error)) return false;
  const primary = sqliteResult(error);
  if (primary !== undefined) return [3, 5, 6, 8].includes(primary); // PERM, BUSY, LOCKED, READONLY
  return [
    'ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EROFS', 'ESTALE', 'EAGAIN', 'EBUSY', 'EINTR',
  ].includes(String(error.code));
}

try {
  syncPrompt(readFileSync(0, 'utf8'));
} catch (error) {
  if (!canDefer(error)) throw error;
}
