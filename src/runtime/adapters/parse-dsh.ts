import type { NativeRecord } from '../types.js';
import { contentText, printable, speaker } from './contract.js';
import { messageUsage } from './message-usage.js';
import { call, result } from './tools.js';
import type { ParsedTranscript, RowRecord } from './transcript.js';

type ResultMessage = NonNullable<NonNullable<NativeRecord['data']>['message']>;

function parseResults(message: ResultMessage): RowRecord[] {
  const records: RowRecord[] = [];
  const id = message.toolCallId ?? message.source?.callId;
  const path = ['data', 'message'];
  const links = new Set<string>();
  if (typeof id === 'string' && id) links.add(id);
  const text: string[] = [];
  let position = -1;
  if (Array.isArray(message.content)) {
    for (const [i, block] of message.content.entries()) {
      if (typeof block?.toolCallId === 'string' && block.toolCallId) links.add(block.toolCallId);
      if (block?.type === 'tool-result') {
        const blockId = block.toolCallId ?? message.source?.callId;
        records.push(result(blockId, block.content, block.isError, [...path, 'content', i]));
      } else if (block?.text) {
        if (position < 0) position = records.length;
        text.push(block.text);
      }
    }
  }
  // Without explicit result blocks the entire message is the tool output.
  if (!records.length) records.push(result(id, message.content, message.isError, path));
  else if (text.length) records.splice(position, 0, { kind: 'message', text: text.join('\n') });

  // Some envelopes also reference a distinct call. Keep only unmatched links.
  for (const event of records) if (event.kind === 'tool_result' && event.id) links.delete(event.id);
  for (const id of links) records.push({ kind: 'tool_link', id, linkKind: 'tool_call_output' });
  return records;
}

export function parseDsh(row: NativeRecord): ParsedTranscript {
  const { type } = row;
  const data = row.data ?? {};
  const msg = data.message;
  let records: RowRecord[] = [];
  const parts = [];
  if (type === 'session' && typeof row.parentSession === 'string' && row.parentSession) {
    records.push({ kind: 'subagent', parentId: row.parentSession, agentId: null });
  } else if (type === 'tool/call') {
    parts.push(data.name, printable(data.arguments));
    records.push(call(data.callId, data.name, data.arguments, ['data']));
  } else if (type === 'tool/ptc-dispatch' || type === 'tool/code-dispatch') {
    parts.push(data.name, printable(data.arguments), contentText(data.content));
    records.push(call(data.subCallId, data.name, data.arguments, ['data']));
    records.push(result(data.subCallId, data.content, data.isError, ['data']));
  } else if (type?.endsWith('/message') || type === 'tool/result') {
    const text = contentText(msg?.content ?? data.content);
    parts.push(text);
    if (type === 'tool/result') {
      if (msg) records = parseResults(msg);
    } else if (text) {
      const summary = type === 'user/message' &&
        ['compact-checkpoint', 'obelisk-context-handoff'].includes(data.source?.kind ?? '');
      records.push({ kind: summary ? 'summary' : 'message', text });
    }
  }

  const millis = row.time ?? row.createdAt;
  const nativeRole =
    msg?.role ??
    data.role ??
    (type === 'user/message' ? 'user' : type === 'assistant/message' ? 'assistant' : null);
  return {
    nativeType: type,
    usage: messageUsage('dsh', row),
    timestamp:
      typeof millis === 'number' && Number.isFinite(millis) ? new Date(millis).toISOString() : row.timestamp,
    nativeRole,
    speaker:
      type === 'tool/call'
        ? 'assistant'
        : type === 'tool/result' || type?.endsWith('-dispatch')
          ? 'tool'
          : speaker(nativeRole),
    cwd: row.cwd ?? null,
    gitBranch: null,
    searchText: parts.filter((v) => typeof v === 'string' && v).join('\n'),
    records,
  };
}
