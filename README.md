# Obelisk · 跨会话记忆检索

Obelisk 是一个 PenguinHarness 插件。它让 Agent 在当前工作区的 Penguin、Claude Code、Codex 和 DeepSeek Harness 历史中查找决策、工具调用和执行结果，并给出可回查的原文引用。

例如，可以问 Agent “上次为什么决定保留 SQLite？找出做决定的消息、相关测试命令和失败输出，附上会话引用。”

## 从源码安装

需要 Node.js 24.14 以上的 24.x，或 26.13 及以上版本。宿主安装使用 PenguinHarness 0.2.20 验证过。

1. 在仓库根目录运行 `npm ci`，再运行 `npm pack`。打包时会编译运行时并生成 `ifaces.json`。
2. 将生成的 `.tgz` 解压到一个空目录。在宿主机器上运行 `penguin plugin install /绝对路径/package`，路径指向解压出来的 `package` 目录。
3. 在 Penguin 插件库中把插件安装到目标 Agent。在项目工作区提问，指定使用 `history-research`，要求附上原文引用。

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
- 默认检索使用本地 SQLite、FTS5 和只读查询接口，不调用模型。实验性 Graph View 可追踪结论版本与依赖。启用模型抽取、更新或结晶综合时，所选历史片段会发送给配置的模型服务。

## 开发与验证

`npm test` 会构建插件并运行回归测试。运行 `python -B eval/verify.py` 可离线复算 2026-12-12 的历史配对评测。该评测包含用于调试的问题，且每个基准仅覆盖一份历史。当前分支已调整中文检索与候选截断处理，旧分数不能直接代表当前版本。

[使用手册](docs/usage.md) · [Graph View 设计](docs/graph-view.md) · [Skill 接口](skills/history-research/SKILL.md) · [评测与局限](eval/README.md) · [社区任务 #91](https://github.com/Prism-Shadow/penguin-harness-community/issues/91)

插件原创代码采用 [MIT 许可证](LICENSE)。测试样本和评测数据保留各自的来源与许可。
