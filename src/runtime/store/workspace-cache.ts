import { existsSync, statSync, type BigIntStats } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { select } from '../types.js';
import { sameWorkspace } from './scope.js';

function fingerprint(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

type ForeignFile = { file: string; fingerprint: string; owner: string };

// Foreign paths stay outside the evidence database exposed to Skill SQL.
export class WorkspaceCache {
  private db?: DatabaseSync;
  private loadedSource?: string;
  private entries = new Map<string, ForeignFile>();
  private pending: string[][] = [];

  constructor(private path: string) {}

  private open() {
    if (!this.db) {
      this.db = new DatabaseSync(this.path, { timeout: 10_000 });
      this.db.exec(`CREATE TABLE IF NOT EXISTS foreign_files (
        source TEXT, file TEXT, fingerprint TEXT, owner TEXT, PRIMARY KEY(source,file))`);
    }
    return this.db;
  }

  excludes(source: string, file: string, stat: BigIntStats, workspace: string) {
    if (this.loadedSource !== source) {
      this.entries.clear();
      if (existsSync(this.path)) {
        const rows = select<ForeignFile>(this.open(), 'SELECT file,fingerprint,owner FROM foreign_files WHERE source=?');
        for (const row of rows.iterate(source)) this.entries.set(row.file, row);
      }
      this.loadedSource = source;
    }
    const entry = this.entries.get(file);
    // The same cwd in unchanged bytes can be a symlink that now resolves to this workspace.
    return entry && entry.fingerprint === fingerprint(stat) && !sameWorkspace(entry.owner, workspace);
  }

  remember(source: string, file: string, before: BigIntStats, owner: string) {
    const key = fingerprint(before);
    const after = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (after && fingerprint(after) === key) this.pending.push([source, file, key, owner]);
  }

  flush() {
    if (!this.pending.length) return;
    // One autocommit statement for the whole discovery pass, outside the archive's file transactions.
    this.open().prepare(`INSERT OR REPLACE INTO foreign_files
      SELECT value->>0,value->>1,value->>2,value->>3 FROM json_each(?)`).run(JSON.stringify(this.pending));
    this.pending = [];
  }

  close() {
    this.db?.close();
  }
}
