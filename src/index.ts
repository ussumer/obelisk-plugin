import { Component, type Plugin } from '@prismshadow/penguin-core/plugin';

@Component({
  contributes: {
    'PluginLibraryModule.skills': [
      { id: 'obelisk.history', name: 'history-research', path: 'skills/history-research' },
    ],
  },
})
export class HistoryPlugin {}

export default { modules: [HistoryPlugin] } satisfies Plugin;
