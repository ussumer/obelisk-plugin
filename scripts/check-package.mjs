import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkInstallation } from './install-test-plugin.mjs';

const home = mkdtempSync(join(tmpdir(), 'obelisk-install-'));
try {
  let archive;
  if (process.argv[2]) {
    archive = resolve(process.argv[2]);
  } else {
    execFileSync(
      process.execPath, [process.env.npm_execpath, 'pack', '--silent', '--pack-destination', home],
      { stdio: 'inherit' },
    );
    const bundles = readdirSync(home).filter((name) => name.endsWith('.tgz'));
    if (bundles.length !== 1) throw Error('Expected exactly one packed plugin');
    archive = join(home, bundles[0]);
  }
  execFileSync('tar', ['-xzf', archive, '-C', home]);
  await checkInstallation(join(home, 'package'), home);
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
