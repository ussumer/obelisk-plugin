import { parsePenguin } from './parse-penguin.js';
import { type HarnessAdapter, type SkippedLine, lines, jsonl } from './contract.js';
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
  evidencePaths: [['payload', 'text'], ['payload', 'output']],
  parse: parsePenguin,
};
