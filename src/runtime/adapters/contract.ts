import type { DatabaseSync } from 'node:sqlite';
import type { ToolEvent } from './tools.js';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { NativeRecord } from '../types.js';

export interface Projection {
  annotation?: { form?: 'event' | 'response'; hidden?: boolean; meta?: boolean; promptText?: string };
  kind?: string;
  timestamp?: string;
  body: string;
  links: { id: string; kind: string }[];
  role: string | null;
  speaker: 'user' | 'assistant' | 'tool' | 'system' | 'unknown';
  projectPath: string | null;
  gitBranch: string | null;
}
export type SkippedLine = (start: number, end: number, blank: boolean) => void;
export interface HarnessAdapter {
  readLines?: typeof lines;
  defaultRoot(): string;
  // A sidecar's owner transcript supplies its space when the sidecar has no cwd.
  ownerFile?(file: string): string;
  // Optional parent transcript, relative to the same discovery root.
  parentTranscript?(segment: string): string | undefined;
  prepare?(db: DatabaseSync): {
    sidecar?(file: string, segment: string): number | undefined;
    finish?(session: string, segment: string): void;
  };
  tools?(row: NativeRecord): ToolEvent[];
  id: string;
  discover(root: string): Iterable<string>;
  // Native stores may yield immutable rows (e.g. SQLite BLOBs) using a stable
  // segment key per native record/version and byte offsets within that record.
  nativeRecords?(
    file: string,
  ): Iterable<{ session: string; segment: string; start: number; raw: Buffer; row: NativeRecord }>;
  sessionId?(segment: string, bytes: Buffer): string | undefined;
  normalize(row: NativeRecord): Projection;
  segmentName?(relativePath: string): string;
}
export function* walk(
  dir: string,
  pick: (names: string[], dir: string) => string[],
  skip?: (name: string) => boolean,
): Generator<string> {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const name of pick(
    entries.filter((e) => e.isFile()).map((e) => e.name),
    dir,
  ))
    yield join(dir, name);
  for (const entry of entries)
    if (entry.isDirectory() && !skip?.(entry.name)) yield* walk(join(dir, entry.name), pick, skip);
}
export const jsonl = (names: string[]) => names.filter((n) => n.endsWith('.jsonl'));
export function speaker(role: string | null | undefined): Projection['speaker'] {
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
