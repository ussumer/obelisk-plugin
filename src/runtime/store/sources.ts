import { type NativeRecord } from '../types.js';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

export const sources = ['penguin', 'codex', 'claude', 'dsh'];
const generation = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/;

export function* segments(dir: string, source: string): Generator<string> {
  let selected;
  let version = -1;
  const entries = readdirSync(dir, { withFileTypes: true });
  const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Claude stores large tool attachments alongside the transcript.
      if (source !== 'claude' || entry.name !== 'tool-results') yield* segments(path, source);
    } else if (entry.isFile()) {
      if (source === 'dsh') {
        const match = generation.exec(entry.name);
        if (!match) continue;
        const n = Number(match[1] ?? 0);
        if (n > version || (n === version && match[2])) {
          selected = path;
          version = n;
        }
      } else if (source === 'claude' && basename(dir) === 'workflows' && entry.name.endsWith('.json')) {
        yield path;
      } else if (entry.name.endsWith('.jsonl') || (source === 'codex' && entry.name.endsWith('.jsonl.zst'))) {
        if (source === 'codex' && entry.name.endsWith('.zst') && names.has(entry.name.slice(0, -4))) continue;
        yield path;
      }
    }
  }
  if (selected) yield selected;
}

export function readSegment(file: string) {
  const data = readFileSync(file);
  return /\.zstd?$/.test(file) ? zstdDecompressSync(data) : data;
}

export function* lines(bytes: Buffer, start = 0) {
  while (start < bytes.length) {
    const newline = bytes.indexOf(10, start);
    if (newline < 0) return;
    const raw = bytes.subarray(start, newline + 1);
    let row: NativeRecord;
    try {
      row = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      throw new Error(`Invalid record at byte ${start}: ${String(error)}`, { cause: error });
    }
    yield { start, raw, row };
    start = newline + 1;
  }
}

export function sessionId(source: string, segment: string, bytes: Buffer) {
  const first = lines(bytes).next().value?.row;
  if (!first) return;
  let id;
  switch (source) {
    case 'claude': {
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
      break;
    }
    case 'dsh':
      if (
        (first.version ?? 0) !== Number(generation.exec(basename(segment))![1] ?? 0) ||
        (first.version ?? 0) > 4
      )
        throw new Error('Unsupported or inconsistent DSH format generation');
      if (first.type === 'session') id = first.id;
      break;
    case 'codex':
      if (first.type === 'session_meta') id = first.payload?.id;
      break;
    case 'penguin':
      if (first.type === 'session_meta') id = first.payload?.session_id;
  }
  if (typeof id !== 'string' || !id) throw new Error('Missing session identity');
  return id;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => block?.text ?? contentText(block?.content))
    .filter(Boolean)
    .join('\n');
}

function printable(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function project(source: string, row: NativeRecord) {
  const { type, payload: p = {}, data = {} } = row;
  const parts = [];
  const links: { id: string; kind: string }[] = [];
  const link = (id: unknown, kind: string | undefined) => {
    if (typeof id === 'string' && id && kind) links.push({ id, kind });
  };
  let kind: string | undefined = type;
  let timestamp = row.timestamp;
  switch (source) {
    case 'penguin':
      kind = p.type;
      parts.push(p.text, p.output, p.arguments);
      link(p.tool_call_id, kind);
      break;
    case 'codex':
      kind = p.type ?? type;
      if (type === 'event_msg') parts.push(p.message);
      if (type === 'compacted') parts.push(p.message);
      if (type === 'response_item') {
        parts.push(
          contentText(p.content),
          p.name,
          printable(p.arguments),
          printable(p.input),
          typeof p.output === 'string' ? p.output : contentText(p.output)
        );
        if (['function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call'].includes(kind))
          link(p.call_id, 'tool_call');
        if (['function_call_output', 'custom_tool_call_output', 'tool_search_output'].includes(kind))
          link(p.call_id, 'tool_call_output');
      }
      break;
    case 'claude': {
      const content = row.message?.content;
      parts.push(contentText(content), row.summary);
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === 'tool_use') {
          link(block.id, 'tool_call');
          parts.push(block.name, printable(block.input));
        }
        if (block?.type === 'tool_result') link(block.tool_use_id, 'tool_call_output');
      }
      break;
    }
    case 'dsh': {
      const millis = row.time ?? row.createdAt;
      if (typeof millis === 'number' && Number.isFinite(millis)) timestamp = new Date(millis).toISOString();
      const msg = data.message;
      if (type.endsWith('/message') || type === 'tool/result')
        parts.push(contentText(msg?.content ?? data.content));
      if (type === 'tool/call') {
        parts.push(data.name, printable(data.arguments));
        link(data.callId, 'tool_call');
      }
      if (type === 'tool/result') {
        link(msg?.toolCallId ?? msg?.source?.callId, 'tool_call_output');
        for (const block of msg?.content ?? []) link(block.toolCallId, 'tool_call_output');
      }
      if (type === 'tool/ptc-dispatch' || type === 'tool/code-dispatch') {
        parts.push(data.name, printable(data.arguments), contentText(data.content));
        link(data.subCallId, 'tool_call');
        link(data.subCallId, 'tool_call_output');
      }
    }
  }
  return { kind, timestamp, links, body: parts.filter((v) => typeof v === 'string' && v).join('\n') };
}
