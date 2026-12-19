import { call, result, type ToolEvent } from './tools.js';
import {
  type HarnessAdapter,
  controlText,
  lines,
  contentText,
  printable,
  speaker,
} from './contract.js';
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
  tools(row) {
    const content = row.message?.content;
    if (!Array.isArray(content)) return [];
    return content.flatMap<ToolEvent>((block) => {
      if (block?.type === 'tool_use') return [call(block.id, block.name, block.input)];
      if (block?.type === 'tool_result') return [result(block.tool_use_id, block.content, block.is_error)];
      return [];
    });
  },
  normalize(row) {
    const { type } = row;
    const parts = [];
    const links: { id: string; kind: string }[] = [];
    const link = (id: unknown, kind: string | undefined) => {
      if (typeof id === 'string' && id && kind) links.push({ id, kind });
    };
    const kind = type;
    const timestamp = row.timestamp;

    const content = row.message?.content;
    parts.push(contentText(content), row.summary);
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === 'tool_use') {
        link(block.id, 'tool_call');
        parts.push(block.name, printable(block.input));
      }
      if (block?.type === 'tool_result') link(block.tool_use_id, 'tool_call_output');
    }

    const role = row.message?.role ?? (type === 'user' || type === 'assistant' ? type : null);
    const meta = !!(
      row.isMeta ||
      row.message?.isMeta ||
      row.isCompactSummary ||
      typeof row.interruptedMessageId === 'string' ||
      controlText(
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .filter((b) => b?.type === 'text')
                .map((b) => b.text)
                .join('\n')
            : '',
      )
    );
    return {
      annotation: { meta },
      kind,
      timestamp,
      links,
      body: parts.filter((v) => typeof v === 'string' && v).join('\n'),
      role,
      speaker:
        row.isMeta || row.message?.isMeta
          ? 'system'
          : meta
            ? 'unknown'
            : links.length && links.every((l) => l.kind === 'tool_call_output')
              ? 'tool'
              : speaker(role),
      projectPath: row.cwd ?? null,
      gitBranch: row.gitBranch ?? null,
    };
  },
};
