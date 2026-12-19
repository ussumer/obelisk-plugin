import type { NativeRecord } from '../types.js';
import { contentText, controlText, printable, speaker } from './contract.js';
import { call, result } from './tools.js';
import type { ParsedTranscript, RowRecord } from './transcript.js';

export function parseCodex(row: NativeRecord): ParsedTranscript {
  const records: RowRecord[] = [];
  const { type } = row;
  const p = row.payload ?? {};
  const kind = typeof p.type === 'string' ? p.type : type;
  const content = contentText(p.content);
  const parts: unknown[] = [];
  const form =
    type === 'event_msg' && ['user_message', 'agent_message'].includes(kind)
      ? 'event'
      : type === 'response_item' && kind === 'message'
        ? 'response'
        : undefined;
  let hasCall = false;
  if (type === 'session_meta') {
    if (typeof p.id === 'string' && p.id) records.push({ kind: 'session', id: p.id });
    const agent = typeof p.source === 'object' ? p.source?.subagent : undefined;
    const parentId = agent?.thread_spawn?.parent_thread_id ?? agent?.parent_thread_id;
    if (typeof parentId === 'string' && parentId)
      records.push({ kind: 'subagent', parentId, agentId: null });
  } else if (type === 'event_msg' || type === 'compacted') {
    parts.push(p.message);
    if (typeof p.message === 'string' && p.message && (form === 'event' || type === 'compacted'))
      records.push({ kind: type === 'compacted' ? 'summary' : 'message', text: p.message });
    if (type === 'event_msg' && kind === 'collab_agent_spawn_end' &&
        typeof p.new_thread_id === 'string' && p.new_thread_id) {
      records.push({ kind: 'subagent', parentId: null, agentId: p.new_thread_id, callId: typeof p.call_id === 'string' ? p.call_id : undefined });
    }
  } else if (type === 'response_item') {
    parts.push(content, p.name, printable(p.arguments), printable(p.input), contentText(p.output));
    if (form === 'response' && content) {
      records.push({ kind: 'message', text: content });
    } else if (['function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call'].includes(kind)) {
      records.push(call(p.call_id, p.name, p.arguments ?? p.input, ['payload']));
      hasCall = typeof p.call_id === 'string' && !!p.call_id;
    } else if (['function_call_output', 'custom_tool_call_output', 'tool_search_output'].includes(kind)) {
      records.push(result(p.call_id, p.output, p.is_error, ['payload']));
    }
  }

  const text = content || (typeof p.message === 'string' ? p.message : '');
  const control =
    p.role === 'developer' ||
    ((p.role === 'user' || p.type === 'user_message') &&
      ['environment_context', 'codex_internal_context'].some(
        (tag) => text.trimStart().startsWith('<' + tag) && text.trimEnd().endsWith('</' + tag + '>'),
      ));
  const role = p.role ?? (p.type === 'user_message' ? 'user' : p.type === 'agent_message' ? 'assistant' : null);
  const meta = control || controlText(text) ||
    (role === 'user' && /^\s*Base directory for this skill(?:\s*:|\s*\n)/.test(text));
  return {
    nativeType: kind,
    nativeId: type !== 'session_meta' && typeof p.id === 'string' ? p.id : undefined,
    timestamp: row.timestamp,
    nativeRole: role,
    speaker: meta && role === 'user'
      ? 'unknown'
      : type === 'response_item' && kind.endsWith('_output')
        ? 'tool'
        : hasCall ? 'assistant' : speaker(role),
    annotation: {
      form,
      meta,
      hidden: control,
      promptText: form === 'response' && Array.isArray(p.content)
        ? p.content.map((b) => b?.text ?? '').join('')
        : undefined,
    },
    cwd: p.cwd ?? null,
    gitBranch: p.git?.branch ?? null,
    searchText: parts.filter((v) => typeof v === 'string' && v).join('\n'),
    records,
  };
}
