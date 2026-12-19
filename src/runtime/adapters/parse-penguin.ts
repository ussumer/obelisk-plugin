import type { NativeRecord } from '../types.js';
import { speaker } from './contract.js';
import { call, result } from './tools.js';
import type { ParsedTranscript, RowRecord } from './transcript.js';

export function parsePenguin(row: NativeRecord): ParsedTranscript {
  const p = row.payload ?? {};
  const nativeType = p.type ?? row.type;
  const nativeRole = p.role ?? null;
  const records: RowRecord[] = [];
  if (row.type === 'event_msg' && p.type === 'subagent' && typeof p.session_id === 'string' && p.session_id)
    records.push({ kind: 'subagent', parentId: null, agentId: p.session_id });
  if (typeof p.text === 'string' && p.text) {
    const summary = row.type === 'model_msg' && p.type === 'text' && p.role === 'user' &&
      /^(?:\[context_summary\]|<context_summary>)/.test(p.text);
    records.push({ kind: summary ? 'summary' : 'message', text: p.text });
  }

  const id = p.tool_call_id;
  if (p.type === 'tool_call') records.push(call(id, p.name, p.arguments, ['payload']));
  else if (p.type === 'tool_call_output')
    records.push(result(id, p.output, p.status === 'failed' || p.is_error === true, ['payload']));
  else if (id && nativeType === 'approval_decision')
    records.push({ kind: 'tool_approval', id, decision: p.decision, path: ['payload'] });
  else if (id) records.push({ kind: 'tool_link', id, linkKind: nativeType });

  // Historically Penguin indexed only string arguments and output, verbatim.
  const parts = [p.type === 'tool_call' ? p.name : null, p.text, p.output, p.arguments];
  return {
    nativeType,
    timestamp: row.timestamp,
    nativeRole,
    speaker:
      p.sender === 'harness' || p.type === 'approval_decision'
        ? 'system'
        : p.type === 'tool_call'
          ? 'assistant'
          : p.type === 'tool_call_output'
            ? 'tool'
            : speaker(nativeRole),
    workspace: p.workspace ?? null,
    cwd: typeof p.cwd === 'string' ? p.cwd : null,
    gitBranch: null,
    searchText: parts.filter((v) => typeof v === 'string' && v).join('\n'),
    records,
  };
}
