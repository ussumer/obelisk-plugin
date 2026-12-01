import { readFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { penguin } from './adapters/penguin.js';
import { fileProject } from './store/scope.js';
import { syncWorkspace } from './store/project.js';

const { trace_path } = JSON.parse(readFileSync(0, 'utf8'));
if (typeof trace_path === 'string' && isAbsolute(trace_path)) {
  const workspace = fileProject(penguin, trace_path);
  if (workspace && isAbsolute(workspace))
    syncWorkspace(workspace, { source: 'penguin', root: dirname(dirname(trace_path)), file: trace_path });
}
