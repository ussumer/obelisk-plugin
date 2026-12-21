import { Component, type Plugin } from '@prismshadow/penguin-core/plugin';

@Component({
  contributes: {
    'PluginLibraryModule.cards': [
      {
        id: 'penguin-harness-obelisk.card',
        title: 'Obelisk',
        titleZh: 'Obelisk · 跨会话记忆检索',
        descriptionZh: '从当前工作区的 Penguin、Claude Code、Codex 和 DeepSeek Harness 历史中找回工程决策，核对当时的工具调用和结果。默认在本地检索，附原文引用。可选图视图用于追踪结论变化和依赖。',
        shortDescription: 'Trace past decisions back to messages and tool results.',
        shortDescriptionZh: '找回过去的决策，核对原始消息和工具结果。',
        category: 'software-development',
        preinstall: false,
        defaultInstall: false,
        icon: 'icon.svg',
        quickStart: {
          prompt: 'Use the history-research Skill and its recent.mjs example to find up to three earlier sessions in this workspace. Summarize what I asked in each, with the date, source and original reference. If none are available, explain what was scanned. Use local history only and leave Graph View off.',
          promptZh: '使用 history-research 技能的 recent.mjs 示例，找出当前工作区最近的三次历史会话。概括我当时分别提出了什么请求，附日期、来源和原文引用。没有记录时说明扫描情况。只查本地历史，不启用图视图。',
          skills: ['history-research'],
        },
        references: [
          'https://github.com/tommy0103/obelisk',
          'https://mem.nowledge.co/docs/knowledge-graph',
        ],
      },
    ],
    'PluginLibraryModule.hooks': [
      {
        id: 'penguin-harness-obelisk.sync',
        version: '2026.12.20.1',
        path: 'hooks',
        user_prompt: [{ command: 'sync.mjs', timeout: 60 }],
      },
    ],
    'PluginLibraryModule.skills': [
      { id: 'penguin-harness-obelisk.history', name: 'history-research', path: 'skills/history-research' },
    ],
  },
})
export class HistoryPlugin {}

export default { modules: [HistoryPlugin] } satisfies Plugin;
