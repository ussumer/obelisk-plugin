import { parseClaude } from './parse-claude.js';
import { type HarnessAdapter, lines } from './contract.js';
import { discoverFiles } from './discovery.js';
import { prepareWorkflows } from '../store/claude-workflows.js';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

function pick(names: string[], dir: string) {
  return names.filter((n) => n.endsWith('.jsonl') || (basename(dir) === 'workflows' && n.endsWith('.json')));
}

function skip(name: string) {
  return name === 'tool-results';
}

function parentTranscript(segment: string) {
  const match = /^(.+)\/subagents\/(?:workflows\/[^/]+\/)?agent-[^/]+\.jsonl$/.exec(segment);
  return match && !segment.startsWith('../') ? match[1] + '.jsonl' : undefined;
}

export const claude: HarnessAdapter = {
  id: 'claude',
  defaultRoots: () => [join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')],
  ownerFile: (file) => (file.endsWith('.json') ? dirname(dirname(file)) + '.jsonl' : file),
  parentTranscript,
  prepare(db) {
    const importRun = prepareWorkflows(db);
    return { sidecar: (file, segment) => (segment.endsWith('.json') ? importRun(file, segment) : undefined) };
  },
  *discover(ctx) {
    if (!ctx.changedPaths || ctx.changedPaths.includes(ctx.root))
      return yield* discoverFiles({ ...ctx, changedPaths: undefined }, pick, skip);

    // Agent metadata is a notification for its transcript, never a workflow.
    const hints = ctx.changedPaths.map((path) =>
      /^agent-.+\.meta\.json$/.test(basename(path)) ? path.replace(/\.meta\.json$/, '.jsonl') : path,
    );
    const changed = [...discoverFiles({ ...ctx, changedPaths: hints }, pick, skip)];
    const dependencies = new Set<string>();
    const covered = new Set(hints);
    for (const { path, segment } of changed) {
      const parent = parentTranscript(segment);
      if (parent) dependencies.add(join(ctx.root, parent));
      else if (segment.endsWith('.json')) {
        const session = dirname(dirname(path));
        dependencies.add(session + '.jsonl');
        // A workflow filename need not match the runId used by its agents.
        dependencies.add(join(session, 'subagents', 'workflows'));
      } else {
        const name = basename(path).slice(0, -'.jsonl'.length);
        if (!name || name === '.' || name === '..') continue;
        const session = join(dirname(path), name);
        dependencies.add(join(session, 'subagents'));
        dependencies.add(join(session, 'workflows'));
      }
    }

    // A directory hint already covers its entire subtree. Never recursively
    // expand a parent added solely to establish a child's workspace.
    function uncovered(path: string) {
      if (covered.has(path)) return false;
      while (path !== ctx.root && path !== dirname(path)) {
        path = dirname(path);
        if (covered.has(path) || dependencies.has(path)) return false;
      }
      return true;
    }
    const units = new Map(changed.map((unit) => [unit.path, unit]));
    const changedPaths = [...dependencies].filter(uncovered);
    for (const unit of discoverFiles({ ...ctx, changedPaths }, pick, skip)) {
      if (dependencies.has(unit.path) || parentTranscript(unit.segment) ||
          (unit.segment.endsWith('.json') && dependencies.has(dirname(unit.path))))
        units.set(unit.path, unit);
    }
    // A parent must be accepted before a child can inherit its workspace,
    // regardless of the order in which notifications arrived.
    yield* [...units.values()].sort((a, b) => a.path.length - b.path.length);
  },
  sessionId(segment, bytes) {
    const first = lines(bytes).next().value?.row;
    if (!first) return;
    let id;

    // Queue and snapshot entries can precede the first sessionId.
    for (const { row } of lines(bytes)) {
      if (row.sessionId) {
        id = row.sessionId;
        break;
      }
    }
    id ??= basename(segment, '.jsonl');
    if (segment.includes('/subagents/') || basename(segment).startsWith('agent-')) {
      id = id + '/' + basename(segment, '.jsonl');
    }

    if (typeof id !== 'string' || !id) throw new Error('Missing session identity');
    return id;
  },
  evidencePaths: [['message', 'content'], ['summary']],
  parse: parseClaude,
};
