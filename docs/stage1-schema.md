# Stage 1 历史库字段设计与审阅

适用于历史库 `PRAGMA user_version = 5`。下面列出工作区库的结构。显式归档可以没有工作区专用表。图库内部表见[图设计](graph-view.md)。

**日常查询从 `sessions`、`messages` 和 `tool_results` 开始。** `sessions` 保存一次会话共享的项目、分支和时间范围。`messages` 给出每条可见记录的文本和角色。`tool_results` 可以定位一条消息内的具体工具结果。

[发现层](../src/runtime/store/discovery.ts)选择文件和稳定分段，处理归档迁移、重复副本和游标。[解析层](../src/runtime/adapters/transcript.ts)识别原生记录里的消息、工具、子任务和控制标记。数据库保留跨记录才能判断的关系，例如稍后到达的 Codex 事件是否重复了较早的响应。文件副本和消息镜像是两种不同的重复。

升级时用已归档的消息补齐 UUID 和用量，并按原始快照重建工作流成员状态。v1 和 v2 还会拆分元数据表。升级保留原文、FTS 行号、变更序号和工具 ID。拆表时需要额外的临时磁盘空间。

## 1. 从一条失败结果读懂整库

用[仓库的 Penguin 样本](../test/fixtures/penguin/2026-12-01/session-2026-12-01-09-00-00-aabbccdd_001.jsonl)导入空库，得到 7 条原始记录、4 条默认可见消息、3 个工具事件、1 条用户请求。以下编号仅适用于这次空库导入。

| 原文 id | 内容 | native_role → role | 进入 messages | 工具事件 |
| --- | --- | --- | --- | --- |
| 1 | 会话头，给出工作区 | NULL → unknown | 否 | 无 |
| 2 | 要求先做断电恢复测试 | user → user | 是 | 无 |
| 3 | 调用 exec_command 运行 pytest | assistant → assistant | 是 | id 1，call |
| 4 | 同意执行 | NULL → system | 否 | id 2，link，allow |
| 5 | 测试样本注释 | NULL → unknown | 否 | 无 |
| 6 | 恢复测试只找回一条记录 | user → tool | 是 | id 3，result，failed=1 |
| 7 | 助手建议保留 SQLite | assistant → assistant | 是 | 无 |

第 6 行是关键。按日志里的 `user` 统计会多算一次用户发言。按 `messages.role` 查就只有第 2 行。第 4 行没有可搜索的正文，但保留了审批事件，所以可以分别查“允许了吗”和“执行成功了吗”。第 6 行的 `tool_results.tool_call_id` 是 **1**，指向调用事件。它的 `record_id` 是 **6**，指向结果原文。三条事件的原生 `call_id` 都是 `call_1`。

```sql
SELECT c.id AS call_event, c.record_id AS call_record, c.name,
       a.decision, r.record_id AS result_record, r.is_error,
       m.native_role, m.role, r.stable_ref
FROM tool_results r
LEFT JOIN tool_calls c ON c.id = r.tool_call_id
LEFT JOIN tool_approvals a ON a.tool_call_id = c.id
LEFT JOIN messages m ON m.record_id = r.record_id
WHERE r.source = 'penguin' AND r.is_error = 1;
```

保留左连接是为了让孤立结果也能被查到。一个调用若有多次审批，查询会展开多行，统计失败次数时应按 `r.id` 去重。

```mermaid
erDiagram
    session_index ||--o{ raw_records : "source + id 对应 source + session"
    raw_records ||--|| record_meta : "id = record_id"
    raw_records ||--o| transcript_messages : "有检索文本或控制标记"
    transcript_messages ||--o| codex_mirrors : "仅 Codex 镜像候选"
    raw_records ||--o| messages_fts : "id = rowid"
    raw_records ||--o{ tool_events : "id = record_id"
    ingest_changes ||--o| record_meta : "seq = ingest_seq"
    ingest_changes ||--|| ingest_prefix : "seq"
    workflow_versions ||--o| workflow_heads : "segment + sha256"
    workflow_versions ||--|| workflow_refs : "segment + sha256"
    workflow_versions ||--o{ workflow_agent_states : "每个成员一条"
```

图表示写入器维护的关系。例如外键保证元数据指向已有原文，反向的“每条原文都有元数据”由同一事务内的写入流程保证。下文 `?` 表示允许 NULL，键和约束以[建表代码](../src/runtime/store/schema.ts)为准。

## 2. 原文和会话

### raw_records · 每条原始记录一行

[写入与引用生成](../src/runtime/store/foundation.ts) · [读取与摘要校验](../src/runtime/archive.ts)

| 字段 | 类型 | 从哪里来，为什么保存 |
| --- | --- | --- |
| `id` | INTEGER 主键 | SQLite 库内行号。元数据、FTS 和工具事件用整数关联，避免在每个索引里重复长引用。重建后不能当外部 ID。 |
| `source` | TEXT | 适配器标识 penguin、codex、claude 或 dsh。选择解码规则，也隔离不同来源碰巧相同的会话 ID。 |
| `session` | TEXT | 适配器确定的会话标识。Claude 子会话会追加 agent 路径后缀。按会话取邻居和归属时要同时指定 source。 |
| `segment` | TEXT | 来源内的分段标识，通常是相对路径。一个会话可跨文件，两个文件都能有第 0 字节。它也区分 DSH 的不同代际。 |
| `start` | INTEGER | 记录起点，包含该位置。JSONL 按解压后的字节计，原生存储可用适配器坐标。同一句话连续说两次也有不同位置。 |
| `end` | INTEGER | 不包含的右端点，等于 start 加原始字节数。可推导，保留是为直接校验范围、按会话截止点展开证据及兼容旧定位符。 |
| `sha256` | TEXT | 对 raw 的完整字节求 SHA-256，十六进制。重读同一坐标时发现内容被改写，取证时可复算。不能证明日志作者身份。 |
| `raw` | BLOB | 导入时的原始字节，JSONL 含原行尾。解析成 JSON 再序列化会改变转义和空白。来源文件丢失后仍可核查。 |
| `stable_ref` | TEXT 唯一 | 对 `[source,session,segment,start,sha256]` 的 JSON 序列化求 SHA-256，Base64URL 编码并加 `obelisk://record/`。供脚本及图跨库引用，预存是为了能反向索引。 |

`UNIQUE(source,session,segment,start)` 表示一个位置只能对应一条已归档记录。同位置内容变化会触发冲突。引用不含本地行号、入库顺序、项目路径或角色，因此补全归属不会改引用。移动分段、改变行尾或前面行的长度都可能改变引用。图还要核对工作区。原文只追加是写入器约定，数据库文件本身没有禁止外部修改的触发器。

### sessions · 每个来源的每个会话一行

实体表 `session_index` 保存前六列。[公开视图](../src/runtime/store/logical.ts) 在查询时按当前可见性计算标题和消息数。涉及大量消息时，可以先用 `WITH catalog AS MATERIALIZED (SELECT source,id,title FROM sessions)` 取标题，再按来源和会话编号关联。

| 字段 | 类型 | 设计理由 |
| --- | --- | --- |
| `source` | TEXT 联合主键 | 给会话编号划分命名空间。 |
| `id` | TEXT 联合主键 | 对应 raw_records.session 和 messages.session_id。一个手工归档无法用同一对键独立表示两个项目的同名会话。 |
| `project_path` | TEXT? | 首次已知的规范化归属。会话头缺路径时先留空，后续记录可以补全。支持按项目列会话。 |
| `git_branch` | TEXT? | 最近一次写入的非空分支，便于回忆工作上下文。不能据此还原每条消息当时的分支。 |
| `started_at` | TEXT? | 记录中最早的有效 UTC 时间。乱序导入也可维护会话时间范围。 |
| `ended_at` | TEXT? | 最晚的有效 UTC 时间。表示最后观测到的活动，不保证会话已结束。 |
| `project` | TEXT? | 兼容项目名模糊检索，路径分隔符转成连字符，统一以连字符开头，例如 `/work/demo` 对应 `-work-demo`。精确归属用 `project_path`。 |
| `title` | TEXT? | 优先用日志内的标题，Claude 手动标题优先于自动标题。缺失时取首条可见用户发言的前 120 个字符，排除摘要。 |
| `message_count` | INTEGER | 同来源和会话下 `messages` 的行数，包含可见工具行。迟到的镜像和 DSH 代际切换会影响结果。 |

## 3. 消息如何产生

### record_meta · 每条原文对应一行解释

[归属和时间](../src/runtime/store/foundation.ts) · [可见性规则](../src/runtime/semantics.ts) · [Codex 适配器](../src/runtime/adapters/parse-codex.ts)

| 字段 | 类型 | 设计理由 |
| --- | --- | --- |
| `record_id` | INTEGER 主键、外键 | 直接复用原文 id，阻止同一条原文出现两份解释。 |
| `ingest_seq` | INTEGER 唯一、外键 | 指向该行首次发布的 record 事件。时间相同或缺失时提供本库顺序。期间还可能发布工作流或归属变更，不能拿 id 代替。 |
| `project_path` | TEXT? | 保存该条记录的归属，供跨项目过滤、工具配对和图取证。会话级路径不足以验证某一条证据。迟到归属只补空值。 |
| `timestamp` | TEXT? | 从来源时间解析为 UTC ISO 字符串。用于跨来源排序，解析失败留空，避免把导入时间误认成事件时间。 |
| `envelope` | TEXT? | 原始外层 type。区分会话头、事件和响应等容器，查子代理关系时需要。 |
| `kind` | TEXT? | 适配器提取的记录种类。例如同为 model_msg，可以是 text 或 tool_call。公开为 messages.type。 |
| `native_role` | TEXT? | 适配器保留或按来源事件推断的角色。用于追查来源语义及镜像匹配，未必是 JSON 中直接存在的字段。 |
| `role` | TEXT | 归一化为 user、assistant、tool、system 或 unknown。跨来源统计按此列，避免把工具返回算作用户请求。 |

### transcript_messages · 有检索文本或控制标记才写入

样本的 7 行原文只需要 4 行消息属性。普通会话头和无正文的审批无需分配这行数据。带隐藏或元信息标记的空记录仍需保留标记，避免通过邻居查询或工具视图泄露。

| 字段 | 类型 | 设计理由 |
| --- | --- | --- |
| `record_id` | INTEGER 主键、外键 | 关联原文，限制同一原文只有一组消息属性。 |
| `hidden` | INTEGER | 解析器识别的隐藏上下文。与查询时判定的 duplicate 分开。 |
| `meta` | INTEGER | 系统提醒等控制信息。可以与 hidden 同时为 1。 |
| `cwd` | TEXT? | 该记录报告的工作目录，可能是项目子目录，不能据此替换已核实的项目归属。 |
| `native_id` | TEXT? | 来源消息编号，用于回查原生链路。 |
| `parent_id` | TEXT? | 来源报告的父消息编号。不要和父会话 ID 混用。 |
| `content_kind` | TEXT? | 解析后的正文类别，区分发言、摘要、工具调用和结果。与原生 kind 含义不同。 |
| `text_override` | TEXT? | 发言或结果和检索文本不同时保留单独的展示文本，避免把工具参数当成发言。纯调用的公开 text 为 NULL。 |
| `uuid` | TEXT 唯一 | 用来源、会话、分段和起点组成的 JSON 数组计算 SHA-256，取前 16 字节设置 UUIDv8 版本和变体位。同一位置重建后可复现，校验原文仍用 `stable_ref`。 |
| `model` | TEXT? | 仅采用消息自身报告的模型。 |
| `input_tokens`、`output_tokens` | INTEGER? | 单条回复报告的输入、输出量。Claude 输入加缓存创建和读取，DSH 输入加缓存读取。缺失、负数、非整数和无法归属的独立累计事件留空。 |
| `usage_id` | TEXT? | Claude 同一回复可能拆成多行。公开消息视图只在同会话最后一次有效报告上显示对应计数，输入与输出分别判断。 |
| `sidechain` | INTEGER | Claude 报告的侧链标记或子会话路径，公开列为 `is_sidechain`。 |

### codex_mirrors · 仅索引 Codex 的事件和响应候选

其他来源不写此表。`session` 和 `role` 替代旧版拼成 JSON 的 event_group，供同组事件查找。两条内容一样的真实 event 都保留。

| 字段 | 类型 | 设计理由 |
| --- | --- | --- |
| `record_id` | INTEGER 主键、外键 | 指向 transcript_messages，按记录编号检查镜像。 |
| `session` | TEXT | 防止不同会话之间误去重。 |
| `role` | TEXT | 匹配来源角色，避免助手复述用户的话导致误判。 |
| `form` | TEXT | event 是事件记录，response 是可能的镜像。 |
| `text_key` | TEXT | 检索文本的摘要，避免索引长正文。只对 event 建匹配索引。 |
| `prompt_key` | TEXT? | 片段不加换行拼接后的摘要，辅助判断多块提示是否属于注入信息。 |

**为什么不直接存一列 visible？** 先导入 Codex 的 response 时它可能是唯一证据。稍后相同 event 到达，旧 response 应退出默认结果。`retrieval_policy` 查询时根据当前数据判定，避免更新原文或撤销旧引用。

### 从原文到公开视图

| 对象 | 字段与存在理由 |
| --- | --- |
| `messages_fts` | FTS5 虚表。隐式 `rowid` 对应原文 id，唯一声明列 `body` 保存适配器拼接的检索文本，可能包含工具名、输入或输出。展示文本与检索文本相同时复用 body，不能随意清空索引。 |
| `records` | 兼容视图，直接透出原文 9 列，以及 timestamp、envelope、kind、ingest_seq、project_path。旧接口的 `role` 对应 native_role，`speaker` 对应归一化 role。已去掉只能表示第一项的 call_id。 |
| `visible_records` | 与 records 同列，只限制 DSH 活动分段。名称中 visible 不代表已经排除隐藏消息。 |
| `logical_records` | 与 records 同列，继续排除 DSH 子会话继承的父会话内容。会话头保留。 |
| `retrieval_policy` | `record_id` 关联原文，`role` 是来源角色，`visibility` 为 visible、hidden 或 duplicate，`is_meta` 结合来源标记和动态规则。没有策略行的审批也可以是有效工具事件。 |
| `all_messages` | 只含逻辑记录中有策略行和检索正文的行。保留隐藏、重复和元信息行，可用 `visibility` 和 `is_meta` 解释过滤原因。它不包含归档中所有物理记录。 |
| `messages` | 默认要求 visibility 为 visible 且 is_meta 为 0。`record_id` 用于本库关联，`stable_ref` 引用原文，`source` 和 `session_id` 定位会话，`project_path` 限定项目，`timestamp` 和 `ingest_seq` 排序，`role` 用于统计，`native_role` 用于核对，`type` 区分事件，`search_text` 取自 body，`text` 按 content_kind 和 text_override 选取展示内容。cwd、native_id、parent_id、content_kind 沿用消息属性。 |

`messages` 与 `all_messages` 均提供 `uuid` 和 `parent_uuid`。父消息必须在同一来源、会话和工作区中按 `parent_id = native_id` 唯一匹配，否则留空。镜像有各自的 UUID，不把文本相同的两次发言合并。父消息可能需要在 `all_messages` 里查找。`agent_id` 与 `subagents.agent_id` 对应，`content_type` 将发言和调用分别标为 `text` 和 `tool_use`。

`summaries` 提供原生压缩或交接摘要。用 `id` 区分记录，按 `source`、`session_id`、`timestamp` 查询 `content`。保留 `visibility`、`is_meta`、用量及证据引用。Claude 的离开摘要即使没有全文索引条目也能查到。摘要只证明当时记录了这些内容，结论需回查原文。

`messages` 是按有检索文本的记录展开的视图。一条 Claude 记录可以同时包含多个块。需要精确区分每次工具操作时，使用下一节的工具视图。

## 4. 工具调用、结果与审批

[事件写入和配对 SQL](../src/runtime/tool-events.ts) · [参数与失败判定](../src/runtime/adapters/tools.ts) · [多块、重试及孤立结果测试](../test/tool-schema.test.mjs)

### tool_events · 每个工具事件一行

| 字段 | 类型 | 设计理由 |
| --- | --- | --- |
| `id` | INTEGER 主键 | 调用、结果和链接各有库内编号。结果指向具体调用事件，避免把多次同名调用合并。 |
| `record_id` | INTEGER 外键 | 指回原文。一条记录可产生多个事件，多个事件共享同一个原文引用。 |
| `ordinal` | INTEGER | 适配器提取的事件顺序，从 0 开始。与 record_id 联合唯一。同一行的调用和返回能按先后排序。它未必等于原 JSON 数组下标。 |
| `kind` | TEXT | 限定为 call、result 或 link。审批只表示关联，不能推断工具已运行。 |
| `call_id` | TEXT | 来源提供的调用编号，保留给日志关联与 toolChain。它可能跨会话重复，甚至在同一会话重用。缺失有效编号的工具块不能据此建立事件，原文仍保留。 |
| `name` | TEXT? | 调用报告的工具名，按工具筛选时无需解析参数。结果没有名称时应通过配对取值。 |
| `file_path` | TEXT? | 从 Read、Edit、Write、NotebookEdit 等已识别工具的 file_path 参数提取，便于查文件历史。不会猜测任意 shell 命令访问了哪些文件。 |
| `failed` | INTEGER? | 结果依显式错误标记或可识别的非零退出码判定。调用行写 0，链接行为空。只有结果行适合统计失败，0 也不能证明业务目标达成。 |
| `payload` | TEXT? | call 存 JSON 编码参数，result 存当前块的内容，审批链接存决定字符串。结果与整条检索正文相同时省略副本，读取时从 FTS 取回。 |
| `path` | TEXT? | 原文中该工具块的 JSON 路径，区分同一行中重复的工具编号。 |
| `link_kind` | TEXT? | 只在 link 行填写，保留 approval_decision 等来源关系。CHECK 保证 link 与非空 link_kind 同时成立。 |

三个公开视图通过 `message_uuid` 关联 `messages.uuid`，没有对应消息时为空。共享 `path`、`id`、`record_id`、`ordinal`、`call_id`。另外从原文及元数据取 `source`、`session_id`、`project_path` 做范围限制，`segment`、`start` 判定先后，`timestamp` 用于时间查询，`stable_ref` 回查原文。它们过滤不活动分段、继承记录及策略标记的隐藏、镜像和元信息。

| 视图 | 专有列及用途 |
| --- | --- |
| `tool_calls` | `name` 和 `file_path` 便于筛选，`input_json` 暴露参数。原始传入值无法解析成 JSON 时，会编码为 JSON 字符串。 |
| `tool_results` | `tool_use_id` 与 `tool_call_id` 均指向 tool_calls.id，`file_path` 取配对调用的路径，`content` 还原结果文本，`is_error` 来自 failed。 |
| `tool_approvals` | `tool_call_id` 指向调用事件，`decision` 取自审批链接的 payload。没有审批记录只能说明未观察到。 |
| `record_calls` | 旧接口按 `record_id`、`call_id` 和 `kind` 去重，kind 还原为 tool_call、tool_call_output 或 link_kind。可用于找原文，但会合并同记录同编号同类的块。 |
| `tool_facts` | 旧接口直接投影 `record_id`、`ordinal`、`kind`、`call_id`、`name`、`file_path`、`failed`，仅保留调用与结果。图的工具证明还会回查原文。 |

**配对是查询时的推断。** 先限定来源、会话、项目和调用编号，再取同段中按 `(start,ordinal)` 排在前面的最近一次调用。仅 Penguin 在同段没有候选时允许跨段，要求另一段中时间不晚于结果的候选恰好一条。缺失匹配时 `tool_call_id` 为 NULL。迟到记录可能改变配对。同段重复编号且旧结果延迟返回时，最近一次也可能配错。重要结论需核对调用和结果双方的引用。

## 5. 子会话与工作流

[关系视图](../src/runtime/store/relationships.ts) · [Claude 侧文件版本](../src/runtime/store/claude-workflows.ts) · [关系测试](../test/relationships.test.mjs)

`subagent_observations` 在解析时保存 `record_id`、父会话 `session_id`、子会话 `agent_id` 和可选的派发编号 `parent_tool_use_id`，让关系查询无需反复解析原文。

### subagents · 每个来源、父会话、子会话组合一行

| 列 | 设计理由 |
| --- | --- |
| `source` | 选择来源关系规则。Penguin 读取派发事件，Codex 合并派发和子会话头，DSH 读取 parentSession，Claude 从子会话路径推断。 |
| `session_id` | 父会话，供查询“它派出了谁”。 |
| `agent_id` | 子会话标识，供反向查父会话。跨来源比较必须带 source。 |
| `project_path` | 观测这条关系的记录归属。避免把另一个项目中同名的子会话当作已收录。 |
| `parent_tool_use_id` | 当前从 Codex 派发事件提取的原生调用编号。两端都观测到关系时优先选择带编号的证据。 |
| `agent_type`、`description` | 从所引用的派发或子会话头提取。Codex 有任务提示时优先采用，缺失时可显示昵称。 |
| `indexed` | 在 sessions 内是否找到同来源、同项目的子会话。两边项目均未知时也可能匹配。0 不表示派发失败。 |
| `timestamp` | 被选中证据的时间，未必是子任务真正开始的时间。 |
| `stable_ref` | 指向被选中的派发记录或会话头，允许在子日志尚未到达时核查关系。 |

### Claude 工作流 · 版本与当前状态分开

工作流 JSON 文件可以原地改写。如果只存最新状态，旧图引用的结果会被覆盖。

| 表 | 字段及其理由 |
| --- | --- |
| `workflow_versions` | `segment` 是侧文件相对路径，`sha256` 区分同路径的不同字节版本，两者联合主键。`session` 来自所属目录，`run_id` 来自文件内 runId，分别用于归属和业务查询。`raw` 保存整个文件以便重放旧版本。 |
| `workflow_meta` | 以 `segment`、`sha256` 定位版本。`name`、`timestamp`、`status` 在导入时解析，供展示和筛选。 |
| `workflow_agent_states` | 以 `segment`、`sha256`、`agent_id` 为主键。每个版本仅保存该成员最后一条进度的 `label` 和 `state`。同一条进度中的阶段、模型、时长、Token 和工具计数也按原值保存，完整进度可用 `resolve(stable_ref)` 读取。 |
| `workflow_heads` | `segment` 为主键，`sha256` 指向此文件当前发布版本。更新头部即可切换当前状态，无需删除旧版。 |
| `workflow_refs` | `stable_ref` 是主键，使用独立的 workflow 引用前缀，按来源 claude、`segment`、`sha256` 生成。后两列用于反向定位版本。 |

| 视图 | 字段及其理由 |
| --- | --- |
| `workflow_runs` | 将 heads 与 versions 关联。`source` 固定 claude，`session`、`run_id` 定位任务，`segment`、`sha256` 定位版本。`name`、`timestamp`、`status` 来自 workflow_meta，时间保留来源格式。 |
| `workflows` | 把 session、name 分别改名为 `session_id`、`workflow_name`，沿用 source、run_id、timestamp、status、segment、sha256。`stable_ref` 可引用当前版本，`project_path` 取相邻主日志的首条记录，找不到时留空，避免借用别处的同名会话。 |
| `workflow_agents` | `source`、`session_id`、`project_path`、`run_id` 定位任务，`stable_ref` 绑定具体工作流版本。`agent_id` 是进度条目中的短编号，`agent_session_id` 拼成子会话标识。`label` 用于展示，`state` 取该版本数组里同一 agent 最后一次出现的状态。 |

`workflows.parent_tool_use_id` 只在所属主日志中有唯一已配对的 Workflow 调用，且结果包含完整的 Run ID 行时返回原生调用编号。`task_id`、`duration_ms`、`total_tokens` 来自当前快照，`agent_count` 统计不同成员。`workflow_agents` 还可查询 `phase`、`model`、`duration_ms`、`tokens` 和 `tool_calls`。

## 6. 增量发布与 Graph View

[变更前缀](../src/runtime/store/prefix.ts) · [归档身份](../src/runtime/store/generation.ts) · [证据读取器](../src/runtime/store/evidence-reader.ts) · [消费变更](../src/runtime/graph/evidence.ts)

### ingest_changes · 一行表示一次发布

| 字段 | 类型 | 设计理由 |
| --- | --- | --- |
| `seq` | INTEGER 自增主键 | 当前库的消费游标。旧记录可晚于新记录导入，事件时间无法承担增量游标。 |
| `kind` | TEXT | record 表示新原文，session-attributed 表示旧会话补全归属，active-segment 表示 DSH 切换代际，workflow-head 表示工作流当前版本变化。消费者据此决定追加或重查整个会话。 |
| `stable_ref` | TEXT? | 指向已发布的记录、分段头或工作流版本。会话整体补归属时为空，没有唯一对应原文。 |
| `source` | TEXT | 确定发生变化的来源，即便事件没有引用也可定位。 |
| `session` | TEXT | 确定需要重评的会话，处理迟到镜像和失效证据。 |
| `project_path` | TEXT? | 记录发布当时已知的归属。补全时新增事件，保留旧发布内容，当前归属另查 record_meta。 |

### 识别同一份历史

| 表 | 字段及其理由 |
| --- | --- |
| `ingest_prefix` | `seq` 对应变更序号。`digest` 将前一摘要和本次事件串接计算，用于发现相同水位下变更历史不同的情况。`legacy` 保存首次回填时的旧算法摘要，用于核对旧图，后续追加通常为空。摘要覆盖变更流，原文仍须独立验 SHA-256。 |
| `archive_space` | `singleton` 约束为 1，限制一库一个工作区。`workspace` 保存规范化工作区路径。`archive_generation` 保存归档代际 UUID，区分同一路径下重新建的库，旧库可补齐。手工归档未必有此表。 |

发布序号、数据库结构版本和归档代际分别回答“处理到哪里”“怎样解读表”“是否还是原来的库”。图的消费位置保存在图侧。历史库不用为每条消息加图节点、边或模型抽取状态。

## 7. 导入进度、活动分段和缓存

[增量读取](../src/runtime/store/delta.ts) · [导入事务](../src/runtime/store/trace.ts) · [工作区扫描](../src/runtime/store/project.ts) · [DSH 继承规则](../src/runtime/dsh-seeds.ts)

### file_offsets · 每个来源根目录的每个分段一行

| 字段 | 类型 | 设计理由 |
| --- | --- | --- |
| `root` | TEXT | 绝对扫描根，用于区分不同目录中的同名文件。它属于采集进度，不参与公开引用。 |
| `source` | TEXT | 确保不同来源的读取器不会共用游标。 |
| `segment` | TEXT | 发现层给出的游标键，与 root、source 组成主键。它可以与 raw_records.segment 不同，允许同一份证据移动到归档目录。 |
| `session` | TEXT | 追加时沿用已确认的会话身份，无需从文件头重新解析。 |
| `byte_end` | INTEGER | 已处理到的完整行末尾。未换行的尾部下次再读。压缩文件以解压后字节计。 |
| `tail_hash` | TEXT | 已处理区域末尾最多 4096 字节的摘要。低成本发现常见截断或改写，无法排除保持尾部不变的中段篡改。 |
| `file_size` | INTEGER | 磁盘文件大小，判断是否增长。压缩文件和半行让它与 byte_end 不一定相等。 |
| `modified` | TEXT | 纳秒修改时间按字符串保存，避免 JavaScript 数值精度损失。识别大小不变的写入。 |
| `identity` | TEXT | 设备号与文件号的组合，用来识别同路径文件替换。和大小、修改时间配合才能跳过未变化文件。 |

### 其余状态

| 对象 | 字段及其理由 |
| --- | --- |
| `import_issues` | `root`、`source`、`segment` 联合定位失败文件，`message` 保存最近一次错误。单文件失败不阻塞健康文件，下次扫描可重试。 |
| `tracked_roots` | `source` 选择适配器，`root` 指定获准自动刷新的目录，两列联合唯一。显式登记后才会跟踪，普通导入不会自动追踪原目录。 |
| `workspace_scans` | `source` 为主键，记录该来源最近一次扫描。`root` 说明扫了哪里，`status` 区分部分扫描、目录缺失、空目录、读取失败和已扫描，`diagnostic` 可保存故障详情。零命中不能单凭这个状态断言没有历史。 |
| `dsh_current` | `session` 为主键，`segment` 指向已激活的 DSH 分段。允许保留旧代际字节，同时防止旧分段迟到追加抢回当前状态。 |
| `dsh_seed_bounds` | 视图按 `session` 和 `segment` 找继承边界。`first_native_seq` 表示子会话自身记录的起始序号，旧格式取 seedLength，新格式查 end-seed。边界未到时先保留原文，推迟激活。 |
| `foreign_files` | 仅在独立的 [discovery.sqlite 缓存](../src/runtime/store/workspace-cache.ts)中。`source` 和 `file` 联合定位文件，`fingerprint` 汇总设备、文件号、大小和时间以复用检查，`owner` 保存曾识别的归属供再核对。分库避免把其他项目的文件列表暴露给历史库 SQL。 |

## 8. 哪些设计可以继续删减

v3 将 v2 的 19 列通用行缩成 8 列，新增两张按需写入的表。这样做的代价是写入消息时需要额外插入，检查可见性时需要按主键查找。一次查询若把整个策略视图物化会很慢，排查时应检查 `EXPLAIN QUERY PLAN` 是否对单条记录执行全表扫描。

| 审阅对象 | 当前收益 | 改动前要确认什么 |
| --- | --- | --- |
| `raw_records.end` | 范围检查和历史定位符可直接读取。 | 能按 start 加原文字节数计算，可考虑生成列。要确认原生适配器的坐标约定和旧引用展开结果。 |
| `record_meta.project_path` 与 `sessions.project_path` | 分别用于单条证据归属和会话归属。 | 只有证明所有支持的归档都能从会话无损推出每条归属，才可以合并。 |
| `tool_events.payload` | 共用一列，避免对相同输出重复存储。 | 各事件类型的取值约束较弱。可先加按类型的完整性测试。若需要独立保存输入、输出和审批，再考虑拆表。 |
| `messages_fts.body` | 一份正文同时支持检索与展示。 | 当前不能把它当作可随手清空的缓存。若希望独立重建 FTS，可评估普通正文表配合 FTS5 外部内容模式，并验证事务一致性。 |
| `records / record_calls / tool_facts` | 兼容旧查询，也仍有内部读取者。视图不重复存储行。 | 先迁移内部消费者、明确退役版本，再移除。直接删除会影响逻辑可见性、调用链或图的工具证明。 |

索引也有写入成本。`messages_by_time` 服务角色与倒序时间查询，`event_keys` 仅索引 Codex event，`records_pending_attribution` 只索引待补归属记录。`sessions_by_space`、`records_by_space` 支持项目范围查找。`event_calls`、`event_failures`、`event_files` 分别支持调用编号、失败事件、文件路径查找。后两项是否值得长期保留，应看真实查询频率与执行计划。

### 如何复核

- [核心 SQL 兼容测试](../test/logical-schema.test.mjs)覆盖会话目录、工具失败、父子消息、用量去重和摘要邻居。

- [字段、升级及回滚测试](../test/history-schema.test.mjs)检查原文列、工具角色、重复迁移、旧图增量和损坏回滚。
- [逻辑可见性测试](../test/logical-primitives.test.mjs)检查镜像、隐藏项、继承和旧库只读行为。
- [证据归属测试](../test/evidence-reader.test.mjs)检查同名工作流不能借用别处的归属。
- [基准脚本](../scripts/bench-stage1.mjs)对比旧版、新建库和迁移库。合成样本只有 Penguin，不能据此评估 Codex 专用列或其他来源的实际成本。
