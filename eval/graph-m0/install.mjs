// Install the unpacked npm artifact into a fresh agent using Penguin's host installer.
import { agentStateDir, installPlugin, readLibraryPackage } from '@prismshadow/penguin-core';
import { mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [bundle, destination] = process.argv.slice(2);
const server = resolve(destination);
mkdirSync(server); // Refuse to reuse or modify an existing agent.
await installPlugin(server, 'graph_eval', 'baseline', readLibraryPackage(realpathSync(bundle)));
const state = agentStateDir(server, 'graph_eval', 'baseline');
console.log(realpathSync(join(state, 'skills', 'history-research', 'scripts', 'query.mjs')));
