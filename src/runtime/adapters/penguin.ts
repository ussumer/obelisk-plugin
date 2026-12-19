import { call, result } from './tools.js';
import { type HarnessAdapter, type SkippedLine, lines, jsonl, speaker } from './contract.js';
import { discoverFiles } from './discovery.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Before attribution, only whitespace can precede the first record.
function traceLines(bytes: Buffer, start = 0, onInvalid?: SkippedLine) {
  return lines(
    bytes,
    start,
    onInvalid ??
      ((offset, _end, blank) => {
        if (!blank) throw new Error(`Invalid record at byte ${offset} before Penguin attribution`);
      }),
  );
}

export const penguin: HarnessAdapter = {
  id: 'penguin',
  readLines: traceLines,
  defaultRoots() {
    const root = process.env.PENGUIN_HOME ?? join(homedir(), '.penguin', 'data');
    const agent = join(
      process.env.PENGUIN_PROJECT_ID ?? 'default_project',
      'agents',
      process.env.PENGUIN_AGENT_ID ?? 'default_agent',
      'traces',
    );
    return [existsSync(join(root, 'projects')) ? join(root, 'projects', agent) : join(root, agent)];
  },
  discover: (ctx) => discoverFiles(ctx, jsonl),
  sessionId(_segment, bytes) {
    const first = traceLines(bytes).next().value?.row;
    if (!first) return;
    let id;
    if (first.type === 'session_meta') id = first.payload?.session_id;

    if (typeof id !== 'string' || !id) throw new Error('Missing session identity');
    return id;
  },
  tools(row) {
    const p = row.payload ?? {};
    if (p.type === 'tool_call') return [call(p.tool_call_id, p.name, p.arguments)];
    if (p.type === 'tool_call_output')
      return [result(p.tool_call_id, p.output, p.status === 'failed' || p.is_error === true)];
    return [];
  },
  normalize(row) {
    const p = row.payload ?? {};
    const kind = p.type ?? row.type;
    const links = p.tool_call_id ? [{ id: p.tool_call_id, kind }] : [];
    const parts = [p.type === 'tool_call' ? p.name : null, p.text, p.output, p.arguments];
    const timestamp = row.timestamp;
    const role = p.role ?? null;
    return {
      kind,
      timestamp,
      links,
      body: parts.filter((v) => typeof v === 'string' && v).join('\n'),
      role,
      speaker:
        p.sender === 'harness' || p.type === 'approval_decision'
          ? 'system'
          : p.type === 'tool_call'
            ? 'assistant'
            : p.type === 'tool_call_output'
              ? 'tool'
              : speaker(role),
      projectPath: p.workspace ?? null,
      gitBranch: null,
    };
  },
};
