import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Fixtures that compute a workspace hash or assert stored paths need the
// physical directory name, even under macOS /var or a Windows 8.3 alias.
export function fixtureDir(prefix) {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}
