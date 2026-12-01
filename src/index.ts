import { Component, type Plugin } from '@prismshadow/penguin-core/plugin';

@Component({
  contributes: {
    'PluginLibraryModule.hooks': [
      {
        id: 'obelisk.sync',
        version: '2026.12.01.1',
        path: 'hooks',
        user_prompt: [{ command: 'sync.mjs', timeout: 60 }],
      },
    ],
    'PluginLibraryModule.skills': [
      { id: 'obelisk.history', name: 'history-research', path: 'skills/history-research' },
    ],
  },
})
export class HistoryPlugin {}

export default { modules: [HistoryPlugin] } satisfies Plugin;
