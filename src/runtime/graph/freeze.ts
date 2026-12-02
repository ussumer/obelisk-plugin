import { backup, DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileDigest, historyPrefix, type Coverage } from './binding.js';

export interface Phase {
  version: 1;
  phase: string;
  workspace: string;
  generation: string;
  H: number;
  prefix: string;
  recipe: string;
  crystal_identity?: string;
  coverage: Coverage[];
  history_sha256: string;
  graph_sha256: string;
}
export function frozenPair(directory: string) {
  const manifest = JSON.parse(readFileSync(join(directory, 'phase.json'), 'utf8')) as Phase;
  for (const name of ['history', 'graph'] as const) {
    const file = join(directory, name + '.sqlite');
    if (
      manifest.version !== 1 ||
      existsSync(file + '-wal') ||
      existsSync(file + '-journal') ||
      fileDigest(file) !== (name === 'graph' ? manifest.graph_sha256 : manifest.history_sha256)
    )
      throw Error('Frozen ' + name + ' digest or sidecar mismatch');
  }
  return manifest;
}
export async function freeze(
  directory: string,
  history: DatabaseSync,
  graph: DatabaseSync,
  metadata: Omit<Phase, 'version' | 'history_sha256' | 'graph_sha256'>,
  check: () => void,
) {
  // Both source connections hold read snapshots. SQLite's backup API includes
  // committed WAL pages without checkpointing or changing the live archive.
  mkdirSync(directory);
  try {
    for (const [name, db] of [
      ['history', history],
      ['graph', graph],
    ] as const) {
      const file = join(directory, name + '.sqlite');
      await backup(db, file);
      const copy = new DatabaseSync(file);
      try {
        copy.exec('PRAGMA journal_mode=DELETE');
        if (name === 'history') {
          if (copy.prepare('SELECT coalesce(max(seq),0) AS H FROM ingest_changes').get()?.H !== metadata.H)
            throw Error('Frozen archive head differs from pinned head');
          if (historyPrefix(copy, metadata.H, metadata.prefix).digest !== metadata.prefix)
            throw Error('Frozen archive prefix mismatch');
        } else {
          const state = copy.prepare('SELECT * FROM graph_state').get();
          if (
            state?.archive_generation !== metadata.generation ||
            state.processed_seq !== metadata.H ||
            state.processed_prefix !== metadata.prefix ||
            copy.prepare('SELECT recipe FROM extraction_state').get()?.recipe !== metadata.recipe
          )
            throw Error('Frozen graph binding mismatch');
          copy.exec('CREATE TABLE frozen_phase(phase TEXT,H INTEGER,recipe TEXT)');
          copy
            .prepare('INSERT INTO frozen_phase VALUES(?,?,?)')
            .run(metadata.phase, metadata.H, metadata.recipe);
        }
      } finally {
        copy.close();
      }
      chmodSync(file, 0o444);
    }
    check();
    const manifest: Phase = {
      version: 1,
      ...metadata,
      history_sha256: fileDigest(join(directory, 'history.sqlite')),
      graph_sha256: fileDigest(join(directory, 'graph.sqlite')),
    };
    writeFileSync(join(directory, 'phase.json'), JSON.stringify(manifest, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o444,
    });
    return manifest;
  } catch (error) {
    rmSync(directory, { force: true, recursive: true });
    throw error;
  }
}
