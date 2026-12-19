import { lstatSync, readdirSync, realpathSync, type Dirent } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

export interface IndexUnit {
  path: string;     // Physical input for this pass.
  key: string;      // Cursor key within this source and root.
  segment: string;  // Evidence coordinate, independent of the current location.
}

export interface DiscoverContext {
  root: string;
  changedPaths?: readonly string[]; // undefined = reconcile, [] = no changes
  reportIncompleteInventory(issue: { path: string; error: unknown }): void;
}

type PickFiles = (names: string[], directory: string) => string[];

// Partial scans and cross-root lookups must follow the same boundaries as readdir.
function insideRoot(root: string, path: string, skip?: (name: string) => boolean, checked?: Set<string>) {
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return false;
  let parent = root;
  for (const part of rel.split(sep).slice(0, -1)) {
    parent = join(parent, part);
    if (checked?.has(parent)) continue;
    if (skip?.(part) || !lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return false;
    checked?.add(parent);
  }
  return true;
}

export function regularFile(root: string, path: string) {
  return insideRoot(root, path) && lstatSync(path, { throwIfNoEntry: false })?.isFile();
}

// Hints may include files which have disappeared or entire directories. Apply
// the same exclusions as a full walk, including symlinks in ancestor positions.
export function* discoverFiles(
  ctx: DiscoverContext,
  pick: PickFiles,
  skip?: (name: string) => boolean,
  rescanSiblings?: (changed: string) => boolean,
): Generator<IndexUnit> {
  const full = !ctx.changedPaths || ctx.changedPaths.includes(ctx.root);
  const seen = full ? undefined : new Set<string>();

  function* selected(dir: string, names: string[]) {
    for (const name of pick(names, dir)) {
      const path = join(dir, name);
      if (seen?.has(path)) continue;
      seen?.add(path);
      const key = relative(ctx.root, path).split(sep).join('/');
      yield { path, key, segment: key };
    }
  }

  function* visit(dir: string, recursive = true): Generator<IndexUnit> {
    if (seen?.has(dir)) return;
    if (recursive) seen?.add(dir);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      ctx.reportIncompleteInventory({ path: dir, error });
      return;
    }
    yield* selected(dir, entries.filter((e) => e.isFile()).map((e) => e.name));
    if (recursive) {
      for (const e of entries) {
        if (e.isDirectory() && !skip?.(e.name)) yield* visit(join(dir, e.name));
      }
    }
  }
  if (full) return yield* visit(ctx.root);

  const siblings = new Set<string>();
  const checked = new Set<string>();
  let physicalRoot: string | undefined;
  for (let path of new Set(ctx.changedPaths)) {
    try {
      if (!insideRoot(ctx.root, path, skip, checked)) continue;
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
      const name = basename(path);
      const dir = dirname(path);
      if (stat?.isDirectory()) {
        if (!skip?.(name)) yield* visit(path);
      } else if ((!stat || stat.isFile()) && rescanSiblings?.(name)) {
        // A missing twin or generation can change which remaining file is active.
        if (!siblings.has(dir)) yield* visit(dir, false);
        siblings.add(dir);
      } else if (stat?.isFile()) {
        yield* selected(dir, [name]);
      }
    } catch (error) {
      ctx.reportIncompleteInventory({ path, error });
    }
  }
}
