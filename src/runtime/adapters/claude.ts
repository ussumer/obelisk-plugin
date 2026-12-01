import { call, result, type ToolEvent } from './tools.js';
import {
  type HarnessAdapter,
  controlText,
  lines,
  walk,
  jsonl,
  contentText,
  printable,
  speaker,
} from './contract.js';
import { prepareWorkflows } from '../store/claude-workflows.js';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
export const claude: HarnessAdapter = {
  id: 'claude',
  defaultRoot: () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects'),
  ownerFile: (file) => (file.endsWith('.json') ? dirname(dirname(file)) + '.jsonl' : file),
  parentTranscript(segment) {
    const match = /^(.+)\/subagents\/(?:workflows\/[^/]+\/)?agent-[^/]+\.jsonl$/.exec(segment);
    return match && !segment.startsWith('../') ? match[1] + '.jsonl' : undefined;
  },
  prepare(db) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS claude_uuid ON records(session,json_extract(CAST(raw AS TEXT),'$.uuid')) WHERE source='claude'",
    );
    const importRun = prepareWorkflows(db);
    return { sidecar: (file, segment) => (segment.endsWith('.json') ? importRun(file, segment) : undefined) };
  },
  discover: (root) =>
    walk(
      root,
      (names, dir) =>
        names.filter((n) => n.endsWith('.jsonl') || (basename(dir) === 'workflows' && n.endsWith('.json'))),
      (n) => n === 'tool-results',
    ),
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
                .filter((b) => b.type === 'text')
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
