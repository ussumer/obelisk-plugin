# Obelisk · 跨会话记忆检索

[English](README.en.md) · [使用手册](docs/usage.md) · [更新记录](CHANGELOG.md)

Obelisk 是一个 PenguinHarness 插件。它让 Agent 在当前工作区的 Penguin、Claude Code、Codex 和 DeepSeek Harness 历史中查找决策、工具调用和执行结果，并给出可回查的原文引用。

## 快速开始

把 Obelisk 安装到目标 Agent 后，在原项目工作区使用插件卡片的**快速开始**。它会列出最多三个会话中最近的用户请求，附上日期、来源、会话 ID 和原文引用。第一次使用无需配置模型。

也可以直接向 Agent 提问。

> 用 history-research 查一下上次为什么保留 SQLite。找出做决定的消息、相关测试命令和失败输出，附上会话引用。

如果只看到当前会话或没有记录，请先核对工作区与日志目录。[排查扫描状态](docs/usage.md#第一次使用)

## 安装与升级

需要 Node.js 24.14 以上的 24.x，或 26.13 及以上版本。宿主安装使用 PenguinHarness 0.2.20 验证过。

1. 准备 `penguin-harness-obelisk-0.3.2.tgz`。从源码构建时，在仓库根目录依次运行 `npm ci` 和 `npm pack`。已有安装包可跳过构建。
2. 在宿主机器上把安装包解压到一个新的空目录，运行 `penguin plugin install /绝对路径/package`。路径指向解压出的 `package` 目录。
3. 在 Penguin 插件库中选择 Obelisk，安装到目标 Agent。升级时也要更新 Agent 上的副本。打开新的会话，使用快速开始。

安装包带一个 `history-research` Skill 和一个 `user_prompt` 钩子。不需要常驻进程或独立数据库服务。

从 0.2 升级时，请先备份需要保留的历史库。首次完整同步会升级当前工作区的索引。自定义 SQL 请改用 `messages.role` 和 `messages.text`，全文检索用 `fts()`。[旧库迁移与 SQL 示例](docs/usage.md#历史库升级与查询)

## 用示例数据试查

以下命令在仓库根目录运行，只读取随仓库提供的测试会话。将 `demo.sqlite` 换成一个未使用的数据库路径。

```sh
npm run build
node trace.mjs import demo.sqlite test/fixtures/penguin
node trace.mjs search demo.sqlite SQLite
```

搜索结果包含会话、分段、字节范围和摘要。将单条结果作为 JSON 参数传给 `node trace.mjs resolve demo.sqlite 'CITATION_JSON'` 即可取回原始记录。

## 数据和权限

- 提示钩子启动 Node 进程，同步当前 Penguin 轨迹。Skill 查询前会扫描项目目录之外的本地会话目录，按工作区归属导入记录。
- SQLite 索引保留原文，包括工具输入和输出。默认位置为 `~/.local/share/penguin-obelisk`，可用 `OBELISK_DATA_HOME` 修改。显式指定归档时，查询可读取该库的全部内容。
- 默认检索使用本地 SQLite、FTS5 和只读查询接口。插件本身不调用模型，查询结果会返回给发起请求的 Agent。只运行可信的 JavaScript 查询脚本。
- 实验性 Graph View 可追踪结论版本与依赖。显式启用模型抽取、更新或结晶综合时，所选历史片段会发送给配置的模型服务。请先核对[模型服务与调用预算](docs/usage.md#配置模型与抽取)。

## 开发与验证

- `npm test` 构建插件并运行回归测试。
- 构建后运行 `node scripts/bench-stage1.mjs`，用 5,010 条合成记录对比 0.2.0 与当前版的导入、查询和库大小，并核对迁移前后的引用、原文和变更水位。需要本地 Git 中有 `f81b7fe`。
- `npm run test:package` 使用临时 Agent 安装打包产物，验证双语卡片、图标、钩子、快速开始和原文引用。也可用 `npm run test:package -- ./penguin-harness-obelisk-0.3.2.tgz` 核验本地构建的包。
- `python -B eval/verify.py` 离线复算 2026-12-12 的历史配对评测。每个基准仅覆盖一份历史，部分问题用于调试。当前版本已调整中文检索与候选截断处理，旧分数不能直接代表当前版本。

在[源码仓库](https://github.com/ussumer/obelisk-plugin)中，`docs/graph-view.md` 说明图的构建与更新机制，`eval/README.md` 记录配对结果和局限。

[Skill 接口](skills/history-research/SKILL.md) · [社区任务 #91](https://github.com/Prism-Shadow/penguin-harness-community/issues/91) · [反馈问题](https://github.com/ussumer/obelisk-plugin/issues)

插件原创代码采用 [MIT 许可证](LICENSE)。测试样本和评测数据保留各自的来源与许可。
