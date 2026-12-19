import { call, result } from './tools.js';
import { type HarnessAdapter, lines, contentText, printable, speaker } from './contract.js';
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
  tools(row) {
    const d = row.data ?? {};
    if (row.type === 'tool/call') return [call(d.callId, d.name, d.arguments)];
    if (row.type === 'tool/ptc-dispatch' || row.type === 'tool/code-dispatch') {
      return [call(d.subCallId, d.name, d.arguments), result(d.subCallId, d.content, d.isError)];
    }
    if (row.type === 'tool/result' && d.message) {
      const m = d.message;
      const blocks = Array.isArray(m.content) ? m.content.filter((b) => b?.type === 'tool-result') : [];
      if (blocks.length)
        return blocks.map((b) => result(b.toolCallId ?? m.source?.callId, b.content, b.isError));
      return [result(m.toolCallId ?? m.source?.callId, m.content, m.isError)];
    }
    return [];
  },
  normalize(row) {
    const { type } = row;
    const data = row.data ?? {};
    const parts = [];
    const links: { id: string; kind: string }[] = [];
    const link = (id: unknown, kind: string | undefined) => {
      if (typeof id === 'string' && id && kind) links.push({ id, kind });
    };
    const kind = type;
    let timestamp = row.timestamp;

    const millis = row.time ?? row.createdAt;
    if (typeof millis === 'number' && Number.isFinite(millis)) timestamp = new Date(millis).toISOString();
    const msg = data.message;
    if (type?.endsWith('/message') || type === 'tool/result')
      parts.push(contentText(msg?.content ?? data.content));
    if (type === 'tool/call') {
      parts.push(data.name, printable(data.arguments));
      link(data.callId, 'tool_call');
    }
    if (type === 'tool/result') {
      link(msg?.toolCallId ?? msg?.source?.callId, 'tool_call_output');
      if (Array.isArray(msg?.content))
        for (const block of msg.content) link(block?.toolCallId, 'tool_call_output');
    }
    if (type === 'tool/ptc-dispatch' || type === 'tool/code-dispatch') {
      parts.push(data.name, printable(data.arguments), contentText(data.content));
      link(data.subCallId, 'tool_call');
      link(data.subCallId, 'tool_call_output');
    }

    const role =
      msg?.role ??
      data.role ??
      (type === 'user/message' ? 'user' : type === 'assistant/message' ? 'assistant' : null);
    return {
      kind,
      timestamp,
      links,
      body: parts.filter((v) => typeof v === 'string' && v).join('\n'),
      role,
      speaker:
        type === 'tool/call'
          ? 'assistant'
          : type === 'tool/result' || type?.endsWith('-dispatch')
            ? 'tool'
            : links.length && links.every((l) => l.kind === 'tool_call_output')
              ? 'tool'
              : speaker(role),
      projectPath: row.cwd ?? null,
      gitBranch: null,
    };
  },
};
