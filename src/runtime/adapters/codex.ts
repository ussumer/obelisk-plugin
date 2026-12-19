import { call, result } from './tools.js';
import {
  type HarnessAdapter,
  controlText,
  lines,
  walk,
  contentText,
  printable,
  speaker,
} from './contract.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
export const codex: HarnessAdapter = {
  id: 'codex',
  defaultRoot: () => join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions'),
  discover: (root) =>
    walk(root, (names) => {
      const present = new Set(names);
      return names.filter(
        (n) => n.endsWith('.jsonl') || (n.endsWith('.jsonl.zst') && !present.has(n.slice(0, -4))),
      );
    }),
  segmentName: (path) => path.replace(/\.zst$/, ''),
  sessionId(_segment, bytes) {
    const first = lines(bytes).next().value?.row;
    if (!first) return;
    let id;
    if (first.type === 'session_meta') id = first.payload?.id;

    if (typeof id !== 'string' || !id) throw new Error('Missing session identity');
    return id;
  },
  tools(row) {
    const p = row.payload ?? {};
    if (row.type !== 'response_item') return [];
    if (['function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call'].includes(p.type ?? '')) {
      return [call(p.call_id, p.name, p.arguments ?? p.input)];
    }
    if (['function_call_output', 'custom_tool_call_output', 'tool_search_output'].includes(p.type ?? '')) {
      return [result(p.call_id, p.output, p.is_error)];
    }
    return [];
  },
  normalize(row) {
    const { type } = row;
    const p = row.payload ?? {};
    const content = contentText(p.content);
    const parts = [];
    const links: { id: string; kind: string }[] = [];
    const link = (id: unknown, kind: string | undefined) => {
      if (typeof id === 'string' && id && kind) links.push({ id, kind });
    };
    const kind = p.type ?? type;
    const timestamp = row.timestamp;
    if (type === 'event_msg') parts.push(p.message);
    if (type === 'compacted') parts.push(p.message);
    if (type === 'response_item') {
      parts.push(
        content,
        p.name,
        printable(p.arguments),
        printable(p.input),
        typeof p.output === 'string' ? p.output : contentText(p.output),
      );
      if (['function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call'].includes(kind))
        link(p.call_id, 'tool_call');
      if (['function_call_output', 'custom_tool_call_output', 'tool_search_output'].includes(kind))
        link(p.call_id, 'tool_call_output');
    }

    const text = content || p.message || '';
    const control =
      p.role === 'developer' ||
      ((p.role === 'user' || p.type === 'user_message') &&
        ['environment_context', 'codex_internal_context'].some(
          (tag) => text.trimStart().startsWith('<' + tag) && text.trimEnd().endsWith('</' + tag + '>'),
        ));
    const role =
      p.role ??
      (p.type === 'user_message' ? 'user' : p.type === 'agent_message' ? 'assistant' : null) ??
      null;
    const form =
      type === 'event_msg' && ['user_message', 'agent_message'].includes(kind)
        ? 'event'
        : type === 'response_item' && kind === 'message'
          ? 'response'
          : undefined;
    const meta =
      control ||
      controlText(text) ||
      (role === 'user' && /^\s*Base directory for this skill(?:\s*:|\s*\n)/.test(text));
    return {
      annotation: {
        form,
        meta,
        hidden: control,
        promptText: form === 'response' && Array.isArray(p.content)
          ? p.content.map((b) => b?.text ?? '').join('')
          : undefined,
      },
      kind,
      timestamp,
      links,
      body: parts.filter((v) => typeof v === 'string' && v).join('\n'),
      role,
      speaker:
        meta && role === 'user'
          ? 'unknown'
          : type === 'response_item' && kind?.endsWith('_output')
            ? 'tool'
            : links.some((l) => l.kind === 'tool_call')
              ? 'assistant'
              : speaker(role),
      projectPath: p.cwd ?? null,
      gitBranch: p.git?.branch ?? null,
    };
  },
};
