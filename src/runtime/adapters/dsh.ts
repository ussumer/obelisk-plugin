import { parseDsh } from './parse-dsh.js';
import { type HarnessAdapter, lines } from './contract.js';
import { discoverFiles } from './discovery.js';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
const generation = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/;

function versionOf(path: string) {
  return Number(generation.exec(basename(path))?.[1] ?? 0);
}

export const dsh: HarnessAdapter = {
  id: 'dsh',
  defaultRoots: () => [join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')],
  prepare(db) {
    const activate = db.prepare(`INSERT INTO dsh_current VALUES(?,?)
      ON CONFLICT(session) DO UPDATE SET segment=excluded.segment WHERE segment!=excluded.segment`);
    const current = db.prepare('SELECT segment FROM dsh_current WHERE session=?');
    return {
      finish(session, segment) {
        if (
          db
            .prepare(
              'SELECT 1 FROM dsh_seed_bounds WHERE session=? AND segment=? AND first_native_seq IS NULL',
            )
            .get(session, segment)
        )
          return; // Publish the raw prefix now. Activate the logical generation once its boundary arrives.
        const active = current.get(session)?.segment;
        if (typeof active === 'string' && versionOf(active) > versionOf(segment)) return;
        if (activate.run(session, segment).changes) {
          db.prepare(
            `INSERT INTO ingest_changes(kind,stable_ref,source,session,project_path)
          SELECT 'active-segment',stable_ref,source,session,project_path FROM records WHERE source=? AND session=? AND segment=? AND start=0`,
          ).run('dsh', session, segment);
        }
      },
    };
  },
  discover: (ctx) =>
    discoverFiles(
      ctx,
      (names) => {
        const present = new Set(names);
        return names
          .filter((n) => generation.test(n) && !present.has(n + '.zstd'))
          .sort((a, b) => versionOf(a) - versionOf(b));
      },
      undefined,
      // A new generation may still lack its seed boundary. Keep the previous
      // ready generation available and resolve plain/compressed twins together.
      (changed) => generation.test(changed),
    ),
  sessionId(segment, bytes) {
    const first = lines(bytes).next().value?.row;
    if (!first) return;
    let id;
    if (
      (first.version ?? 0) !== Number(generation.exec(basename(segment))![1] ?? 0) ||
      (first.version ?? 0) > 4
    )
      throw new Error('Unsupported or inconsistent DSH format generation');
    if (first.type === 'session') id = first.id;

    if (typeof id !== 'string' || !id) throw new Error('Missing session identity');
    return id;
  },
  evidencePaths: [['data', 'message', 'content'], ['data', 'content']],
  parse: parseDsh,
};
