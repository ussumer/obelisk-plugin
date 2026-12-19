import { parseCodex } from './parse-codex.js';
import { type HarnessAdapter, lines } from './contract.js';
import { discoverFiles } from './discovery.js';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const home = () => process.env.CODEX_HOME ?? join(homedir(), '.codex');

export const codex: HarnessAdapter = {
  id: 'codex',
  defaultRoots: () => [join(home(), 'sessions'), join(home(), 'archived_sessions')],
  *discover(ctx) {
    // When one representation disappears the other can become authoritative.
    // Probe the two names directly, without listing a large archive directory.
    const changedPaths = ctx.changedPaths?.flatMap((path) => {
      if (!/\.jsonl(?:\.zst)?$/.test(path)) return [path];
      const plain = path.replace(/\.zst$/, '');
      return [plain, plain + '.zst'];
    });
    const candidates = discoverFiles({ ...ctx, changedPaths }, (names) => [
      ...names.filter((n) => n.endsWith('.jsonl') && n !== 'session_index.jsonl'),
      ...names.filter((n) => n.endsWith('.jsonl.zst') && n !== 'session_index.jsonl.zst'),
    ]);
    for (const unit of candidates) {
      // Twins share a citation coordinate, but can grow independently.
      yield { ...unit, segment: unit.key.replace(/\.zst$/, '') };
    }
  },
  evidenceSegment(ctx, unit, session) {
    // A Codex rollout is one append-only transcript, even across an archive
    // move. The importer verifies every overlapping byte range before commit.
    const previous = ctx.indexedSessions(session);
    // Older indexes may already contain several copies. Keep an exact
    // coordinate usable without guessing which copy a renamed file was.
    if (previous.includes(unit.segment)) return unit.segment;
    if (previous.length > 1) throw Error('Ambiguous Codex transcript identity');
    if (previous.length) return previous[0];
    // Reconstruct the normal dated path for an archive-only cold start.
    const name = basename(unit.segment);
    const date = /^rollout-(\d{4})-(\d\d)-(\d\d)(?:T|-)/.exec(name);
    return date && unit.segment === name && basename(ctx.root) === 'archived_sessions'
      ? [date[1], date[2], date[3], name].join('/')
      : unit.segment;
  },
  sessionId(_segment, bytes) {
    const first = lines(bytes).next().value?.row;
    if (!first) return;
    let id;
    if (first.type === 'session_meta') id = first.payload?.id;

    if (typeof id !== 'string' || !id) throw new Error('Missing session identity');
    return id;
  },
  evidencePaths: [['payload', 'message'], ['payload', 'content'], ['payload', 'output']],
  parse: parseCodex,
};
