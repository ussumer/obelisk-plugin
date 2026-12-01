import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { adapters, adapterFor } from '../adapters/index.js';
export { lines } from '../adapters/contract.js';
export const sources = adapters.map((a) => a.id);
export const segments = (dir: string, source: string) => adapterFor(source).discover(dir);
export const sessionId = (source: string, segment: string, bytes: Buffer) =>
  adapterFor(source).sessionId?.(segment, bytes);
export function readSegment(file: string) {
  const bytes = readFileSync(file);
  return /\.zstd?$/.test(file) ? zstdDecompressSync(bytes) : bytes;
}
