import { isEntry, queryEnvironment } from './platform.js';
import { syncWorkspace } from './store/project.js';
import { refresh } from './store/refresh.js';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { QueryGraph } from './graph/query-binding.js';
import type { Phase } from './graph/freeze.js';

export function runQuery(database: string, script: string, graph?: QueryGraph, params: string[] = []) {
  const dir = dirname(fileURLToPath(import.meta.url)),
    db = realpathSync(database),
    query = realpathSync(script);
  if (!graph || (graph.workspace && !graph.phase)) refresh(db);
  if (graph) {
    const file = join(dirname(db), 'graph.sqlite');
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) graph = { ...graph, reason: 'missing_graph' };
      else if (graph.phase && (existsSync(file + '-wal') || existsSync(file + '-journal')))
        graph = { ...graph, reason: 'snapshot_graph_invalid' };
      else if (!stat.isFile() || file === db) graph = { ...graph, reason: 'untrusted_graph_path' };
      else graph = { ...graph, file };
    } catch {
      graph = { ...graph, reason: 'graph_unreadable' };
    }
  }
  function launch(request?: QueryGraph) {
    return spawnSync(
      process.execPath,
      [
        '--permission',
        ...[dir, db, query, ...(request?.file ? [request.file] : [])].map((p) => '--allow-fs-read=' + p),
        dir + '/run.js',
        db,
        query,
        process.env.PENGUIN_SESSION_ID?.trim() ?? '',
        JSON.stringify(request ?? null),
        ...params,
      ],
      {
        stdio: ['ignore', 'inherit', 'inherit', 'pipe'],
        env: queryEnvironment(),
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
  }
  let child = launch(graph);
  // Validation failure occurs before importing the script. Start a new worker
  // without the graph file grant, retaining exactly the same raw phase.
  if (graph?.file && child.status === 78 && child.output[3]?.length) {
    const { file, ...rest } = graph;
    child = launch({ ...rest, reason: String(child.output[3]) });
  }
  if (child.error) throw child.error;
  return child.status ?? 1;
}
export function queryMain() {
  const args = process.argv.slice(2);
  const split = args.indexOf('--');
  const params = split < 0 ? [] : args.splice(split).slice(1);
  if (args[0] === '--snapshot' && args.length === 3) {
    const directory = realpathSync(args[1]),
      phase = JSON.parse(readFileSync(join(directory, 'phase.json'), 'utf8')) as Phase;
    const history = join(directory, 'history.sqlite');
    if (
      phase.version !== 1 ||
      !lstatSync(history).isFile() ||
      existsSync(history + '-wal') ||
      existsSync(history + '-journal')
    )
      throw Error('Invalid frozen history');
    process.exitCode = runQuery(history, args[2], { phase, workspace: phase.workspace }, params);
    return;
  }
  const requested = args[0] === '--graph';
  if (requested) args.shift();
  if (args.length === 1)
    process.exitCode = runQuery(
      syncWorkspace(),
      args[0],
      requested ? { workspace: realpathSync(process.cwd()) } : undefined,
      params,
    );
  else if (args.length === 2)
    process.exitCode = runQuery(args[0], args[1], requested ? {} : undefined, params);
  else throw Error('Usage: query.mjs [--graph] [DATABASE] SCRIPT.mjs | --snapshot DIR SCRIPT.mjs');
}
if (isEntry(import.meta.url)) queryMain();
