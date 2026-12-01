// The host copies a Skill directory into Agent State. Compile everything the
// runner needs there; the manifest and compatibility entry points are package files.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const skillScripts = 'skills/history-research/scripts';
rmSync(join(root, skillScripts), { recursive: true, force: true });
rmSync(join(root, 'ifaces.json'), { force: true });

// Preserve the original CLI and library import paths without shipping TS.
writeFileSync(join(root, 'trace.mjs'), `import './${skillScripts}/cli.js';\n`);
for (const name of ['claude-workflows', 'sources', 'trace']) {
  writeFileSync(join(root, 'src', name + '.mjs'), `export * from '../${skillScripts}/store/${name}.js';\n`);
}
