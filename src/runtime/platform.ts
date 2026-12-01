import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function isEntry(url: string) {
  const entry = process.argv[1];
  return !!entry && pathToFileURL(realpathSync(entry)).href === url;
}

// Keep OS runtime essentials without forwarding provider credentials or NODE_OPTIONS.
export function queryEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'TZ',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}
