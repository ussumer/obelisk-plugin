# Obelisk 使用手册

## 第一次使用

在 Penguin 的插件库把 Obelisk 安装到目标 Agent，打开目标工作区，使用卡片的快速开始。它按用户请求的时间倒序返回最多三个会话，每个会话取最近一条可见请求。日期未知的记录排在已知日期后。摘录最多 240 个字符，核对完整记录要用返回的 `stable_ref`。

也可以把 `SKILL_DIR` 设为 Agent State 中 `skills/history-research` 的绝对路径，直接从工作区运行随包脚本。

```sh
node "$SKILL_DIR/scripts/query.mjs" "$SKILL_DIR/examples/recent.mjs"
node "$SKILL_DIR/scripts/query.mjs" "$SKILL_DIR/examples/research.mjs" -- "为什么保留 SQLite？"
```

| 情况 | 怎么检查 |
| --- | --- |
| 没有历史请求 | 检查是否在原工作区根目录运行。新工作区可能只有当前会话，已识别的当前 Penguin 会话会被排除。 |
| `currentSessionExcluded` 为假 | 宿主未提供可匹配的会话 ID。忽略当前提问本身。 |
| `scans` 出现 `unscanned-missing-root` 或 `scanned-empty` | 该来源的目录不存在或没有候选文件。只使用部分宿主时很常见。需要时设置下方的日志根路径。 |
| `read-failed` | 本次读取不完整。检查宿主进程能否读取日志，以及终端中的导入警告。已有缓存可能仍可查询。 |
| 升级后没有新的入口 | 重新将新版插件安装到目标 Agent，检查该 Agent 的 Skill 目录里是否有 `examples/recent.mjs`。 |

## 导入与查询

从指定目录导入 Penguin、Codex、Claude Code、DeepSeek Harness 的会话历史，共用一个 SQLite/FTS5 索引。下面的命令从仓库根目录运行，已在 Node.js 26.13.1 验证。显式归档命令由调用者指定数据库路径。导入会保存原文，包括工具输入和输出。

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
| DSH | 读取 session.jsonl、session.vN.jsonl 及对应的 .zstd。接受 v0–v4，原文层保存发现的各代，逻辑视图选已就绪的最高代，同代优先压缩文件。识别 v3 嵌套工具结果、v4 工具消息和 code/ptc-dispatch 子调用。新一代导入后，检索使用新分段，已返回的旧引用仍可解析。 |

字节范围采用左闭右开区间，包含行尾。压缩输入以解压后的 JSONL 字节计算位置和摘要。当前入口针对本地会话日志做批量导入，每次重新扫描目录，按已结束的行入库。本入口处理会话日志。

格式对照参见 [Obelisk](https://github.com/tommy0103/obelisk/tree/ae94d182a3811a4f6a1d5128fc666a96e5bee113)、[Codex rollout 写入器](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/recorder.rs)及 [DSH 存储和迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/README.md)。

### 中文检索

`node trace.mjs search history.db 数据库` 会在可见正文中查找连续片段。Skill 中的 `fts("数据库")` 仍按 FTS5 分词匹配。遇到连续中文漏查时，用 `fts(["数据库", "本地文件"], {limit: 10})` 按字面片段补查，再用 `resolve` 核对原文。示例脚本 `research.mjs` 在首轮索引零命中时自动尝试中文分词补查。补查需要扫描正文，结果上限不限制扫描行数。

## Agent 自写 JS 查询

支持 Node 24.14+（24.x）及 Node 26.13+。从 Workspace 根目录运行已安装的 Skill。默认按规范化的工作区绝对路径独立建库，根目录为 `$OBELISK_DATA_HOME`，缺省为 `~/.local/share/penguin-obelisk`，数据库在 `projects/<工作区路径的 SHA-256>/history.sqlite`。普通 user_prompt hook 只同步当前 Penguin trace，Skill 查询前会发现并增量导入四个来源。文件内的项目路径必须能匹配当前工作区，缺失归属的历史可手工导入显式归档。直接传入数据库时，整个指定库都是该查询的授权范围。下面的 `SKILL_DIR` 指向已安装的 `history-research` 目录。

把下列内容保存为 `review.js`。查询脚本可以直接调用函数，支持 `await`。用 `return` 返回可序列化的结果，`console.log` 等诊断信息写到 stderr。

```js
const hits = search(args[0] ?? "SQLite", { limit: 5, contextLimit: 2 });
return hits.map(({ session, message, context }) => ({
  session: session.id, invoking: session.is_invoking === true,
  text: message.text, ref: message.stable_ref, context
}));
```

```sh
node "$SKILL_DIR/scripts/query.mjs" ./review.js -- SQLite
node trace.mjs --query ./review.js
node trace.mjs --query history.sqlite ./review.js
```

只执行可信脚本。`.js` 或显式 `--query` 使用当前进程的 Node VM 提供函数作用域。同步执行上限为 30 秒，异步等待不计入此限制。VM 不隔离恶意代码。原有 `.mjs` 默认导出函数仍用 `node trace.mjs query history.sqlite ./review.mjs` 运行，保留受限子进程。两种入口均在同一只读事务内执行各次查询。只有显式指定 `--graph` 或 `--snapshot` 才会读取图。

| 用途 | 调用方式 |
| --- | --- |
| 了解范围 | `overview()` 返回项目、来源和会话统计。`sessions({ source, project, after, before, limit })` 按结束时间倒序排列。只有 `sessions` 会在会话 ID 无精确命中时按字面片段寻找至多 10 个候选。 |
| 搜索 | `search(text, opts)` 在取前 20 条之前筛选 `source`、`sessionId`、`projectPath`、`project`、`cwd` 和时间。时间边界用严格大于和小于。FTS5 语法无效时按词转义，`fallback: 'or'` 只在首轮无结果时放宽匹配。 |
| 阅读 | `contextLimit` 为每条命中返回 0 至 6 条时间邻居。用 `snippetTokens` 取 1 至 64 个分词的摘录。摘录可能包含工具参数，核实原文用 `raw(message.uuid, { offset: 0, limit: 10000 })`，按字符分页。 |
| 消息 | `messages(uuid)` 精确定位，`messages({ around: uuid, beforeCount: 3, afterCount: 2 })` 取时间窗口。父链用 `relation: 'parents'` 且向后条数为 0。锚点也接受 `stable_ref`。 |
| 翻页 | `messages({ sessionId, source, limit: 20, cursor })` 将上页的 `nextCursor` 原样传入。每页最多 500 条，按时间和 UUID 排序。同一会话 ID 对应多个来源或项目时，用 `source` 和 `projectPath` 消除歧义。 |
| 追溯 | `summaries({ source })` 只返回原生摘要，结果中 `provider` 表示来源，`source` 表示摘要类型。`fileHistory(path)` 按时间正序列出文件工具调用，`failures({ limit: 5 })` 返回失败结果、调用和后续消息。 |
| 子任务 | `subagents(sessionId)`、`workflows(sessionId)` 和 `workflowTree(runId)` 返回成员、状态与消息数。 |
| 兼容 | `recent(n)`、`context(uuid)`、`trace(uuid)`、`thread(sessionId)` 分别用于最近会话、消息上下文、祖先链和整段会话。 |

查询使用本库已有的四种来源名。隐藏记录、重复镜像和已失效的 DSH 代际不会因 `includeInactive` 被重新引入。插件不维护官方独立的 Markdown 记忆库，`overview()` 中的记忆统计为空，Graph View 单独查询。

宿主安装已在 PenguinHarness 0.2.20 验证。0.2.18 的服务端安装结果会额外报告缺少 index.js，即使 Skill 已能安装到 Agent。

安装步骤见[项目首页](../README.md)。

## 接入正在追加的日志

`import` 导入一个时间点的归档。要让后续查询自动看到新记录，使用 `track` 显式登记同一个项目的数据目录：

```sh
node trace.mjs track history.sqlite --source penguin /absolute/path/to/agent/traces
node trace.mjs track history.sqlite --source codex /absolute/path/to/project-rollouts
node trace.mjs refresh history.sqlite
node trace.mjs --query history.sqlite ./review.js
```

刷新以文件为回滚边界。健康文件继续导入，损坏文件的路径和原因写到 stderr 与 `import_issues`。普通 JSONL 通过文件身份、大小、修改时间和已提交尾部最多 4096 字节进行增量检查，完成换行后才发布新记录。尾检不能发现保留相同尾块的中段篡改。压缩文件发生变化时需重新解压。既有引用继续指向数据库内的原字节。

Penguin 工具进程提供的 `PENGUIN_SESSION_ID` 与索引内 Penguin 会话精确匹配时，SQL 函数 `invoking_session()` 返回当前会话 ID，用于区分当前 Agent 的检索操作与独立的历史证据。缺少宿主 ID 时，CodeAct 会检查最近 15 分钟的可见调用记录。脚本路径匹配到两个相差不超过 10 秒的会话时保留未知。路径未命中时，至少 40 个字符的脚本内容和查询命令须指向唯一会话。确认后，`sessions()` 的会话和 `search()` 的 `session` 会标记 `is_invoking: true`。

## 历史库升级与查询

**从 0.2 或 0.3 开发版升级前，请先用 SQLite backup 备份需要保留的数据库。** 活动库可能还有未合入主文件的 WAL。当前历史库的 `PRAGMA user_version` 为 5。降级时恢复备份，避免用旧插件写入新库。

工作区第一次完整同步、`import`、`track` 或已登记目录的刷新会自动升级。提示钩子发现旧库时会跳过本次同步。升级在一个事务内校验原文字节长度、摘要与已有引用，保留变更序号和已绑定的图。失败时回滚。迁移期间新旧表需要额外磁盘空间，迁移后空闲页可复用，文件不会自动缩小。

未登记目录的旧归档仍可只读检索和取证。要在旧库上使用新 SQL 或 `recent.mjs`，先准备可写副本，再运行下列命令。含 `phase.json` 的快照依赖文件摘要，须保留原件。

```sh
node trace.mjs migrate copy.sqlite
node trace.mjs --query copy.sqlite ./failures.js
```

需要自选字段时用 `sql`，每次执行一条参数化查询。以下 `failures.js` 查询失败命令和原始结果引用。旧快照保留 `sql`、`fts`、`resolve`、`sessionWindow` 和 `toolChain`，其他查询函数需要升级后的逻辑视图。

```js
return sql(`
  SELECT r.timestamp, r.session_id, c.name, c.input_json, r.content, r.stable_ref
  FROM tool_results r LEFT JOIN tool_calls c ON c.id = r.tool_call_id
  WHERE r.source = ? AND r.is_error = 1
  ORDER BY r.timestamp DESC, r.record_id DESC LIMIT 10
`, 'penguin');
```

| 查询目标 | 0.3 接口 |
| --- | --- |
| 会话与消息 | 先查 `sessions.title`、`project` 和 `message_count`。例如 `/work/demo` 的 `project` 是 `-work-demo`。标题缺失时用第一条可见用户发言的前 120 字，数量统计可见消息行，包含工具行。用 `sessions.source = messages.source AND sessions.id = messages.session_id` 关联。直接查 `messages` 的 `text`、`timestamp` 和 `stable_ref`。筛选用户请求用 `role='user'`，来源角色看 `native_role`。 |
| 消息内容 | `content_kind` 标明主要内容。只有工具调用时 `text` 为 NULL，只有结果时为输出，发言和工具混在同一行时只显示发言。检索工具名和参数用 `fts()`，查看索引文本用 `search_text`。 |
| 消息关联 | `uuid` 标识一条逻辑消息，`parent_uuid` 只在同来源、同会话、同项目有唯一父消息时返回。`agent_id` 可与同来源 `subagents.agent_id` 关联。 |
| 模型与用量 | `model`、`input_tokens`、`output_tokens` 仅填可归属到消息的值。输入含来源报告的缓存，无法归属的独立事件留空。用 `count(input_tokens)` 检查覆盖量。 |
| 摘要 | 查 `summaries.content`、`timestamp` 和 `stable_ref`。原生摘要可用于定位上下文，重要结论仍应核对相邻消息。 |
| 来源信息 | `native_id` 和 `parent_id` 保留来源提供的消息标识，可能为空。引用原文用 `stable_ref`。按工作区筛选用 `project_path`，`cwd` 只记录该行报告的工作目录。 |
| 可见性 | `messages` 默认排除隐藏、重复镜像和元信息。查 `all_messages.visibility` 和 `is_meta` 可定位这些行。两者都排除 DSH 已失效的分段和从父会话继承的内容。 |
| 全文检索 | 原 `messages MATCH ?` 改用 `fts()`。底层索引名为 `messages_fts`，`rowid` 对应 `messages.record_id`。直接检索索引会绕过可见性过滤。 |
| 工具 | 原 `records.call_id` 无法表示一行中的多次调用。查 `tool_calls`、`tool_results` 和 `tool_approvals`。原生 `call_id` 可重复。按 `message_uuid` 关联消息，结果按 `tool_use_id`（同 `tool_call_id`）关联调用的 `id`。无法可靠配对时该字段为空。审批本身不能证明工具已执行。 |
| 子任务与工作流 | `subagents.session_id` 是父会话，`agent_id` 是子会话。`workflows` 和 `workflow_agents` 按 `stable_ref` 关联 Claude 工作流的当前版本和各 Agent 的最后状态。 |
| 原文与增量 | 用 `resolve(stable_ref)` 校验并读取原始字节。`raw_records` 只保存身份、原生坐标、摘要、原文与引用。`record_meta` 保存通用归属与角色，`transcript_messages` 保存消息属性，`codex_mirrors` 只记录候选镜像。`records` 是兼容视图，其中 `role` 仍表示来源角色，`speaker` 表示归一化角色。增量按 `ingest_changes.seq` 读取。 |

同一行的多个工具事件共用一个 `stable_ref`。`ordinal` 从 0 开始，按行内工具事件排序。缺少调用 ID 的工具块保留原始位置，不生成配对记录。定位原文中的块时用工具视图的 `path`，例如 `["message","content",3]` 指向 Claude 消息的第 4 个内容块。旧记录的路径可能为空。

### 来源与扩展

默认查找 Penguin 当前 project/agent 的 traces、`$CODEX_HOME/sessions` 和 `$CODEX_HOME/archived_sessions`、`$CLAUDE_CONFIG_DIR/projects`、`$DSH_HOME/sessions`。三个主目录缺省为 `~/.codex`、`~/.claude`、`~/.dsh`。Codex 的 `session_index.jsonl` 不作为证据导入。归档移动和重新压缩会沿用已索引的会话坐标，重叠内容冲突时保留原证据并报告错误。

用 `OBELISK_PENGUIN_ROOT`、`OBELISK_CODEX_ROOT`、`OBELISK_CLAUDE_ROOT` 或 `OBELISK_DSH_ROOT` 指定单个绝对路径。多目录用同名复数变量，例如 `OBELISK_CODEX_ROOTS='["/logs/live","/logs/archive"]'`。单目录设置优先。Claude 先根据父会话确认工作流的工作区。只有多个根下同相对路径的工作流都属于当前工作区时，才采用排在最前的版本并报告冲突。工作区归属冲突会回滚该文件本次写入。宿主目录不可见时，需挂载可读路径或手工导入显式归档。

在工作区执行下列命令可手动同步。输出为当前工作区的数据库路径，覆盖范围与异常见 `workspace_scans`。

```sh
node trace.mjs sync
node trace.mjs sync --source codex --changed 2026/05/12 --changed 2026/05/13
node trace.mjs sync --source codex --force
```

`--changed` 要求指定来源，可重复传文件或目录。相对路径从每个日志根解析，绝对路径只作用于包含它的根。局部同步显示 `partial`，下次普通查询会补扫遗漏文件。Claude 会同时检查关联的父会话、子代理或工作流，DSH 会重查同目录的日志版本。`--force` 从头复核已有记录，与 `--changed` 互斥，不删除历史。

新增来源在 `src/runtime/adapters/` 实现 `HarnessAdapter` 并登记到 `index.ts`。用 `defaultRoots()` 提供日志根，`discover(ctx)` 返回输入文件、游标键和证据分段。`changedPaths` 未提供时扫描全目录，空数组表示没有变更。JSONL 复用字节游标，SQLite 等存储可实现 `nativeRecords` 返回不可变原文与原生记录坐标。

实现 `parse(row, context)`，按原始顺序返回该行的消息、工具事件和父子关系，另用 `searchText` 提供检索文本。入库时 `context` 含会话 ID 和字节起点，探测工作区时可以省略。写入器统一生成原文引用。用 `evidencePaths` 明确允许 Graph View 读取的原文字段。

图消费者在每个 Space 独立保存游标。在只读连接顺序读取 `ingest_changes`，用 `stable_ref` 取证，再用自己的数据库事务同时写图和游标。事件包括 `record`、`session-attributed`、`active-segment` 和 `workflow-head`。重新建库后应重新消费，证据引用可复现，序号属于单个数据库实例。显式跨项目归档可能包含未知归属，下游须按项目验证证据归属。

图的跨库证据键采用工作区与 `stable_ref` 的组合。若显式归档遇到同一来源、同一原生会话 ID 指向不同工作区，导入会报告冲突并保留先前提交的数据。为第二个工作区使用独立索引即可保留双方的证据。

## Graph View

### 显式更新与检查

在目标工作区根目录运行。以下示例用 `SKILL_DIR` 指向已安装的 `history-research` 目录。先配置受信任的模型服务并选定本次调用上限。示例最多调用 8 次。

```sh
node "$SKILL_DIR/scripts/cli.js" graph update --max-calls 8
node "$SKILL_DIR/scripts/cli.js" graph status
node "$SKILL_DIR/scripts/query.mjs" --graph "$SKILL_DIR/examples/downstream.mjs"
```

`update` 先同步工作区的 Stage 1 日志，再创建或刷新证据索引、抽取主张和关系、同步结晶候选。它只运行一次。指定 `--history HISTORY` 时直接读取已有归档，跳过工作区同步。需要跨包综合时再显式执行 `crystal synthesize`。

可以先运行 `graph status`。这条命令不创建索引，也不调用模型。`missing_history` 表示当前工作区还没有历史库，先做一次本地查询即可。`missing_graph` 表示已有历史库，仍可直接用原文检索。需要图谱时再配置服务并执行 `graph update --max-calls N`。

已有图谱时，检查 `graph status` 的三层进度。

| 字段 | 判断方法 |
| --- | --- |
| `status`、`processed_seq`、`head` | `missing` 表示无图。只有证据水位追上原库并且扫描信息一致，才显示 `current`。用 `coverage` 核对每个来源是否实际扫过。 |
| `query_ready`、`extraction` | `query_ready` 检查抽取水位、前缀和校验器兼容性。活动库的旧校验器 v11 可读，但 `extraction.current` 仍为假。`extraction.H` 是抽取水位，`gaps` 是提案缺口数。遇到 `requires-revalidation` 时，在活动库运行 `update` 重新校验。 |
| `crystal_state.current` | 结晶水位和配方是否与当前抽取匹配。未同步过结晶时 `crystal_state` 为 `null`。 |

### 分步管理证据

已有 Stage 1 工作区索引时，也可分步运行。单独构建或刷新证据无需模型。

```sh
node /path/to/plugin/trace.mjs graph build
node /path/to/plugin/trace.mjs graph refresh
node /path/to/plugin/trace.mjs graph status --after 2026-10-01 --before 2026-11-01 --bucket week
```

`build` 从当前原库完整重建同目录 `graph.sqlite` 的证据层。`refresh` 消费新变更，代际或工作区不匹配时报告错误。这两条命令只读历史库。可写旧工作区库可先运行一次默认 Skill 同步，或显式执行 `node trace.mjs migrate HISTORY` 完成代际迁移。来源记录总数按整个图快照统计，时间桶按所选范围统计。

管理命令可用 `--history HISTORY --graph GRAPH` 指定文件。对 M0 的只读历史另传 `--manifest summary.json`，图输出选择可写目录。命令校验整库 SHA-256 和 H。显式多项目单文件快照还须提供 `--workspace PATH`。Skill 的 `--graph` 查询只认已绑定原库同目录的 `graph.sqlite`。按 `stable_ref` 执行 `node trace.mjs resolve HISTORY REF` 可获取原文字节。

图数据库 v2 会在 status 和 refresh 时核验已消费的变更前缀。恢复备份后若出现 `History prefix mismatch`，在确认当前 history 为目标历史后执行 `graph build`，重新生成证据和水位。v1 图也需要一次显式 build 才能取得该校验值。正常复制的历史库可继续刷新。

### 配置模型与抽取

宿主通过 `OBELISK_EXTRACT_BASE_URL` 和 `OBELISK_EXTRACT_MODEL` 指定兼容 Chat Completions 的服务和模型。凭证由宿主的 `OBELISK_EXTRACT_KEY_FILE` 文件或 `OBELISK_EXTRACT_KEY` 环境变量提供。单次输出上限 `OBELISK_EXTRACT_MAX_TOKENS` 默认 4096，参与配方身份。

分步执行时，在 `build` 或 `refresh` 后运行 `node /path/to/plugin/trace.mjs graph extract --max-calls N`。与 `update` 相同，N 是本次命令允许的新请求上限。设为 0 时只复用已有结果。预算不足会报错，已成功的包可供重试复用。证据层可能已前进，抽取结果须等全部包处理成功才发布。重试前可用 `status` 核对各层进度。

抽取使用严格的 `response_format.type=json_schema`，服务须支持该格式。每个证据包一次请求同时给出 `claims`、`entities`、`relations`、`dependencies` 和 `syntheses` 五组提案，无提案的组返回空数组。宿主逐项核对角色、引文、端点和演化时序，拒绝的条目留下缺口。工具观测不能取代用户决定，这类替代提案降级为 `challenges`。条件保存在主张的 `condition` 字段。`depends_on` 从依赖项指向先决项，`blocks` 从阻塞项指向受阻项。

查看 `claim_version`、`evolution`、`memory_link`、`entity_relation` 和 `mention` 可复核发布结果。用 `support.owner` 关联主张或边的 ID，对 `support.stable_ref` 执行 Stage 1 的 `resolve`，在返回的 JSON 中按 `path` 取字符串，再以 UTF-16 偏移 `start` 和摘录长度定位原句。`extraction_attempt` 为管理审计表，保留证据包和模型返回。

### 审阅综合结论与冻结阶段

分步执行时，首次 `crystal sync` 建立候选，后续 `extract` 在同一发布事务内更新相关主题。日常 Skill 查询、审阅与冻结不发模型请求。

~~~sh
node trace.mjs graph crystal sync
node trace.mjs graph crystal list
node trace.mjs graph crystal show --id "$version"
node trace.mjs graph crystal confirm --id "$version" --text "$edited_conclusion"
node trace.mjs graph crystal dismiss --id "$version" --text "$reason"
node trace.mjs graph crystal reevaluate --id "$stale_version"
~~~

至少三个独立来源组及合格的综合草案才能形成 `unreviewed` 提案。模型可以在抽取时提交草案。跨包综合可显式运行 `graph crystal synthesize --max-calls N`，由同一宿主配置的模型读取待综合组的贡献和原文引文。

`show` 返回每组贡献、说话者、条件、异议、原生测量调用和结果引用，以及审阅历史。省略 `confirm` 的 `--text` 即接受原提案。依据变更会使原版本变为 `stale`。用 `reevaluate` 的 `reevaluation.current` 找新提案 ID，无合格结论时为 `null`。默认列表只展示当前的 `confirmed` 和 `unreviewed`。证据已刷新而结晶尚未同步时，默认列表为空。用 `--include all` 可查已驳回和过期版本。

~~~sh
node trace.mjs graph status --after 2026-10-01 --before 2026-11-01 --bucket week
node trace.mjs graph freeze --out ./october-before --phase before
node trace.mjs graph status --snapshot ./october-before
node trace.mjs graph crystal list --snapshot ./october-before
~~~

日期区间采用 UTC 左闭右开边界。`status` 的 `buckets`、`claims.buckets`、`crystals.buckets` 分别计算证据、主张和当前可展示结论，`unknown_time` 单列。证据按日增量计数，ISO 周和自然月分别从日计数汇总。非整日区间按事件时间精确过滤。版本记录中的 `published_seq` 和审阅事件中的 `H` 指归档水位。

**回放历史阶段要在该阶段结束时冻结。** `--before` 只筛选事件时间，无法恢复当时的抽取、审阅和原库状态。`freeze` 要求全新的输出目录和当前的证据、抽取与结晶水位。它在固定读事务下通过 SQLite backup 生成独立的 `history.sqlite`、`graph.sqlite` 和 `phase.json`。Skill 回放要求原库按工作区隔离。原库摘要、绑定或水位不符时停止。仅图不可用时，保留该阶段原库供查证。

### 在已安装 Skill 内读图

```sh
node "$SKILL_DIR/scripts/query.mjs" --graph "$SKILL_DIR/examples/research.mjs" -- "$QUESTION" coverage
node "$SKILL_DIR/scripts/query.mjs" --graph "$SKILL_DIR/examples/downstream.mjs" -- "$TOPIC" "$FTS_QUERY"
node "$SKILL_DIR/scripts/query.mjs" --snapshot ./october-before ./review.mjs
```

`research.mjs` 联合图与原文查证，默认 `auto`，跨月复盘和列举任务可显式选 `coverage` 保留两轮原文召回。去掉 `--graph` 可运行原文对照。`downstream.mjs` 不带参数时展示概览，传入主题时追踪替代前后版本、依赖计划及原文。概览可按栏翻页、统计读过的证据和会话，主张历史可列出逐会话引用。图滞后时优先用原文核验。参数、回退原因与状态解释见 [Skill 使用说明](../skills/history-research/SKILL.md)。
