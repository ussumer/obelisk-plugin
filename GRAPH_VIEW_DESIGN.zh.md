# Graph View 设计与构建手册

2026-12-12 · `feat/graph-view` · 对照基线 `669bf6f` · 图库模式 v2 · 抽取校验器 v12

**Graph View 要回答两个先后相连的问题。** 关于某个主题，现有材料覆盖了哪些会话、哪些时间、哪些争议？要判断一条结论今天是否仍适用，需要打开哪几处原文？第一问由图帮助缩小范围，第二问最终由原始记录提供证据。图中没有命中，不能据此断言原文中没有相关记录。

- **使用者**可先看 [运行入口](#entry)、[只读查询](#query) 和 [故障定位](#recovery)。
- **维护者**可按 [原始归档](#raw) → [证据投影](#projection) → [抽取与校验](#extract) → [结晶](#crystal) → [分层更新](#live) → [阶段冻结](#freeze) 复查一次完整构建。
- **验收者**可从 [参考目标与证据边界](#acceptance) 找到运行脚本、反例和仍待验证的主张。本轮决策见 [0018](changes/0018-graph-view-design-and-iteration.md)，数据见[验证报告](eval/graph-m5/view-iteration/README.md)。[实施计划](GRAPH_VIEW_PLAN.zh.md) 记录最初设想，以下描述工作区实际实现。

**本轮判断。** 证据管道、主张演化、局部重算、阅读覆盖与原文下钻已经通过两版 Node 的安装测试。在 MAB 开发题上，按事后核对的必要事实编号，图加原文找全 8/8 组，原文对照找全 6/8 组。已知主题的跨月追查少读 36.05%，仍低于 38% 目标。两份可重建的生产图库均有主张和边、没有合格结晶。独立 Reader/Judge 与完整发版验收仍待完成。

## 1. 一条跨月决策如何留在图里

使用 [M0 的原始夹具](eval/graph-m0/history.json) 和 [确定性提案](eval/graph-m4/proposals.mjs)。下表用短名表示实际由摘要生成的节点 ID。

| 时间、工作区 | 发生的事 | 应能查到的内容 | 证据能支持的判断 |
| --- | --- | --- | --- |
| 10 月 12 日，A | 迁移工具报校验失败，助手提出两个选项，用户决定本次发布继续采用 SQLite | 三种角色、各自的原文、决定 `C1` | 助手曾建议 JSON journal，用户当时选了 SQLite |
| 10 月 20 日，A | 另一会话说本地回放依赖 SQLite 归档格式 | `C2 depends_on C1`，理由和原文 | 从 `C1` 沿入边找到要复核的回放计划 |
| 11 月 3 日，A | 用户明确改用分段 journal | `C1 replaces C3`，从旧指向新，`C1` 仍在版本链上 | `C1` 已被取代。还需要单独证据才能声称回放确实失败 |
| 12 月 1 日，A | 有人报告分段 journal 的独立校验通过 | 新的证据和归因 | 这条报告本身不足以形成三组独立贡献 |
| 同期，B | 同名会话讨论外部 canary | B 的单独数据库 | A 的检索不能以 B 的成功或失败作证 |

再给第一步增加一个反例。若工具的一次失败被模型提议为“取代用户决定”，校验器会把它降为 `challenges`。系统保留异议和原决定，等待进一步证据。测试见[语义边界](test/graph-semantic-boundary.test.mjs)。这一例检验宿主的防误判规则，不保证模型一定找出每条应有的边。

```mermaid
flowchart TD
  Logs["四类原生记录与 Claude workflow"] --> Import["Stage 1 按来源导入、归属、校验"]
  Import --> Raw[("history.sqlite<br/>原始字节、FTS、变更流")]
  Raw -->|"固定代际、H 与前缀"| M1["M1 可见证据和来源覆盖"]
  M1 -->|"精确字段、片段、历史端点"| Model["受预算约束的模型提案"]
  Model --> Check["M2 校验、缓存、完整发布"]
  Check --> Graph[("graph.sqlite<br/>主张、实体、边、证据指针")]
  Graph --> M3["M3 聚类、来源归并、综合与审阅"]
  M3 --> Graph
  Graph --> Query["M4 只读 Skill<br/>概览、检索、版本链、关系、下钻"]
  Raw -->|"FTS、会话窗口、工具链、resolve"| Query
  Query --> Agent["证据、未核实事项和覆盖缺口"]
```

<a id="entry"></a>
## 2. 入口、写入范围与接入顺序

[插件声明](src/index.ts) 注册 `obelisk.sync` 和 `history-research`。[构建脚本](package.json) 将 `src/runtime` 编译至 Skill 的 `scripts` 目录。[管理入口](src/runtime/cli.ts) 把 `graph` 后的子命令交给 [graphMain](src/runtime/graph/cli.ts)。在源码仓库改 TypeScript，运行时使用构建产物。Node 版本遵循 `package.json`，支持 24.14+ 的 24.x 和 26.13+。

以下是 shell 示例。`SKILL` 指安装后的 `history-research` 目录，命令从目标工作区根目录执行。开发时先在仓库运行 `npm ci` 和 `npm run build`，再将 `SKILL` 指向仓库内 `skills/history-research` 的绝对路径。

```sh
# 一次显式更新。16 是示例调用上限，按批准的外部模型预算设定。
node "$SKILL/scripts/cli.js" graph update --max-calls 16
node "$SKILL/scripts/cli.js" graph status --after 2026-10-01 --before 2027-01-01 --bucket month

# 浏览概览、追查旧决定的下游、让同一研究问题走图与原文两条路径。
node "$SKILL/scripts/query.mjs" --graph "$SKILL/examples/downstream.mjs"
node "$SKILL/scripts/query.mjs" --graph "$SKILL/examples/downstream.mjs" -- "archive format" "SQLite OR journal"
node "$SKILL/scripts/query.mjs" --graph "$SKILL/examples/research.mjs" -- "List all archive format changes" coverage
node "$SKILL/scripts/query.mjs" "$SKILL/examples/research.mjs" -- "List all archive format changes" coverage
```

| 入口 | 实际工作 | 外部模型 |
| --- | --- | --- |
| [`user_prompt`](src/runtime/hook.ts) | 只同步本次 Penguin trace，归属不明时不认领，特定文件或锁错误可等后续同步恢复 | 无 |
| `graph build`、`graph refresh` | 只读已有原库。前者从序号 0 重投影证据，后者从已消费前缀继续。写图库 M1 | 无 |
| `graph extract --max-calls N` | 在当前 M1 上生成、校验和发布 M2。已建 M3 时一并重评 | 仅缓存未命中的包 |
| `graph crystal sync` | 按当前 M2 构造候选，复用已有综合提案，核对当前版本 | 无 |
| `graph update --max-calls N` | 缺省先同步工作区 Stage 1，有 `--history` 时直接使用给定库。新图库执行 build，已有图库走 refresh，然后执行 extract 与结晶核对 | 使用抽取预算，不额外发起跨包综合 |
| `graph crystal synthesize --max-calls N` | 给符合门槛且无当前版本的簇补做跨包综合 | 单独预算 |
| `graph status`、`crystal list/show`、`query.mjs` | 只读图。默认工作区查询可先同步原库，冻结查询跳过同步 | 无 |

`N` 必须是非负安全整数。`0` 允许现有结果或缓存重验，遇未缓存包会停止。运行抽取前，宿主配置 `OBELISK_EXTRACT_BASE_URL`、`OBELISK_EXTRACT_MODEL`、`OBELISK_EXTRACT_KEY_FILE` 或 `OBELISK_EXTRACT_KEY`，可用 `OBELISK_EXTRACT_MAX_TOKENS` 调整单次输出上限。**显式建图可能向配置的模型服务发送会话正文、引用和历史主张。** 工作区路径在包内取哈希，原文自身仍可能含敏感信息。图库中的审计输入、模型原始回执与原库同样需要保护。

<a id="raw"></a>
## 3. Stage 1 如何产生可信的输入

### 3.1 来源、归属和文件进度

1. **对照契约。** 官方 Obelisk `ae94d182` 由 [provider](references/reading/obelisk/packages/core/src/providers/types.ts) 解释来源、发现和恢复游标，[公共存储](references/reading/obelisk/packages/core/src/schema.sql) 保存会话、发言、工具与工作流。PenguinHarness `ed6ea3c` 的 [Trace Writer](references/reading/penguin-harness/packages/core/src/trace/writer.ts) 追加完整事件，随上下文轮换分段，子会话另存。图的版本链、校验器和结晶规则由本插件实现。
2. **选库。** [`syncWorkspace`](src/runtime/store/project.ts) 以工作区 `realpath` 的 SHA-256 选择 `$OBELISK_DATA_HOME/projects/<hash>/history.sqlite`。默认根为 `~/.local/share/penguin-obelisk`。`discovery.sqlite` 缓存文件发现信息。[`ensureGeneration`](src/runtime/store/generation.ts) 在 `archive_space` 记录工作区和原库 UUID，重复打开沿用，重建会换代。
3. **认领。** [四个适配器](src/runtime/adapters/index.ts) 分别解析 Penguin、Codex、Claude 和 DSH。工作区发现以原生项目路径及[目录身份](src/runtime/store/scope.ts)为依据。首次认领须匹配工作区，已认领记录可在其子目录内活动。Claude 子会话可从已成功导入的确切父文件继承，无法证明归属时跳过。显式归档可能包含多个项目，不能把相同会话 ID 当成项目凭据。
4. **推进文件。** [`readDelta`](src/runtime/store/delta.ts) 比较文件身份、大小和修改时间。普通追加从旧字节游标前最多 4,096 字节开始，核对旧尾部摘要，文件被替换或未增长而变化时重查已提交段。压缩文件按解压后的坐标处理。末尾未换行的内容等下一轮。Penguin 已确认归属后遇到已换行坏行可诊断后跳过。若已归档位置发生变化，回滚该文件并保留诊断。普通增长时的尾部检查不能证明整个文件所有旧字节都没变。
5. **提交。** [`importDirectory`](src/runtime/store/trace.ts) 用文件级保存点提交记录、索引、变更和 `file_offsets`。失败回滚本文件，保留先前已提交的历史。`workspace_scans` 记录 `scanned`、`scanned-empty`、`partial`、`unscanned-missing-root` 或 `read-failed`。旧库没有扫描依据时显示 `unknown`。`import_issues` 会把来源标成读取失败。扫描状态描述观察结果，不能证明某段时间的所有日志都曾写入。

### 3.2 原生引用与时间

| 对象 | 写入和复核 |
| --- | --- |
| 记录 | [`foundation.add`](src/runtime/store/foundation.ts) 将 `[source,session,segment,start,sha256]` 做 JSON 序列化和 SHA-256，Base64URL 编码后加 `obelisk://record/`。`records.raw` 保存原始字节，`start/end` 是原生坐标。相同文本的两次真实发言有独立引用。 |
| Claude 工作流 | [`prepareWorkflows`](src/runtime/store/claude-workflows.ts) 以 `segment + sha256` 保存 `workflow_versions`，用 `workflow_heads` 指向当前版本。`obelisk://workflow/` 的摘要输入含来源、分段和版本摘要。旧版不因 head 改变而被覆盖。 |
| 检索和取证 | `messages` 为 FTS5 正文，[逻辑可见性](src/runtime/semantics.ts) 排除隐藏、元信息与重复镜像，[DSH 视图](src/runtime/dsh-seeds.ts) 处理活动代际和继承。[`resolveRef`](src/runtime/archive.ts) 按授权引用取回特定版本，重新核对 SHA-256，包括原始行尾。 |
| 时钟 | 能解析的事实时间归一为 UTC ISO 字符串，未知写 `NULL`。`ingest_changes.seq` 只表示这一代原库的提交顺序。迟到的十月记录可以拥有十二月才写入的较高序号。 |

[`installPrefix`](src/runtime/store/prefix.ts) 在原库事务内为每个事件维护 `ingest_prefix`。滚动摘要从固定种子起，将上一摘要、换行和 `[seq,kind,stable_ref,source,session,project_path]` 的 JSON 串一起哈希，带 `chain1:` 前缀。更新或删除事件会使相应后缀摘要失效。旧库可读取兼容摘要，必要时按序重算。**同一个最大序号无法排除从备份恢复后发生分叉。**

<a id="projection"></a>
## 4. M1 如何从原库投影可见证据

### 4.1 固定快照和绑定

[管理器](src/runtime/graph/cli.ts) 先排除图库与原库、SQLite 伴生文件或同一文件身份冲突。写者先在图连接执行 `BEGIN IMMEDIATE`，再打开原库只读事务。[`binding`](src/runtime/graph/binding.ts) 读取工作区、归档代际、来源扫描状态和 `H = max(ingest_changes.seq)`，空库取 0。

- `graph_state` 单行保存 `workspace`、`archive_generation`、`schema_version=2`、`build_id=stage1-logical-evidence-v1`、`processed_seq`、`processed_prefix`、`phase`。续读前核验这些绑定值和已消费前缀。相同代际禁止水位倒退。
- 显式旧归档没有可用 UUID 时可用 `--manifest` 的唯一整库 SHA-256 和 H 配对，要求 DELETE 日志模式。未绑定的多项目原库还要传 `--workspace`。管理器能对其投影，Skill 仍要求工作区隔离的授权数据库。
- 图模式 v1 须显式 `build` 才能补前缀。旧 v2 缺 `native_start` 时在写路径补列并按原库引用回填，读取历史快照不做迁移。若明确切换工作区、代际、构建版本或分叉前缀后执行 `build`，会清除旧抽取、缓存、审计、结晶与审阅状态，并重建索引。需要保留旧审阅时应先保存旧库对。

### 4.2 逐页消费、局部撤回

[`consume`](src/runtime/graph/evidence.ts) 按 `processed_seq < seq <= H` 升序，每页 256 条。页内按 `(source,session)` 归集，直到读完本轮才提交。未知事件、缺失待消费页面和错误 workflow 引用都会阻止水位推进。

| 事件 | 重查范围和写入 |
| --- | --- |
| `record` | 增量轮中，某 Penguin 会话若全是带引用的记录事件，只查新增引用。其他情况重评触及的会话，尤其要识别迟到 Codex event 对旧 response 镜像的影响。 |
| `session-attributed` | 事件可没有引用。重读整个会话，纳入已补齐项目归属的旧记录。 |
| `active-segment` | 从当前逻辑视图重读 DSH 会话，撤下离开可见集合的代际或继承项。 |
| `workflow-head` | 校验 Claude 工作流版本、会话、项目与确切父分段的 `cwd`，核验版本字节，只投影当前 head。 |

`evidence` 以 `stable_ref` 为图库内主键，保存工作区、来源、会话、分段、说话者、时间、引用类型与原生起点。工作区绑定库接受边界内路径，共享归档要求同一目录。每次以 [`eligibleRecords` 和 `visible`](src/runtime/primitives.ts) 复用 Stage 1 的逻辑过滤。对照旧引用集合，只更新发生变化的行并删除消失的引用。`scan_coverage` 随证据水位一起发布，扫描结果变化即使 H 不变也要同步。

1. [`invalidateCrystals`](src/runtime/graph/crystals.ts) 沿 `crystal_ref` 反查缺失的贡献、关系或工具调用见证，将受影响的当前版本标为 stale，清空该簇的当前指针和指纹。
2. [`withdrawEvidence`](src/runtime/graph/extraction.ts) 从丢失的 `support` 反查整条主张或关系。删除失效提及，无提及的实体才退出，仍有提及的实体更新显示名称。一起移除相关边、抽取端点及引用失效主张的综合提案。
3. 发生上述主张或提及撤回时，删除 `extraction_state` 发布标记。无关行仍在，查询层会回退原文，直到一次完整重投影成功。旧版原文仍可按授权引用解析。**局部撤回和完整重新发布分别承担防串改与恢复一致性的职责。**

<a id="extract"></a>
## 5. M2 如何从片段发布可查的图

### 5.1 确定抽取范围

[`extract`](src/runtime/graph/extraction.ts) 比较已发布 `extraction_state` 与 `graph_state`。抽取配方、校验器、H 和前缀均未变化时返回 `unchanged`，模型调用为零。配方和校验器相同、H 前进、区间内每条事件均为带引用的 record 时，恢复 `extraction_endpoint` 中的已知节点和实体见证，继承旧缺口，只读取新增可见引用。其他情形重读当前全部可见证据，逐包匹配已有缓存。

这里有两种不同的身份。`graph_state.build_id` 标识证据投影方案。模型包里的 `build` 是抽取配方。后者绑定 `evidence-proposals-v3`、规范化服务基址、请求模型、输出上限、提示和结构化输出格式。校验器 v12 单独控制本地重验。换校验器可以重用内容相同的模型回执，换模型或提示会改变配方。

### 5.2 生成可逆的字段坐标

[`evidenceUnits`](src/runtime/graph/packet.ts) 按 `event_time,source,session,segment,native_start,stable_ref` 确定抽取顺序。相同分段内同一时刻的消息使用原生位置，旧库缺失位置列时保留历史排序。逐条复查当前逻辑记录或工作流 head 的归属与来源，消息还要匹配说话者、时间和可见性。随后用 `resolveRef` 校验字节并解码 JSON。

| 来源 | 进入证据包的候选字段 |
| --- | --- |
| Penguin | `payload.text`、`payload.output` |
| Codex | `payload.message`、`payload.content`、`payload.output` |
| Claude | `message.content`、`summary`，对混合信封中的工具结果按块识别 |
| DSH | `data.message.content`、`data.content` |
| workflow | `workflowName`、`status`、`result`，递归读取结果对象中的内容 |

数组只展开支持的文本或工具结果块。逐字段按编号事实行、句子和行切分，去掉外围空白后保留实际起点。对于单字段、至多 2,048 字节且含多段内容的合格消息，附 `document.kind=message-field` 和单元数，提示这些片段来自同一条消息。每个单元携带 `ref/source/session/speaker/time/path/start/text`，包内再分配 `e1…eN`。

**位置有两套单位。** `records.start` 定位原生字节或原生行坐标。`support.start` 和 `mention.start` 定位 JSON 解码后指定字符串的 UTF-16 代码单元。两者不可相加。原文里含转义字符或 emoji 时，必须先按 `path` 取字段再 `slice`。

### 5.3 分包、历史端点及网络请求

| 步骤 | 算法和约束 |
| --- | --- |
| 装入 | 工作区哈希、代际、H、配方、`evidence`、`known` 组成一个包。跨 UTC 月时结包，时间未知的片段单独组包。每包至多 32 个单元。 |
| 预算 | `inputBytes` 计算系统提示和包 JSON 的 UTF-8 字节。硬上限 18,000 字节，已有历史端点且继续向非空包追加时，以 15,000 为软上限，给历史留空间。这里不计 HTTP 封装和响应 schema，亦非 Reader 的 token 上限。 |
| 长句 | 单句独占一包仍超限时，按 Unicode 码点计算 JSON 转义后的字节数，跨包续写，下一段起点加上前一段的 UTF-16 长度。连一个码点都无法容纳时明确失败。 |
| 历史候选 | 对正文和端点做 NFKC、小写规范化。锚点、主题、原陈述完整包含时分别加 4、2、1，锚点和主题的独立词命中再加分。同分优先最近进入候选集的端点。可比较时间时滤去晚于本包最晚时间的端点。至多 16 个，`known` 自身 JSON 至多 2,200 字节，仍受总包上限约束。 |
| 请求 | [`configuredExtractor`](src/runtime/graph/extractor.ts) 调用 Chat Completions。HTTPS 或本机回环 HTTP，拒绝跳转，超时 120 秒，温度 0，默认输出上限 4,096 tokens，抽取关闭 thinking。服务返回需有模型标识，并正常结束。 |

[严格 JSON Schema](src/runtime/graph/extraction-schema.ts) 要求 `claims`、`entities`、`relations`、`dependencies`、`syntheses` 五个数组，每组最多 100 项。可空字段与空数组表达无内容。旧回执及测试适配器在本地校验时允许省略 `syntheses`。模型只能提议标签、片段、关系和综合，不能指定新原文引用或直接执行写库操作。

### 5.4 结构校验和语义边界

[`validate`](src/runtime/graph/validate.ts) 先建本包证据和已知端点映射，再按主张、实体、关系、依赖、综合的顺序解析。`quote` 或实体原名必须是对应单元的字面子串。若模型偏移错误，仅在子串出现一次时恢复，重复子串必须有可验证位置。补充 `support` 只能引用包内单元。

| 权限标签 | 允许的原生说话者 | 允许的立场 |
| --- | --- | --- |
| `user_decision` | user | adopted、opposed、withdrawn |
| `assistant_suggestion` | assistant | proposed |
| `tool_fact` | tool | observed |
| `firsthand_account` | user 或 assistant | observed |
| `attributed_report` | 任意，包括未知 | reported |

主张保留逐字陈述、可释义的主体和主题、条件与归因。`claim_locator` 将主引文的 `stable_ref/path/start` 与辅助见证区分。每个包内按证据单元编号和引文起点排序，在同一原生引用内跨包累计 `ordinal`。它用于同刻排序和结晶来源核对。`C…` 的 ID 绑定工作区、配方、原生坐标、引文、主体、主题、条件、权限和立场。`N…` 的实体 ID 只绑定工作区与 NFKC、去首尾空白、折叠内空白、转小写后的名称，原始拼写和每次位置另存 `mention`。实体同名可能指向不同对象，跨主题使用仍要看出处。

| 关系族 | 方向与类型 | 主机检查 |
| --- | --- | --- |
| `EVOLVES` | 从旧主张指向新主张，`replaces / enriches / confirms / challenges` | 两端需有时间且不倒序。同刻时同字段比较引文起点，其他情况用包内证据次序或先前端点。不能仅凭两个同刻的旧端点猜方向。 |
| `memory_link` | 主张间 `supports / contradicts / example_of / same_topic`，以及 `dependencies` 数组中的 `depends_on / blocks` | `A depends_on B` 由依赖项指向先决项，`A blocks B` 从阻塞者指向被阻塞者。 |
| `RELATES_TO` | 实体间 `depends_on / blocks / supports` | 关系的主引文、补充引文和两端具体提及一并保留。 |

边必须有可解析、同类、不同的两个端点。对于 `replaces`，取代用户决定需要新端是用户明确采纳或撤回的决定，并且关系自身的主引文来自用户。任一条件不满足就降为 `challenges`。新端带有与旧端不同的非空条件也降级。该规则基于结构化标签和条件字符串，无法独立判断近义表达、引述真伪、依赖方向是否符合业务事实。综合提案先去重、排序成员，至少三个已知主张，独立来源门槛留给 M3。

错误提案记下组名、序号、失败原因及可确认的 `eN`。同包其他有效提案可继续。根结构错误、全部提案无效或模型输出不完整时终止发布。合法的全空提案允许通过。`gaps=0` 只能说明没有被校验器发现的结构性缺口。

发布时把能绑定到本包输入的拒绝项写入 `extraction_gap(stable_ref,path,start,end,message)`。下钻时按同一引用、同一字段、引文起点落在该单元的半开区间查找。无窗口时概览报告全部拒绝项，有窗口时只计能定位且时间在范围内的项，缺少此索引的旧图使用 `null`。

### 5.5 缓存、并发与最终发布

1. **准备。** 保存起始图身份和上一版 `extraction_state`。M1 的证据更新可先提交，再固定只读视图收集本轮证据。模型等待期间释放两个数据库的事务。当前实现会在内存中保存本轮证据单元和各包校验结果，单包上限不限制整轮峰值内存。
2. **逐包。** 缓存键是去掉 H 后对完整包 JSON 的 SHA-256，仍含工作区、代际、配方、证据和已知端点。命中后重新校验。未命中才消耗调用预算。`extraction_attempt` 保存输入、响应、实际模型、使用量、耗时和错误，成功结果进入 `extraction_cache`。同键并发写入由先成功的缓存结果决定。
3. **重验。** 每次回写重新取得 `BEGIN IMMEDIATE`，核对两库文件身份、原库工作区、代际、H、前缀、扫描结果和原发布记录。过期答复不能覆盖并发胜出的新图。预算耗尽或中途报错保留先前成功包的缓存，不会把前半轮发布成完整图。
4. **投影。** `publish` 在临时 `next_*` 表按主键去重。追加时只插入新行。完整投影时删除不再存在的键，用集合差分更新改变的行。主张、实体、提及、关系、`support(owner,stable_ref,path,start,excerpt)`、端点和综合提案写入后，更新 `extraction_state(recipe,H,prefix,gaps,validator)`。旧决定仍可作为版本存在，失去可见性的派生项或换配方后消失的节点不能靠活动表还原，历史审计使用冻结库。
5. **检索索引。** [`graph_fts`](src/runtime/graph/graph-fts.ts) 索引主题、主体、陈述、实体名和当前结晶。`graph_fts_key` 在稳定 ID 与整数 rowid 间映射。全量投影重建索引和触发器，纯追加通过触发器更新主张与实体，并按新增 mention 刷新实体时间。审阅和过期只更新相关结晶 ID。索引与发布共用图事务。
6. **交给 M3。** 在原有分段内追加时传递上轮 H、配方及新增主张、非实体边两端、综合成员的去重 ID。需要同步 M3 时在最终图事务中完成，然后提交。`calls`、`cache_hits`、`evidence_reads`、`touched` 和 `gaps` 分别描述外调、复用、读取、实际表变动和提案问题。

<a id="crystal"></a>
## 6. M3 如何判断一条综合结论值得保留

### 6.1 从证据到独立来源

[`originReader`](src/runtime/graph/crystal-origin.ts) 读取主张的原生证据与当前分段首记录。沿已归档的父 transcript、父会话或 fork 字段找到根，遇循环、父记录不唯一或无法核实的分支时不给独立票。根谱系用 `[source,rootSession]` 表示。

- 直接采纳的用户决定或可归因的第一手观察，保存原字段的规范化内容摘要和原生见证。引用转述、助手建议和单纯工作流状态可作材料，不直接增加独立组。
- 工具观察要求结果内容包含引文，能够以同来源、会话、分段、调用 ID 和不晚于结果的原生位置，唯一找到可见的调用。保存调用引用和时间、规范化输入、完整输出摘要、文件路径、资源地址或对象选择器。无可靠选择器的调用保留其余可验证信息。
- [`groupMembers`](src/runtime/graph/crystals.ts) 用并查集合并相同根谱系、目标、调用输入、输出或规范化陈述，目录及其子路径也合并。领域上仍可能存在未记录的共同来源，组数是按归档证据做出的保守估算。

### 6.2 簇、异议和综合

[`reconcileCrystals`](src/runtime/graph/crystals.ts) 以工作区、代际、规范化主题和主体的摘要建立基础分组。以明确的 `same_topic` 合并连通分量，取稳定代表键。`crystal_partition(claim_id,base,cluster)` 记录成员归属。没有主题的主张不单独建立综合簇。

1. 加入与该簇有关的修订、挑战、冲突、同主题、补充和印证边及端点。外部关联主张提供上下文，不能借此在本簇增加独立来源。
2. 反对、撤回、已被取代的一端，以及挑战或冲突的两端作为异议保留。只有有可核验来源且非异议的成员进入独立组计算。
3. 提案必须覆盖至少三个独立组，并纳入所有带异议、条件或有效组的必要成员。缺少合格综合时，`crystal_basis.detail` 仍保存候选及理由，当前结晶可以为空。
4. 若贡献从未同包出现，显式 `crystal synthesize` 扫描无当前版本、至少三组的候选，使用独立配方和调用预算。请求带全体成员、条件、归因、异议、分组和引文。模型可以拒绝综合，接受的文本须非空并精确列出全部成员。等待期间释放事务，返回后校验成员指纹、当前指针和抽取快照，记录 `synthesis_attempt`，有效提案触发重新核对。
5. `fingerprint` 用来跳过输入未变的簇。审阅签名 `signature` 另绑定语义内容、原文坐标、组、异议、关系和提案，不依赖模型的局部别名。相同签名复用既有审阅。变化时保留旧版本，以 `previous` 串联新版本，曾被驳回的相同签名保持驳回。

### 6.3 审阅和失效

| 状态 | 如何进入 | 可见性和恢复 |
| --- | --- | --- |
| `unreviewed` | 首次产生合格综合或出现新版本 | 当前可展示，无确认加权 |
| `confirmed` | `confirm` 采纳，或 `confirm --text` 编辑后确认 | 当前可展示，有轻量排序加权。草案、修改内容与审阅事件可追查 |
| `dismissed` | 对当前待审版本执行 `dismiss` | 退出默认概览和索引，用 `list --include all` 或 `show` 查历史 |
| `stale` | 支持、关系、分组等发生实质变化，或来源失去可见性 | 旧确认内容仍在。`reevaluate` 返回当前候选及依据，可能没有合格替代，新的提案需另行确认 |

`crystal_member` 保存各版本的贡献快照，承担 [Nowledge 结晶溯源](references/nowledge/crystals.txt) 中从结果回到源记忆的功能。`crystal_ref` 反向索引来源及证明，`crystal_review` 留存动作、时间、H 与文本。`crystal_version.event_time` 取成员、支持、原生调用及关系证据的最晚时间，任何必要时间未知时置空。`published_seq` 是发布时的原库 H，审阅发生顺序还要看 `crystal_review.seq`。

<a id="live"></a>
## 7. 时间分层与更新成本

`live-update` 由宿主调用驱动。原文新增后，显式 `update` 或分步执行 `refresh → extract → crystal sync` 才会把图和原库对齐。图模式查询发现滞后时会报告水位，让调用者直接用 Stage 1 检查缺口。当前没有后台定时模型任务。

| 变化频率 | 实现 | 成本与边界 |
| --- | --- | --- |
| 文件追加 | Stage 1 文件保存点、变更序列、前缀摘要 | 局部写入，文件发现和归属复核仍有成本 |
| 证据进出 | M1 增量 upsert 和撤回，`evidence_day` 按 `workspace/source/day` 计数 | 首次建日表扫描一次。插入、删除和时间迁移触发器与 evidence 同事务，零计数行删除，未知日期单列 |
| 按需看周、月 | [`evidenceCalendar`](src/runtime/graph/temporal.ts) 分别从 UTC 日桶折叠为 ISO 周年 `%G-W%V` 和自然月 `%Y-%m` | 周跨月不会重复计入。边界包含非零时分秒或旧图没有日表时回到事件时间索引。主张和当前结晶按查询窗口实时聚合 |
| 事实变化 | M2 解析新包，按需重建主张与关系。M3 通过 `crystal_partition` 扩展受影响成员，补查相邻关系、端点与见证 | 同一分段内的纯追加可局部重算。新 `same_topic` 连接两个旧簇时，必须同时展开两侧，保留无关簇 |
| 归属或规则变化 | 新分段可能补齐或混淆父会话。重查来源时将实际谱系与见证纳入簇指纹 | 新分段、撤回、换配方或来源规则升级时放弃 M3 追加捷径。重扫与重写分开，指纹不变的簇不生成新版本 |

`crystal_watermark.identity` 由 `lineage-and-member-synthesis-v6`、抽取 H/前缀/配方/校验器和最近一次成功综合请求的身份决定。身份不变且没有失效指纹时，直接返回 `scanned_claims=0`。局部路径同时要求上次结晶 H、配方与本次增量起点一致。`scanned_claims` 统计本轮核对的主张及邻居，`touched` 表示指纹改变的簇。恢复已知端点、读取候选综合列表、按主题聚合仍有全局成本，不能由局部写入推导出整轮固定耗时。

### 时间窗口的可见性

`after` 包含左端点，`before` 排除右端点。日期按 UTC 零点解释，时间戳须带时区，非法日期、反向或空区间报错。主张须满足主时间及所有补充证据都在窗口内，边也要检查边本身与两端的支持。实体命中要求窗口内存在提及，按窗口内最近提及展示和排序。结晶以最晚必要见证的时间落桶。未知时间不参与有界比较。来源总数、扫描诊断等快照信息与窗口内事件数量应分开解读。

**时间筛选只能在既有快照内选取事件。** 它不会撤销较晚的抽取、审阅、撤回，也不会裁剪任意 `sql`、`graphSql` 和 `resolve` 的授权范围。要复原某时点实际可见的知识，使用该阶段形成的物理快照。

<a id="query"></a>
## 8. M4 只读查询如何从主题走到原文

### 8.1 固定视图与回退

[`queryMain`](src/runtime/query.ts) 解析 `--graph` 或 `--snapshot`。普通查询不申请图库文件权限，工作区入口先同步原库。显式 `--graph HISTORY` 从原库同目录选择 `graph.sqlite`，不导入新记录。管理侧设置其他 `--graph FILE` 时，应注意 Skill 不会自动改读该自定义文件。

[工作进程](src/runtime/run.ts) 在 Node `--permission` 下运行，单次启动超时 60 秒，使用[精简环境](src/runtime/platform.ts)。原库和图库分别打开只读连接并固定事务。[`graphBinding`](src/runtime/graph/query-binding.ts) 校验模式、工作区、代际、前缀、抽取水位与冻结信息。两连接在加载用户脚本前安装 `setAuthorizer`，只允许查询所需的读操作，拒绝写入和 `ATTACH`。

| `graphStatus.status` | 调用者应做什么 |
| --- | --- |
| `ready` | 图和原库在本次快照对齐。另看 `requiresRevalidation`、`crystalsCurrent`、扫描覆盖和提案缺口 |
| `lagging` | 图对象可读，但旧图不能证明当前有效。比较 `extracted ≤ processed ≤ head`，并查看扫描覆盖，用同一只读快照的原文核查 |
| `fallback` | `graph=null`，检查 `reason`。图库校验失败时工作进程在载入脚本前通过专用管道返回原因和退出码 78，宿主撤去图库授权后重新启动。原库本身无法核实时停止 |

### 8.2 渐进读取与上限

[`graphQueries`](src/runtime/graph/queries.ts) 提供下列接口。返回分页栏目含 `items/truncated/nextCursor`。概览和历史用 `cursors: {栏目名: 上页游标}`，遍历和下钻用单个 `cursor`。游标绑定查询范围、栏目和含代际、前缀、水位、配方、审阅序号与阶段信息的版本摘要。范围改变后重新从首页开始。

| 调用 | 默认 / 最大条数 | 主要输出及使用方式 |
| --- | --- | --- |
| `graphOverview({bucket,after,before,readRefs})` | 每栏 6 / 20，默认月 | `timeline` 最近桶优先。`topics` 给出版本数、最早与最晚时间、支持引用数及去重会话数。另列当前已确认、未审、争议、过期数、空扫描、未知时间、缺口和水位。 |
| `searchGraph(query,{kind})` | 5 / 20，无游标 | 可选 claim、entity、crystal。先尝试 FTS5 表达式，再做过滤停用词后的 AND、OR 匹配。旧冻结图缺 FTS 时用文本匹配。 |
| `claimHistory(id,{sessions:true})` | 每栏 10 / 100 | 主张 ID、`topic:名称` 或精确主题名定位整个主题。返回 `versions` 与 `relations`，可选 `sessions` 的证据数、时间范围和一个见证引用。新图同刻依次按来源、会话、分段、原生位置及主引文次序排序。 |
| `linkedMemories(id,{direction,type,hops,target})` | 每页 10 / 100，默认 1 跳，最多 6 跳 | 在 memory_link 或 RELATES_TO 上做广度优先遍历，默认 out，可选 in、both。最多处理 256 条不同边。指定终点时返回限定子图内的最短路径和桥接点。检查 `boundaries.work/hops`，达到工作量上限时可达性可能为 `null`。 |
| `drillDown(id)` | 每页 10 / 100 | 支持主张、边、实体和结晶。返回支持、提及、反驳、佐证、工具来源，标明缺失或已失去可见性的证据。通过 `extraction_gap` 定位同一证据单元被拒的提案，缺口本身不算反证。 |
| `graphSql(statement,...params)` | 调用方控制 | 对整份授权图库执行参数化只读 SQL，需自行限定范围与结果规模。 |

**读过多少。** 同一主题内按 `(source,session)` 去重。`resolve` 成功打开过的引用在本次脚本内去重，概览据此返回 `readSessions/readEvidence`。显式 `readRefs` 可代入此前持有的阅读集合。只读过命中预览或调用 `sql` 不会自动累计。这个比例只衡量有主张支持的材料，不能推断尚未抽取的主题是否齐全。

**如何排序。** 无时间窗时采用 BM25，主题、主体、陈述、实体名和结晶文本的权重依次为 4、3、1.5、3、2.5。时间窗内改用前 32 个搜索词与可见行的加权字面匹配，避免全库文档频率影响局部排序。已确认结晶的负相关性分值乘 1.1，升序返回。`active` 代表当前未检测到取代、撤回或未解决冲突，不能代替 `authority/stance`。`superseded` 表示存在可见替代，`withdrawn` 表示撤回，`disputed` 表示有未解决的质疑或冲突。兼容旧图的替代状态可为 `unverified`。

**如何核验。** 边预览最多给三个不同见证引用，`moreWitnesses` 提示还有材料。下钻的引用片段最多 160 个 UTF-16 代码单元并避开截断代理对，`fullEnd` 标明未裁剪的右端点。以下为可独立保存的查询脚本，传入一个图节点或边 ID。

```js
export default function verify({ graph, graphStatus, resolve }, [id]) {
  if (!graph || graphStatus.status !== 'ready') return { graphStatus }
  const page = graph.drillDown(id)
  const evidence = page.evidence.items.map(s => {
    if (s.visible === false) return { ref: s.stable_ref, visible: false }
    const bytes = resolve(s.stable_ref)
    if (s.start == null) return { ref: s.stable_ref, role: s.role, bytes: bytes.length }
    const field = s.path.reduce((value, key) => value[key], JSON.parse(bytes.toString('utf8')))
    if (field.slice(s.start, s.end) !== s.excerpt) throw Error('Evidence mismatch')
    return { ref: s.stable_ref, role: s.role, speaker: s.speaker,
      text: field.slice(s.start, s.fullEnd ?? s.end) }
  })
  return { evidence, next: page.evidence.nextCursor, missing: page.missing }
}
```

原库的 [`fts`](src/runtime/primitives.ts) 默认 20 条。`sessionWindow` 在相同来源、会话、项目中默认前后各 3 条可见记录。精确 workflow 版本直接 `resolve`。查工具事实时用 `toolChain(source,session,...callIds)` 区分调用和返回，最后以原文字节复核。

### 8.3 随包的两个查询示例

- [`downstream.mjs`](skills/history-research/examples/downstream.mjs) 无参数给出主题概览。已知主题时，用一次参数化 `graphSql` 查询整组替代关系。要求恰好一条替代、新端点无后续替代或争议，再沿旧决定的 `depends_on` 入边查一跳。旧决定、新决定、替代边、依赖项及依赖边的引用按原生记录合并，逐条 `resolve` 并给出对应角色。超过 20 条或有缺失见证时回退。有歧义的自然语言查询仅在搜索返回唯一且未截断的候选主题时再试一次。图滞后或需要重验时直接回退原文。
- [`research.mjs`](skills/history-research/examples/research.mjs) 接收问题和 `auto/coverage/point`。取至多 5 条候选，对精确命名的主体补同主题版本，保留起点直接关系的两端及理由。从正文中的实体提及继续追查至多四跳。第五跳发现新的主张、递归状态达到 65 行或去重引用超过 24 条时标记截断，恢复原文预算。循环走回已访问主张不会单凭深度触发截断。
- v12 非列举问题还能从最多 240 字符的短引文补查缺失的提及。枚举词边界，用前三字符在 `claim_subject` 做范围查询，再按整个主体名、左右分隔符和目标引文复核，排除自身主体的一部分和已命中的显式提及。SQLite 的 `NOCASE` 仅折叠 ASCII 大小写。命名不足三字符、无空格连续文本、别名及多义词可能漏查或误连。`subject_candidate` 仅用于取回原文。起点、直接关系优先，其余依层次、分支是否有更新、主题命中和时间排序。中间主张不必复述问句关键词。旧版本仍参与查证。
- 条件词补查至多两轮，每轮 4 条。v12 有日期的条件点查另沿 `depends_on` 最多两跳，同主体同主题的条件版本可连接第二跳。沿依赖主题取较晚的用户原文及连接语句。多探一行，依赖状态超过 32 行或更新超过 4 对即标记截断。即使后续声明只出现新名称，也可能找到。共用主题不证明替换发生，`condition_candidate` 不写入图库。所有遍历均限于本次选中的图，严格历史重放使用冻结库对。
- 原文第一轮使用至多 32 个词，第二轮从前 12 条结果提取至多 16 个大写开头的词组扩展，只有可用词组存在时才执行。最多 89 个不同原生引用，另给图搜索、图查询和两次 FTS 预留 7 次调用。验证入口见[三组反例](test/graph-queries.test.mjs)和[逐跳诊断](eval/graph-m5/quality-retest/diagnosis.zh.md)。
- 广覆盖问题保留两轮原文召回及原始候选前缀。弱命中、争议、关系遍历不完整时也保留每轮至多 40 条的原文预算。聚焦问题在命中足够具体、没有未解决冲突且指针遍历未触顶时才缩至每轮 8 条。先保留原文首条，再优先给出后续条件见证与图命中。按原生引用去重。检查 `reason`、`graphTruncated`、`rawMayHaveMore`，不要把截断后的空结果解释成未发生。此策略可由 Agent 的 JS 更换，基准中的 Reader 上限由评测端另行执行。

<a id="freeze"></a>
## 9. 严格的历史阶段如何冻结与重放

1. 用隔离的工作区原库，只导入该阶段允许的记录。MEME 在 before 阶段停止输入，LongMemEval 按 `question_date` 决定源数据边界。使用独立源目录或显式 `--history`，避免默认扫描读入下一阶段。
2. 完成 M1、当前校验器的 M2 和 M3。核对 H、前缀、配方、结晶身份和扫描结果。`--phase` 只是阶段标签，不能从完整库自动剪出旧阶段。
3. [`freeze`](src/runtime/graph/freeze.ts) 在两份固定读快照上执行 SQLite backup。输出目录必须是新目录。副本切换为 DELETE 日志模式，核验原库 H、前缀、图绑定与抽取配方，在图中写 `frozen_phase`。两库设为只读权限，`phase.json` 包含版本、阶段、工作区、代际、H、前缀、配方、结晶身份、覆盖和两个文件摘要。
4. [`checkRaw`](src/runtime/graph/query-binding.ts) 检查冻结原库摘要、日志模式、工作区隔离及截止，图库另核对摘要及阶段。查询前后检查文件摘要。原库不可核实则停止，只有图不可用时可在同一授权原库上回退。对可执行任务环境还要将快照目录只读挂载，每轮隔离工作目录，避免把求解轨迹写回历史。

```sh
node "$SKILL/scripts/cli.js" graph freeze --out ./october-before --phase before
node "$SKILL/scripts/cli.js" graph status --snapshot ./october-before
node "$SKILL/scripts/query.mjs" --snapshot ./october-before "$SKILL/examples/downstream.mjs"
```

<a id="recovery"></a>
## 10. 用水位定位故障

| 观测 | 解释和处理 |
| --- | --- |
| `status=missing` | 图尚未初始化。默认原文查询仍可用。需要完整图时运行显式 `update` |
| `status=current`，`query_ready=false` | M1 的证据和扫描结果已对齐。检查 `extraction.H`、前缀与校验器。仅完成 build、模型中途失败或撤回后尚未重新发布都可能出现 |
| `status=lagging` 或 `coverage_lagging=true` | 原库有新事件或扫描报告发生变化。先同步原库，再执行 update，或按 refresh、extract、crystal sync 分步追平 |
| `query_ready=true`，`extraction.current=false` | 活动图库可能是可读的 v11 兼容结果。检查 `requiresRevalidation`。当前校验器为 v12。旧 v5–10 仅支持相应冻结阶段回放。重新抽取后再依据新校验规则判断替代 |
| `crystal_state.current=false` | 确认 M2 当前，再同步结晶。旧来源规则需重评。默认列表不会把未对齐的结晶作为当前结论。用 `show --id` 或 `list --include all` 做历史审计 |
| 超预算、超时或服务拒绝 | 对照 `extraction_attempt` 的包键、输入、原始输出、用量和错误。重试时保持配方与输入相同可复用成功包。旧图若仍可读也要核准水位 |
| 前缀不匹配、代际变更、同代际倒退 | 不手改序号。确认应使用的库对，保留旧版，需要时对正确原库重新 build。较早时间点应另用匹配的冻结库 |
| 有主张无结晶 | 查看 `crystal_basis.detail`、独立组数、条件和异议、是否曾驳回、是否缺综合提案。符合门槛后才考虑显式综合 |

<a id="acceptance"></a>
## 11. 参考目标、风险和验证矩阵

| 参考目标 | 本轮重点与可复现检查 | 证据边界 |
| --- | --- | --- |
| [#91 原文与项目隔离](references/issue/91.txt) | [证据测试](test/graph-evidence.test.mjs)、[前缀测试](test/graph-prefix.test.mjs) 覆盖同名项目、扫描失败、迟到归属、工作流换版、等高分叉、并发及崩溃 | 已接入四类来源。其余宿主仍要独立适配 |
| [演讲中的分布、下钻和更新](references/talk/slides.md) | [抽取测试](test/graph-extractor.test.mjs) 覆盖长句续包、同刻顺序、局部撤回、合并两个旧簇、旧回执拒收。[时间负载](eval/graph-m3/windows.mjs) 可单独测状态查询 | 日计数增量维护，上层按需折叠。触发来自宿主调用，未实现常驻调度 |
| [关系与版本](references/nowledge/memory-links.txt) | [语义测试](test/graph-semantic-boundary.test.mjs)、[模型入口测试](test/graph-provider.test.mjs)、[历史回执测试](test/graph-operational.test.mjs) 核对片段、归因、误替代与传输 | 固定关系词表。字面可回溯不能证明关系语义正确 |
| [结晶和来源](references/nowledge/crystals.txt) | [结晶测试](test/graph-crystals.test.mjs) 检查复制、分支、工具调用、确认、驳回、失效、重评和冻结 | 有候选不代表已有合格综合，独立性取决于可验证的谱系和来源 |
| [渐进导航](references/nowledge/knowledge-graph.txt) | [已安装查询测试](test/graph-queries.test.mjs) 检查会话阅读计数、分页、路径、时间窗、滞后、只读授权及真实原文还原 | 交付面为 Agent 的 CodeAct 和 CLI。可视画布、Louvain、PageRank 与手工关系编辑未包含 |
| [读取预算和质量](GRAPH_VIEW_PLAN.zh.md) | [离线回放](eval/graph-m5/view-iteration/replay.py) 比较相同历史与题目下的工具读取、入包引用和上下文摘要，[历史配对评分](eval/graph-m5/schema-sw001/paired-qa/README.md) 单列 | 旧图回放验证检索策略，不能证明新抽取器的生成质量，也不能沿用历史答案作为新评分 |

```sh
# 仓库根目录，已安装依赖。外部回放另需 Python 与 tiktoken。
npm test
node eval/graph-m3/windows.mjs
python3 eval/graph-m5/view-iteration/replay.py "$SKILL/scripts/query.mjs" ./retrieval-report.json
```

### 如何判定是否达到 #91

2026-12-12 补充了[独立读者和评判的质量验收](eval/graph-m5/quality-acceptance/README.md)。基线 `7df644c` 的 134 对样本中，三个历史的 Native 读取均达到迁移目标。MAB 9 题退步均有取证缺口，BEAM 3 题退步发生在相同上下文，仍不能主张逐题无损。

[原始 38% 口径](IMPLEMENTATION_PLAN.md) 统计特定 FRAMES 实验的总查询 token。本仓库把迁移目标定义为同题 Native 读取节省 `1 − Σread_B / Σread_A`，逐次计入图查询、原文回退和取证的实际返回。另列最终上下文、API 总输入输出、建图开销和时延。读取得少可能伴随漏证据，应按问题并排查看。

正式验收固定同一历史、阶段、Reader、Judge、提示和预算，保留 Native 与 `o200k_base` 的 5,000-token 控制。按 [M5 门禁](GRAPH_VIEW_PLAN.zh.md) 分开报告跨月集、MEME Software Project、MAB Conflict Resolution、BEAM 写入和 QA。逐项复核跨阶段泄露、引用可解析性、冻结摘要、必要证据覆盖、答案正确率、引用正确率及 A 对 B 错。把同一 episode、source 或对话作为共享历史单位做配对统计。只有达到预登记的不劣界值，才支持相应范围的质量不劣。单次取证成功、合成测试或未做独立评分的小样本不能证明普遍零负收益。
