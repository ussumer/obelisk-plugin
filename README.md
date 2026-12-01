# 本地会话记忆检索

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
node --test test/*.test.mjs
```

目录可以缩小到一个项目或日期。再次导入同一份历史时沿用同一目录根，引用中的分段路径相对于该根。把搜索或调用结果数组中的一个完整 JSON 对象传给 `resolve` 即可输出该条原始记录。搜索默认覆盖所有已导入来源，工具链按来源、会话、调用 ID 查询。`import` 和 `call` 省略来源时使用 Penguin。

| 来源 | 读取格式及引用单位 |
| --- | --- |
| Codex | 读取 rollout JSONL 和 .jsonl.zst，使用 session_meta 的 id。索引消息、可见事件和工具调用及返回。事件与响应项分别保留，二者有时会包含相同的对话文本。 |
| Claude Code | 读取 projects 下的会话 JSONL，使用 sessionId，缺失时使用文件名。子代理以所属会话和 agent 文件名区分。单行可有多个 tool_use 或 tool_result；每个 ID 都能定位到完整原行。 |
| DSH | 读取 session.jsonl、session.vN.jsonl 及对应的 .zstd。接受 v0–v4，按会话目录选最高代，同代优先压缩文件。识别 v3 嵌套工具结果、v4 工具消息和 code/ptc-dispatch 子调用。新一代导入后，检索使用新分段，已返回的旧引用仍可解析。 |

字节范围采用左闭右开区间，包含行尾。压缩输入以解压后的 JSONL 字节计算位置和摘要。当前入口针对本地会话日志做批量导入，每次重新扫描目录，按已结束的行入库。独立的规则或记忆文档（如 CLAUDE.md）、跨会话摘要生成和宿主 Skill 属于不同的能力。

格式对照使用本仓库归档的 Obelisk 提交 ae94d182 中的样例与版本说明。参见[资料目录](references/README.md)、[Codex rollout 写入器](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/recorder.rs)及 [DSH 存储和迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/README.md)。
