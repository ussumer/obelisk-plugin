import type { DatabaseSync } from 'node:sqlite';
import type { ParseContext, ParsedTranscript, Speaker } from './transcript.js';
import type { DiscoverContext, IndexUnit } from './discovery.js';
import type { NativeRecord } from '../types.js';

export type SkippedLine = (start: number, end: number, blank: boolean) => void;
export interface HarnessAdapter {
  readLines?: typeof lines;
  defaultRoots(): readonly string[];
  // A sidecar's owner transcript supplies its space when the sidecar has no cwd.
  ownerFile?(file: string): string;
  // Optional parent transcript, relative to the same discovery root.
  parentTranscript?(segment: string): string | undefined;
  prepare?(db: DatabaseSync): {
    sidecar?(file: string, segment: string): number | undefined;
    finish?(session: string, segment: string): void;
  };
  id: string;
  discover(ctx: DiscoverContext): Iterable<IndexUnit>;
  // Resolve moves only after reading the native identity inside the file transaction.
  evidenceSegment?(root: string, segment: string, previous: readonly string[]): string;
  // Native stores may yield immutable rows (e.g. SQLite BLOBs) using a stable
  // segment key per native record/version and byte offsets within that record.
  nativeRecords?(
    file: string,
    unit: IndexUnit,
  ): Iterable<{ session: string; segment: string; start: number; raw: Buffer; row: NativeRecord }>;
  sessionId?(segment: string, bytes: Buffer): string | undefined;
  parse(row: NativeRecord, context?: ParseContext): ParsedTranscript;
  // Only these raw fields can be sent to graph extraction. Tool inputs,
  // paths and transport metadata are searchable but not evidence by default.
  evidencePaths?: string[][];
}
export const jsonl = (names: string[]) => names.filter((n) => n.endsWith('.jsonl'));
export function speaker(role: string | null | undefined): Speaker {
  return role === 'user' || role === 'assistant' || role === 'tool' || role === 'system'
    ? role
    : role === 'developer'
      ? 'system'
      : 'unknown';
}
export function* lines(bytes: Buffer, start = 0, onInvalid?: SkippedLine) {
  while (start < bytes.length) {
    const newline = bytes.indexOf(10, start);
    if (newline < 0) return;
    const raw = bytes.subarray(start, newline + 1);
    let row: NativeRecord;
    const text = raw.toString('utf8');
    try {
      row = JSON.parse(text);
    } catch (error) {
      if (onInvalid) {
        onInvalid(start, newline + 1, text.trim() === '');
        start = newline + 1;
        continue;
      }
      throw new Error(`Invalid record at byte ${start}: ${String(error)}`, { cause: error });
    }
    yield { start, raw, row };
    start = newline + 1;
  }
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => block?.text ?? contentText(block?.content))
    .filter(Boolean)
    .join('\n');
}

export function printable(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function controlText(text: string) {
  return (
    /^\s*<(?:system-reminder\b|task-notification\b|local-command\b|command-name>[^<]+<\/command-name>)/.test(
      text,
    ) || /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/.test(text)
  );
}
