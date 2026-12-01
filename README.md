# 本地会话记忆检索

开发时先运行 `npm ci` 和 `npm run build`。插件声明位于 `src/index.ts`，官方 `penguin-gen-ifaces` 读取它并生成 `ifaces.json`。TypeScript 编译器把 `src/runtime/` 编译到 `skills/history-research/scripts/`，随 Skill 安装到 Agent State。Agent 现场编写的查询仍是 `.mjs`。

`npm test` 和 `npm pack` 都会先重新构建。生成文件由构建命令管理。

从指定目录导入 Penguin、Codex、Claude Code、DeepSeek Harness 的会话历史，共用一个 SQLite/FTS5 索引。下面的命令从仓库根目录运行，已在 Node.js 26.13.1 验证。数据库路径由调用者指定。导入会保存原文，包括工具输入和输出。

```sh
node trace.mjs import history.db test/fixtures/penguin
node trace.mjs import history.db --source codex "${CODEX_HOME:-$HOME/.codex}/sessions"
node trace.mjs import history.db --source claude "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"
node trace.mjs import history.db --source dsh "${DSH_HOME:-$HOME/.dsh}/sessions"

node trace.mjs search history.db SQLite
node trace.mjs search history.db --source claude SQLite
node trace.mjs call history.db --source dsh SESSION_ID CALL_ID
node trace.mjs resolve history.db 'CITATION_JSON'
npm test
```

目录可以缩小到一个项目或日期。再次导入同一份历史时沿用同一目录根，引用中的分段路径相对于该根。把搜索或调用结果数组中的一个完整 JSON 对象传给 `resolve` 即可输出该条原始记录。搜索默认覆盖所有已导入来源，工具链按来源、会话、调用 ID 查询。`import` 和 `call` 省略来源时使用 Penguin。

| 来源 | 读取格式及引用单位 |
| --- | --- |
| Codex | 读取 rollout JSONL 和 .jsonl.zst，使用 session_meta 的 id。索引消息、可见事件和工具调用及返回。事件与响应项分别保留，二者有时会包含相同的对话文本。 |
| Claude Code | 读取 projects 下的会话 JSONL，使用 sessionId，缺失时使用文件名。子代理以所属会话和 agent 文件名区分。单行可有多个 tool_use 或 tool_result；每个 ID 都能定位到完整原行。 |
| DSH | 读取 session.jsonl、session.vN.jsonl 及对应的 .zstd。接受 v0–v4，按会话目录选最高代，同代优先压缩文件。识别 v3 嵌套工具结果、v4 工具消息和 code/ptc-dispatch 子调用。新一代导入后，检索使用新分段，已返回的旧引用仍可解析。 |

字节范围采用左闭右开区间，包含行尾。压缩输入以解压后的 JSONL 字节计算位置和摘要。当前入口针对本地会话日志做批量导入，每次重新扫描目录，按已结束的行入库。本入口处理会话日志。

格式对照使用本仓库归档的 Obelisk 提交 ae94d182 中的样例与版本说明。参见[资料目录](references/README.md)、[Codex rollout 写入器](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/recorder.rs)及 [DSH 存储和迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/README.md)。

## Agent 自写 JS 查询

使用 Node 26.13 或更高版本。在项目 Workspace 中准备只包含该项目授权历史的 `history.sqlite`，或在提问时给出索引路径。数据库是本次查询的数据范围。同一索引可包含多个 harness。回看已导入的月份无需重新导入。

```sh
node trace.mjs query history.sqlite ./review.mjs
node trace.mjs expand history.sqlite 'CITATION_JSON'
```

查询文件默认导出一个函数，可在 JavaScript 中组合多次参数化 SQL、FTS5 检索和原文读取。每次运行共用一个只读事务。运行器在单独的 Node 权限进程中执行项目查询，读取范围为脚本、运行器和指定索引。脚本输出 JSON，`expand` 输出引用对应的原始 JSONL。跨月筛选、时间边界、三种引用和字段示例见 [history-research Skill](skills/history-research/SKILL.md)。

宿主安装已在 PenguinHarness 0.2.20 验证。0.2.18 的服务端安装结果会额外报告缺少 index.js，即使 Skill 已能安装到 Agent。

在仓库运行 `npm pack`，将得到的包解压到一个临时目录，再执行 `penguin plugin install /绝对路径/package`。在 Penguin 的插件库中将该插件安装到目标 Agent，然后在该 Agent 的工作区用 `history-research` 提问。示例：“复盘 11 月和 12 月的存储决策。哪些结论有变化？给出决策消息、对应工具调用与结果，以及所属会话的引用。”

## 接入正在追加的日志

`import` 导入一个时间点的归档。要让后续查询自动看到新记录，使用 `track` 显式登记同一个项目的数据目录：

```sh
node trace.mjs track history.sqlite --source penguin /absolute/path/to/agent/traces
node trace.mjs track history.sqlite --source codex /absolute/path/to/project-rollouts
node trace.mjs refresh history.sqlite
node trace.mjs query history.sqlite ./review.mjs
```

`query`、`search` 和 `call` 在查询前刷新登记的目录，多个来源一起提交。只有完整换行的新增记录才进入索引，已登记的 JSONL 分段从上次字节位置继续解析。每次仍读取文件并核验已提交前缀的 SHA-256，压缩文件以解压后的字节核验。前缀被改写或登记的目录不可读时，查询会报告失败；`resolve` 和 `expand` 可离线复查先前已保存的引用。显式登记适用于来源目录与索引位于同一执行环境的部署。

Penguin 工具进程提供的 `PENGUIN_SESSION_ID` 与索引内 Penguin 会话精确匹配时，查询结果标记 `is_invoking`，用于区分当前 Agent 的检索操作与独立的历史证据。
