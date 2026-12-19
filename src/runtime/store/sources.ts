import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { adapters, adapterFor } from '../adapters/index.js';
import { resolve } from 'node:path';
export { lines } from '../adapters/contract.js';
export const sources = adapters.map((a) => a.id);
// Compatibility entry point for callers that only enumerate paths.
export function* segments(dir: string, source: string) {
  const fail = (issue: { error: unknown }) => { throw issue.error; };
  for (const unit of adapterFor(source).discover({
    root: resolve(dir), force: false, lastCursor: () => undefined, previousCursor: () => undefined,
    indexedSessions: () => [], reportIncompleteInventory: fail, reportSkippedArtifact: fail,
  })) yield unit.path;
}
export const sessionId = (source: string, segment: string, bytes: Buffer) =>
  adapterFor(source).sessionId?.(segment, bytes);
export function readSegment(file: string) {
  const bytes = readFileSync(file);
  return /\.zstd?$/.test(file) ? zstdDecompressSync(bytes) : bytes;
}
