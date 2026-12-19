import type { NativeRecord } from '../types.js';
import { contentText, controlText, printable, speaker } from './contract.js';
import { messageUsage } from './message-usage.js';
import { call, result } from './tools.js';
import type { ParseContext, ParsedTranscript, RowRecord } from './transcript.js';

export function parseClaude(row: NativeRecord, context?: ParseContext): ParsedTranscript {
  const records: RowRecord[] = [];
  if (context?.start === 0) {
    const split = context.session.indexOf('/agent-');
    if (split > 0)
      records.push({ kind: 'subagent', parentId: context.session.slice(0, split), agentId: context.session });
  }
  const content = row.message?.content;
  const text: string[] = [];
  const indexed: string[] = [];
  const argumentsForSearch: unknown[] = [];
  let position = records.length;
  let hasCall = false;
  let hasResult = false;

  if (typeof content === 'string') {
    indexed.push(content);
    text.push(content);
  }
  if (Array.isArray(content)) {
    for (const [i, block] of content.entries()) {
      const value = block?.text ?? contentText(block?.content);
      if (value) indexed.push(value);
      if (block?.type === 'text') {
        if (!text.length) position = records.length;
        text.push(block.text ?? '');
      } else if (block?.type === 'tool_use') {
        records.push(call(block.id, block.name, block.input, ['message', 'content', i]));
        argumentsForSearch.push(block.name, printable(block.input));
        if (typeof block.id === 'string' && block.id) hasCall = true;
      } else if (block?.type === 'tool_result') {
        records.push(result(block.tool_use_id, block.content, block.is_error, ['message', 'content', i]));
        if (typeof block.tool_use_id === 'string' && block.tool_use_id) hasResult = true;
      }
    }
  }

  // Keep one message at its first text block, even when tool blocks interrupt it.
  const body = text.filter(Boolean).join('\n');
  const away = row.type === 'system' && row.subtype === 'away_summary';
  const summary = away ? contentText(row.content) : typeof row.summary === 'string' ? row.summary : '';
  if (body || summary) {
    records.splice(position, 0, {
      kind: row.isCompactSummary || !body ? 'summary' : 'message',
      text: body || summary,
    });
  }
  const role = row.message?.role ?? (row.type === 'user' || row.type === 'assistant' ? row.type : null);
  const system = row.isMeta || row.message?.isMeta;
  const meta = !!(
    system || away || row.isCompactSummary || typeof row.interruptedMessageId === 'string' ||
    controlText(text.join('\n'))
  );
  return {
    nativeType: row.type,
    sidechain: row.isSidechain === true || context?.session.includes('/agent-'),
    usage: messageUsage('claude', row),
    usageId: typeof row.message?.id === 'string' ? row.message.id : undefined,
    nativeId: typeof row.uuid === 'string' ? row.uuid : typeof row.message?.id === 'string' ? row.message.id : undefined,
    parentId: typeof row.parentUuid === 'string' ? row.parentUuid : undefined,
    timestamp: row.timestamp,
    nativeRole: role,
    speaker: system ? 'system' : meta ? 'unknown' : hasResult && !hasCall ? 'tool' : speaker(role),
    annotation: { meta },
    cwd: row.cwd ?? null,
    gitBranch: row.gitBranch ?? null,
    // The existing index puts nested results inline and appends call arguments last.
    searchText: [indexed.join('\n'), away ? '' : summary, ...argumentsForSearch]
      .filter((v) => typeof v === 'string' && v)
      .join('\n'),
    records,
  };
}
