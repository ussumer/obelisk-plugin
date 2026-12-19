import { lstatSync, readdirSync, realpathSync, type Dirent } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { Cursor } from '../store/delta.js';

export interface IndexUnit {
  path: string;     // Physical input for this pass.
  key: string;      // Cursor key within this source and root.
  segment: string;  // Evidence coordinate, independent of the current location.
}

export interface InventoryIssue {
  path: string;
  error: unknown;
}

export interface DiscoverContext {
  root: string;
  changedPaths?: readonly string[]; // undefined = reconcile, [] = no changes
  force: boolean;
  lastCursor(key: string): Readonly<Cursor> | undefined;
  previousCursor(key: string): Readonly<Cursor> | undefined;
  indexedSessions(session: string): readonly string[];
  reportIncompleteInventory(issue: InventoryIssue): void;
  reportSkippedArtifact(issue: InventoryIssue): void;
}

export function fileUnit(ctx: DiscoverContext, path: string, segment?: string): IndexUnit {
  const key = relative(ctx.root, path).split(sep).join('/');
  return { path, key, segment: segment ?? key };
}

type PickFiles = (names: string[], directory: string) => string[];

// Hints may include files which have disappeared or entire directories. Apply
// the same exclusions as a full walk, including symlinks in ancestor positions.
export function* discoverFiles(
  ctx: DiscoverContext,
  pick: PickFiles,
  skip?: (name: string) => boolean,
  rescanSiblings?: (changed: string) => boolean,
): Generator<IndexUnit> {
  const seen = ctx.changedPaths === undefined ? undefined : new Set<string>();
  const visited = ctx.changedPaths === undefined ? undefined : new Set<string>();
  function* visit(dir: string, recursive = true): Generator<IndexUnit> {
    if (visited?.has(dir)) return;
    if (recursive) visited?.add(dir);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      ctx.reportIncompleteInventory({ path: dir, error });
      return;
    }
    const files = entries.filter((e) => e.isFile()).map((e) => e.name);
    for (const name of pick(files, dir)) {
      const path = join(dir, name);
      if (seen?.has(path)) continue;
      seen?.add(path);
      yield fileUnit(ctx, path);
    }
    if (recursive) {
      for (const e of entries) {
        if (e.isDirectory() && !skip?.(e.name)) yield* visit(join(dir, e.name));
      }
    }
  }
  if (ctx.changedPaths === undefined) return yield* visit(ctx.root);

  const groups = new Map<string, Set<string>>();
  const directories = new Set<string>();
  const checked = new Set<string>();
  let physicalRoot: string | undefined;
  for (let path of new Set(ctx.changedPaths)) {
    const rel = relative(ctx.root, path);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) continue;
    if (!rel) {
      directories.add(ctx.root);
      continue;
    }
    try {
      let parent = ctx.root;
      const blocked = rel.split(sep).slice(0, -1).some((part) => {
        parent = join(parent, part);
        if (checked.has(parent)) return false;
        if (skip?.(part) || !lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return true;
        checked.add(parent);
        return false;
      });
      if (blocked) continue;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      // A Windows notification can spell the same file differently from
      // readdir. Use the on-disk spelling for cursor and evidence keys.
      if (process.platform === 'win32' && stat && !stat.isSymbolicLink()) {
        physicalRoot ??= realpathSync.native(ctx.root);
        const actual = relative(physicalRoot, realpathSync.native(path));
        if (isAbsolute(actual) || actual === '..' || actual.startsWith('..' + sep) ||
            (skip && actual.split(sep).slice(0, -1).some(skip))) continue;
        path = join(ctx.root, actual);
      }
      if (stat?.isDirectory()) {
        if (!skip?.(basename(path))) directories.add(path);
      } else if (stat?.isFile() || (!stat && rescanSiblings?.(basename(path)))) {
        const dir = dirname(path);
        if (!groups.has(dir)) groups.set(dir, new Set());
        groups.get(dir)!.add(basename(path));
      }
    } catch (error) {
      ctx.reportIncompleteInventory({ path, error });
    }
  }
  // Discover parents before dependants, even for a reverse-ordered event batch.
  for (const [dir, names] of [...groups].sort(([a], [b]) => a.length - b.length)) {
    if (rescanSiblings && [...names].some(rescanSiblings)) yield* visit(dir, false);
    else for (const name of pick([...names], dir)) {
      const path = join(dir, name);
      seen!.add(path);
      yield fileUnit(ctx, path);
    }
  }
  for (const dir of directories) yield* visit(dir);
}
