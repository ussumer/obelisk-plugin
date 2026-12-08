# 本地会话记忆检索

默认使用 Stage 1。插件读取当前工作区可归属的 Penguin、Codex、Claude Code 和 DSH 本地会话，通过 SQLite、全文检索和只读 JavaScript 查询返回可逐字核对的原文引用。安装、提示钩子和普通查询均不建图，也不调用模型。

随包提供实验性 Graph View。显式运行 `graph build` 后可用 `--graph` 查询；运行 `graph extract` 会将所选历史片段发送至操作者配置的模型服务。在同一个 MEME 场景的 8 个配对问题上，无填充时 Stage 1 与图查询分别答对 5 和 4 题，32K 时分别答对 4 和 3 题。两档均完整建图，尚无证据支持将图作为默认问答路径。[逐题评测记录](https://github.com/ussumer/obelisk-plugin/tree/7d98b4b/eval/graph-m5/schema-sw001/paired-qa)

插件原创代码采用 MIT 许可证。仓库收录的第三方资料和评测数据沿用各自的许可。

本轮重构依据与验收条件见[架构评审记录](ARCHITECTURE-REVIEW.zh.md)。

开发时先运行 `npm ci` 和 `npm run build`。插件声明位于 `src/index.ts`，官方 `penguin-gen-ifaces` 读取它并生成 `ifaces.json`。TypeScript 编译器把 `src/runtime/` 编译到 `skills/history-research/scripts/`，随 Skill 安装到 Agent State。Agent 现场编写的查询仍是 `.mjs`。

`npm test` 和 `npm pack` 都会先重新构建。生成文件由构建命令管理。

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

格式对照使用本仓库归档的 Obelisk 提交 ae94d182 中的样例与版本说明。参见[资料目录](references/README.md)、[Codex rollout 写入器](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/recorder.rs)及 [DSH 存储和迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/README.md)。

## Agent 自写 JS 查询

支持 Node 24.14+（24.x）及 Node 26.13+。从 Workspace 根目录运行已安装的 Skill。默认按规范化的工作区绝对路径独立建库，根目录为 `$OBELISK_DATA_HOME`，缺省为 `~/.local/share/penguin-obelisk`，数据库在 `projects/<工作区路径的 SHA-256>/history.sqlite`。普通 user_prompt hook 只同步当前 Penguin trace，Skill 查询前会发现并增量导入四个来源。文件内的项目路径必须能匹配当前工作区，缺失归属的历史可手工导入显式归档。直接传入数据库时，整个指定库都是该查询的授权范围。下面的 `SKILL_DIR` 指向已安装的 `history-research` 目录。

```sh
node "$SKILL_DIR/scripts/query.mjs" ./review.mjs
node trace.mjs query history.sqlite ./review.mjs
node trace.mjs expand history.sqlite 'CITATION_JSON'
```

查询文件默认导出一个函数，可在 JavaScript 中组合多次参数化 SQL、FTS5 检索和原文读取。每次运行共用一个只读事务。运行器在单独的 Node 权限进程中执行项目查询，读取范围为脚本、运行器和指定索引。脚本输出 JSON，`expand` 输出引用对应的原始 JSONL。查询函数与证据引用示例见 [history-research Skill](skills/history-research/SKILL.md)。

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

刷新以文件为回滚边界。健康文件继续导入，损坏文件的路径和原因写到 stderr 与 `import_issues`。普通 JSONL 通过文件身份、大小、修改时间和已提交尾部最多 4096 字节进行增量检查，完成换行后才发布新记录。尾检不能发现保留相同尾块的中段篡改。压缩文件发生变化时需重新解压。既有引用继续指向数据库内的原字节。

Penguin 工具进程提供的 `PENGUIN_SESSION_ID` 与索引内 Penguin 会话精确匹配时，SQL 函数 `invoking_session()` 返回当前会话 ID，用于区分当前 Agent 的检索操作与独立的历史证据。

### 来源与扩展

默认 CodeAct 脚本接收五个函数：`sql`、`fts`、`resolve`、`sessionWindow`、`toolChain`。在 `records`、`sessions`、`record_calls` 和 `ingest_changes` 上用参数化 SQL 组合领域问题。旧版本的专题查询实现仅用于开发期回归对照，打包的 Skill 不携带这些模块。升级已有数据库请先运行 `node trace.mjs migrate DATABASE`。

默认日志根依次来自 Penguin 当前 project/agent 的 traces、`$CODEX_HOME/sessions`、`$CLAUDE_CONFIG_DIR/projects` 和 `$DSH_HOME/sessions`。后面三个环境变量的缺省目录分别是 `~/.codex`、`~/.claude` 和 `~/.dsh`。用 `OBELISK_PENGUIN_ROOT`、`OBELISK_CODEX_ROOT`、`OBELISK_CLAUDE_ROOT` 或 `OBELISK_DSH_ROOT` 覆盖相应的绝对路径。默认发现要求文件中出现可归属的工作区，同一批内出现冲突路径会跳过该文件的本次写入。对于编排进程不可见的宿主目录，需挂载可读路径或导入已有归档。

新增来源在 `src/runtime/adapters/` 实现 `HarnessAdapter` 并登记到 `index.ts`。JSONL 来源复用字节游标，可提供原生文件发现、身份、元数据、工具事件与侧文件。SQLite 等存储可实现 `nativeRecords` 返回不可变原文与原生记录坐标，原生扫描策略由 adapter 负责。

图消费者在每个 Space 独立保存游标。在只读连接顺序读取 `ingest_changes`，用 `stable_ref` 取证，再用自己的数据库事务同时写图和游标。事件包括 `record`、`session-attributed`、`active-segment` 和 `workflow-head`。重新建库后应重新消费，证据引用可复现，序号属于单个数据库实例。显式跨项目归档可能包含未知归属，下游须按项目验证证据归属。

图的跨库证据键采用工作区与 `stable_ref` 的组合。若显式归档遇到同一来源、同一原生会话 ID 指向不同工作区，导入会报告冲突并保留先前提交的数据。为第二个工作区使用独立索引即可保留双方的证据。

### Graph View 证据管理

在已有 Stage 1 工作区索引的项目目录运行：

```sh
node /path/to/plugin/trace.mjs graph build
node /path/to/plugin/trace.mjs graph refresh
node /path/to/plugin/trace.mjs graph status --after 2026-10-01 --before 2026-11-01 --bucket week
```

`build` 从当前原库完整重建同目录的 `graph.sqlite`；`refresh` 消费新变更，代际或工作区不匹配时报告错误。命令只读历史库。可写旧工作区库可先运行一次默认 Skill 同步，或显式执行 `node trace.mjs migrate HISTORY` 完成代际迁移。状态返回图水位、原库头部、每来源的归档证据数与扫描观测、UTC 半开时间窗的日/ISO 周/月计数，以及时间未知的条数。来源的记录总数按整个图快照统计，时间桶按所选范围统计。

可用 `--history HISTORY --graph GRAPH` 指定文件。对 M0 的只读历史另传 `--manifest summary.json`，图输出选择可写目录；命令校验整库 SHA-256 和 H。显式多项目单文件快照还须提供 `--workspace PATH`。缺失图的工作区照常使用 Stage 1 的 Skill。当前图保存引用与证据元数据，按 stable_ref 可用 `node trace.mjs resolve HISTORY REF` 获取原文字节。

图数据库 v2 会在 status 和 refresh 时核验已消费的变更前缀。恢复备份后若出现 `History prefix mismatch`，在确认当前 history 为目标历史后执行 `graph build`，重新生成证据和水位。v1 图也需要一次显式 build 才能取得该校验值。正常复制的历史库可继续刷新。

### Graph View 抽取

在已完成 `graph build` 或 `graph refresh` 的工作区执行 `node /path/to/plugin/trace.mjs graph extract --max-calls N`。宿主通过 `OBELISK_EXTRACT_BASE_URL` 和 `OBELISK_EXTRACT_MODEL` 明确指定兼容 Chat Completions 的服务和模型。凭证由宿主的 `OBELISK_EXTRACT_KEY_FILE` 文件或 `OBELISK_EXTRACT_KEY` 环境变量提供。N 是本次命令的调用上限；设为 0 可只复用已核验结果。管理命令可沿用 `--history`、`--graph`、`--workspace` 和冻结清单。日常 Skill 查询和 hook 不会触发模型。

`graph extract` 使用 Chat Completions 的严格 `response_format.type=json_schema`，服务须支持该格式。模型没有依赖提案时也应返回 `dependencies: []`。宿主随后逐项核对角色、引文和端点；结构约束参与抽取缓存的配方标识。

普通主张和实体提及沿用原抽取配方。含显式操作前提的短消息可触发一次补充请求，两类请求共用命令的调用上限。达到上限时保存成功响应，下次可继续；两类证据都完成后才替换已发布的图。操作前提以 `claim_version.stance = 'prerequisite_state'` 表示目标或动作的就绪条件。边从依赖项指向先决项，每一跳及作用范围的原句保存在 `support` 中。

`graph status` 的 `processed_seq` 是可见证据水位，`extraction.H` 是已完成抽取的水位。查看 `claim_version`、`evolution`、`memory_link`、`entity_relation` 和 `mention` 可复核发布结果。用 `support.owner` 关联主张或边的 ID，对 `support.stable_ref` 执行 Stage 1 resolve；在返回的 JSON 中按 `path` 取字符串，再以 UTF-16 偏移 `start` 和摘录长度定位原句。`extraction_attempt` 为管理审计表，保留证据包和模型返回。真实样例的无网络复验步骤见 [0013](changes/0013-graph-extractor.md)。

### 审阅综合结论与冻结阶段

在完成 M2 抽取的工作区运行以下管理命令。首次 sync 建立候选，后续 extract 在同一发布事务内更新相关主题。日常 Skill 查询、审阅与冻结不发模型请求。

~~~sh
node trace.mjs graph crystal sync
node trace.mjs graph crystal list
node trace.mjs graph crystal show --id "$version"
node trace.mjs graph crystal confirm --id "$version" --text "$edited_conclusion"
node trace.mjs graph crystal dismiss --id "$version" --text "$reason"
node trace.mjs graph crystal reevaluate --id "$stale_version"
~~~

三个有独立来源依据的组才能形成 unreviewed 提案。show 返回每组贡献、说话者、条件、异议、原生测量调用和结果引用，以及审阅历史。省略 confirm 的 --text 即接受原提案。依据变更会使原版本变为 stale；从 reevaluate 的 reevaluation.current 取得新提案 ID，确认后才发布新的确认结论。组数不足时该字段为 null。默认列表优先显示 confirmed，并列出 unreviewed；--include all 可查已驳回和过期版本。

~~~sh
node trace.mjs graph status --after 2026-10-01 --before 2026-11-01 --bucket week
node trace.mjs graph freeze --out ./october-before --phase before
node trace.mjs graph status --snapshot ./october-before
node trace.mjs graph crystal list --snapshot ./october-before
~~~

日期区间采用 UTC 左闭右开边界，周按 ISO 周年计算。status 的 buckets、claims.buckets、crystals.buckets 分别计算证据、主张和当前可展示结论，unknown_time 单列。版本记录中的 published_seq 和审阅事件中的 H 指归档水位。历史阶段查询使用配对快照，--before 仅筛选事件时间。freeze 要求全新的输出目录和当前的证据、抽取与结晶水位；在固定读事务下通过 SQLite backup 生成两个独立文件及 phase.json。快照读取会核对两库摘要及绑定，后续工作区写入不改变它。

### 在已安装 Skill 内读图

在工作区运行 node "$SKILL/scripts/query.mjs" --graph "$SKILL/examples/downstream.mjs" 可以从概览追踪归档格式的修订、下游计划和所依据的原文。查询冻结阶段使用 --snapshot DIR 替代 --graph。两库分别固定只读事务，验证绑定、前缀和阶段后再加载脚本；图缺失或不兼容时保留原文原语和回退原因。选项、分页和证据位置见 [Skill 使用说明](skills/history-research/SKILL.md)。

模型可在抽取时提交带成员引用的综合草案。跨批次的成员也可在完成抽取后，显式运行 `graph crystal synthesize --max-calls N`。该管理命令使用同一宿主模型配置，仅向服务提供待综合组的贡献和原文引文；只有覆盖三组独立来源的草案才进入待审阅状态。普通 Skill 查询及 `graph crystal sync` 不调用服务。服务需要较大输出预算时可设置 `OBELISK_EXTRACT_MAX_TOKENS`，默认 4096，预算值参与配方身份。
