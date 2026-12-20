import { isEntry, queryEnvironment } from './platform.js';
import { syncWorkspace } from './store/project.js';
import { refresh } from './store/refresh.js';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { QueryGraph } from './graph/query-binding.js';
import type { Phase } from './graph/freeze.js';

export async function runQuery(database: string, script: string, graph?: QueryGraph, params: string[] = [], codeAct = false) {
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
  const caller = process.env.PENGUIN_SESSION_ID?.trim() ?? '';
  if (codeAct || !query.endsWith('.mjs')) {
    const { executeQuery } = await import('./run.js');
    return executeQuery(db, script, caller, graph, params, readFileSync(query, 'utf8'));
  }

  // Existing ESM scripts may import Node modules and rely on the restricted worker.
  function launch(request?: QueryGraph) {
    return spawnSync(
      process.execPath,
      [
        '--permission',
        ...[dir, db, query, ...(request?.file ? [request.file] : [])].map((p) => '--allow-fs-read=' + p),
        dir + '/run.js',
        db,
        query,
        caller,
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
export async function queryMain(args = process.argv.slice(2)) {
  const codeAct = args[0] === '--query';
  if (codeAct) args.shift();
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
    process.exitCode = await runQuery(history, args[2], { phase, workspace: phase.workspace }, params, codeAct);
    return;
  }
  const requested = args[0] === '--graph';
  if (requested) args.shift();
  if (args.length !== 1 && args.length !== 2)
    throw Error('Usage: query.mjs [--query] [--graph] [DATABASE] SCRIPT | --snapshot DIR SCRIPT');
  const workspace = args.length === 1;
  const graph = requested ? (workspace ? { workspace: realpathSync.native(process.cwd()) } : {}) : undefined;
  process.exitCode = await runQuery(workspace ? syncWorkspace() : args[0], args.at(-1)!, graph, params, codeAct);
}

if (isEntry(import.meta.url)) await queryMain();
