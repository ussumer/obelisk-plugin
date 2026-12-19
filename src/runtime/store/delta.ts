import { closeSync, fstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';

export interface Cursor {
  session: string;
  byte_end: number;
  tail_hash: string;
  file_size: number;
  modified: string;
  identity: string;
}
export function matchesCursor(stat: BigIntStats, cursor: Cursor) {
  return Number(stat.size) === cursor.file_size && String(stat.mtimeNs) === cursor.modified &&
    stat.dev + '/' + String(stat.ino) === cursor.identity;
}

const tailSize = 4096;
const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
function readRange(fd: number, start: number, length: number) {
  const buf = Buffer.allocUnsafe(length);
  for (let n = 0; n < length; ) {
    const count = readSync(fd, buf, n, length - n, start + n);
    if (!count) throw new Error('File truncated while indexing');
    n += count;
  }
  return buf;
}

// Positions always refer to decompressed JSONL. A changed zstd container is
// decoded as a whole; ordinary append-only files seek directly to the tail.
export function readDelta(
  path: string, cursor?: Cursor, force = false, header?: { end: number; sha256: string },
) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size),
      modified = String(stat.mtimeNs),
      identity = stat.dev + '/' + String(stat.ino);
    if (!force && cursor && matchesCursor(stat, cursor))
      return null;
    const compressed = /\.zstd?$/.test(path);
    const offset = cursor?.byte_end ?? 0;
    // Growth of a compressed file says nothing about its decompressed prefix.
    const fullCheck = !!cursor && (force || compressed || identity !== cursor.identity || size <= cursor.file_size);
    const base = fullCheck ? 0 : Math.max(0, offset - tailSize);
    if (!compressed && size < offset) throw new Error('Previously imported trace prefix changed (truncated)');
    // An in-place rewrite can preserve the inode and the last 4 KiB.
    // Check the native identity on the same descriptor as the append.
    if (base && header && digest(readRange(fd, 0, header.end)) !== header.sha256)
      throw Error('Previously imported trace prefix changed (session header)');
    const bytes = compressed
      ? zstdDecompressSync(readRange(fd, 0, size)).subarray(base)
      : readRange(fd, base, size - base);
    const localOffset = offset - base;
    if (
      cursor &&
      (bytes.length < localOffset ||
        digest(bytes.subarray(Math.max(0, localOffset - tailSize), localOffset)) !== cursor.tail_hash)
    ) {
      throw new Error('Previously imported trace prefix changed (tail mismatch)');
    }
    const end = bytes.lastIndexOf(10) + 1;
    return {
      bytes,
      base,
      localOffset,
      end,
      fullCheck,
      size,
      modified,
      identity,
      tailHash: digest(bytes.subarray(Math.max(0, end - tailSize), end)),
    };
  } finally {
    closeSync(fd);
  }
}
