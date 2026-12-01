# #91 实现路线：从一条 Penguin Trace 到跨月记忆检索

2026-11-29 · 设计草案。实现和测试放在 ussumer/obelisk-plugin；可安装版本通过验证后，到 Prism-Shadow/penguin-harness-plugins 提交索引条目。

## 交付目标

让 PenguinHarness Agent 能回答两种问题：“上个月为什么放弃了方案 A，当时哪个测试失败了？”以及“这个月哪些结论发生过变化，哪些时间段缺少材料？”前者需要检索原始消息和工具链，后者需要先浏览全局分布，再沿证据链接下钻。两条路径都要能给出可复查的引用。[社区任务 #91](https://github.com/Prism-Shadow/penguin-harness-community/issues/91)

| 层 | #91 的要求 | 建议交给使用者的能力 |
| --- | --- | --- |
| 原始历史 | 按时间组织 PenguinHarness 和外部 harness 会话；SQLite + FTS5；Agent 能现场编写 JS 查询；支持 session、message、workflow 粒度引用 | 用 Skill 查找候选会话，按时间或项目组合查询，展开工具调用、结果和原文；每条引用都可单独解析 |
| 分层图视图 | 概览知识分布和完备度，按时间频率局部更新，保留旧结论，支持回到原文 | 先看主题和时间窗口的覆盖情况，再看结论何时被补充或修订，以及各版本分别依据什么 |
| 效果 | 任务提出约 38% 的读取 token 节省和避免负收益 | 对同一批问题比较两条检索路径，同时报告 token、答对率和证据覆盖；38% 是待验证目标 |

## 上游有哪些可用的东西

- **PenguinHarness 已记录最重要的输入。** Trace 是追加写入的 JSONL，同一会话可能因上下文压缩产生多个编号分段。父会话通过事件指向子会话；工具返回可以带 user 角色，解析要看消息类型。官方样例中多个事件时间相同，时间适合筛选，记录标识还需要分段和位置。[Trace 写入器](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/src/trace/writer.ts) · [官方样例](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/test/fixtures/trace-bytes.jsonl)
- **Obelisk 已有外部来源适配器、索引和查询入口。** 各适配器负责发现数据、解释游标、解析记录；共享层持久化会话、消息、工具调用、结果、工作流和 FTS5 索引。CLI 支持读取 JS 查询文件。其 DeepSeek Harness 插件展示了“宿主提供 Skill，Skill 调本地查询入口”的集成方式。当前核对的内置来源清单未列出 PenguinHarness。[适配器契约](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/providers/types.ts) · [内置来源](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/providers/builtins.ts) · [数据库结构](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/schema.sql) · [CLI](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/cli/src/obelisk.ts) · [DeepSeek 集成](https://github.com/tommy0103/obelisk/tree/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/dsh-plugin)
- **图层参考 Nowledge Mem 的结论演变与证据关联。** 它展示了一个结论如何补充或取代旧版本。这里建议先把这些关系做成 Agent 可查询的数据。任务引用的 Raw-RAG 论文研究的是原文稠密检索加重排，提示我们在评测时保留原文检索基线；它没有给这个插件测过节省比例。[Nowledge Mem](https://mem.nowledge.co/) · [Raw-RAG 论文](https://arxiv.org/abs/2610.30755)

## 实现顺序与验收

1. **打通一条 Penguin 原始证据链。** 指定一个测试用 Trace 目录，导入一段原始记录，建 SQLite + FTS5 索引，搜到某条决策后按引用取回原始字节。先把记录身份、工具配对和重复导入验证清楚。具体用例见下节。
2. **把读取能力交给 Penguin Agent。** 将插件作为可本地安装的包加载，按宿主约定声明 Skill；让 Agent 写一个 JS 查询，在宿主允许的执行环境内读取限定项目的索引，按时间连接消息和工具事件。查询路径只读，索引写入由导入流程负责。用一次真实的本地插件加载验证“提问 → 写查询 → 回答并引用 → 按引用复查”。[索引对包内容的检查](https://github.com/Prism-Shadow/penguin-harness-plugins/blob/597ab581c61a9f8a552e18a57d2e3a7ff0de6bbd/docs/manifest.md)
3. **扩展为多来源、跨月的历史库。** 优先试接 Obelisk 已有外部来源读取能力，用 Codex 或 Claude Code 与 Penguin 的两个月样例跑通一条共同查询。先验证已发布 CLI 或可用接口能否按指定来源返回稳定引用，再决定依赖边界。若不能注册自定义来源，由插件维护 Penguin 索引，用统一 JS 查询入口合并结果，避免直接改写 Obelisk 私有数据库。逐项验证 Claude Code、Codex、Copilot、Kiro、OpenCode、Kimi Code、DeepSeek Harness 的版本、样例和引用往返。复用上游组件前核对版本、分发方式和其 AGPL-3.0-only 声明。验收包括分段轮换、追加半行、重复运行、同名会话跨来源隔离，以及子会话稍后才被导入。[Obelisk 来源与安装说明](https://github.com/tommy0103/obelisk) · [索引许可清单](https://github.com/Prism-Shadow/penguin-harness-plugins/blob/597ab581c61a9f8a552e18a57d2e3a7ff0de6bbd/docs/licensing.md)
4. **在稳定引用上建立 Graph View。** 建议先用 SQLite 表表示主题、带版本的结论、证据引用和结论间的补充或修订关系。先试日、周、月三个窗口：新增事件更新对应主题的日视图，标记受影响的周、月视图待刷新。概览返回来源、时间范围、已处理量和已知缺口；区分“已扫描但无记录”和“来源尚未扫描”。新结论保留旧版本及各自证据。用一组跨月、前后矛盾的决策验证：新旧两次判断都能下钻，未受影响主题的版本保持一致。图层可按原始证据和已记录的结论版本重建。
5. **评估后提交索引。** 固定数据集、问题、模型、分词器和回答预算。A 组仅用原始历史查询，B 组先看图再按需读原文；把概览、查询结果和下钻返回的内容都计入读取 token。按“定位单条事实、跨月修订、工具链复盘、证据不足”分别报告 token、准确率、必要证据召回率和引用可解析率。节省率为 1 − B/A；列出图层误导或增加成本的案例，并保留直接检索路径。用干净的 Penguin 项目安装打包产物跑通上述用例，发布可安装版本，向插件索引提交对应条目，在 #91 用 `/claim <PR URL>` 关联。[插件提交指南](https://github.com/Prism-Shadow/penguin-harness-plugins/blob/597ab581c61a9f8a552e18a57d2e3a7ff0de6bbd/CONTRIBUTING.md) · [任务管理命令](https://github.com/Prism-Shadow/penguin-harness-community/issues/91)

## 第一个开发任务：验证一次“为什么改”的引用

建议从 `test/fixtures/penguin/` 开始。参照官方样例手写一段虚构的开发记录：用户要求选择存储方案，工具返回一次测试失败，助手根据它决定保留 SQLite。让部分记录共用时间戳，并加入一个暂时无法识别的事件，验证索引仍能保存原文。

- **输入。** 一段带 session_meta 的 Trace，至少含用户消息、助手决策、同一 tool_call_id 的调用和结果。预先标明问题“为什么保留 SQLite？”应引用哪条决策和哪条工具结果。
- **实现。** 编写一个 Penguin Trace 读取器和一个最小 SQLite 导入入口，保存原始记录字节及来源、会话、分段、字节范围和时间，另外派生可搜索文本。用来源标识、会话、分段、位置及内容校验来解析引用；原文件变更时仍能读已存的证据。首次实现只处理显式指定的样例目录。
- **验收。** 用 FTS5 搜到决策，沿调用 ID 找到失败结果，两条引用各自返回与样例逐字节一致的记录。连续导入两次，记录数、命中数和引用均稳定。未知事件仍可按位置取回。该用例通过后，再把相同查询放进 Skill，验证 Agent 自己能完成这次复盘。

这个起点先确定所有后续工作都依赖的事实：一个检索结果究竟引用了哪条证据。首个样例通过只代表 Penguin 单来源链路可用，多来源支持、Graph View 和节省比例分别在后续阶段验证。

## 2026-11-29 来源复核与评测口径

**38% 的原始实验。** COSCon 幻灯片把搜索归一为 100、先读视图画为 62，明确引用《Context as Infrastructure》。该论文第 8 节表 4 在 200 道 FRAMES 题上比较未编译的 BM25/grep 与预取“主张＋原文证据片段”的方案。证据够用时总查询 token 下降 91%，不足时回读原文、增加 1.9%，总体下降 38%。作者计入搜索调用、工具输出、证据、原文读取和生成。实体关系图是另一实验条件。把这一结果迁移到跨月 Penguin 会话，是本项目要验证的假设。[幻灯片原稿](https://github.com/tommy0103/talks/blob/e493519da8d0e14356147a2627c90bae94fc3175/2026-11-15-coscon26-magic/deck/slides.md) · [论文第 8 节](https://arxiv.org/html/2610.41172v1#S8)

**原文与版本。** Raw-RAG 在四个基准、七种 benchmark–model 组合中六次领先所比较的记忆系统。1.90% 和 1.34% 分别是 Mem0 在 LoCoMo、LongMemEval 上有效改写或删除占全部写入决策的比例。禁用改写的收益来自特定 LoCoMo 消融。演讲结尾将 no negative effect 表述为设计目标。插件应保留原始证据和结论版本，支持从图回退到原文；是否影响回答质量须单独检验。[Raw-RAG 论文](https://arxiv.org/abs/2610.30755) · [任务 #91](https://github.com/Prism-Shadow/penguin-harness-community/issues/91)

**实现取舍。** 图中每条结论带简短主张、可核验原文片段及稳定引用，以多对多关系表达跨消息证据。少取原文的前提是片段足以支持回答。概览和索引可重建，结论修订留版本。Nowledge 把三个以上独立来源作为 Crystal 的形成条件；来源独立性需检查，同一会话重复表达不能直接充数。节点/边的精确数量、固定字符数、调度秒数和数据库物理位置均不作为本任务验收条件。[知识图谱](https://mem.nowledge.co/docs/knowledge-graph) · [Crystal 形成条件](https://mem.nowledge.co/docs/concepts/crystals)

**本地对照。** 使用同一批有标准答案和证据的跨月问题，同一模型、工具预算和数据截止时刻，配对比较 A 原文 CodeAct 与 B 图视图加原文回退。预先定义“读取 token”为各轮新返回给 Agent 的检索内容（含概览与下钻），另报 API 累计输入、输出、总查询 token、延迟及后台建图成本。按题型报告答案准确率、引用正确率、证据召回、回退率及 A 对 B 错的题目，给出配对差值与不确定区间。用同一组题两组读取量之和计算节省率。约 38% 是迁移目标；准确率不劣的判定阈值在看结果之前约定，单次均分持平只描述该样本。

## 2026-12-01 实施口径

第一层在 Penguin 内独立实现。Obelisk 主仓 ae94d182 和 Skill 84b58250 是行为、数据格式和验收样例的对照。逐项记录相同输入、观察到的输出及剩余语义差异。复用候选需先比较维护成本、性能、分发和许可证，再决定是否引入依赖。

### 第一层对照验收

对照对象为 Obelisk 源码 ae94d182、官方 Skill 84b58250 和发布 CLI 0.3.2。插件独立实现，发布包只包含 Penguin Skill、Node 运行器与导入代码。当前外部来源范围为 Codex、Claude Code 和 DeepSeek Harness。

| 验收项 | 当前行为和证据 | 语义差异或验证边界 |
| --- | --- | --- |
| 宿主与 CodeAct | 本地包在干净的 PenguinHarness 0.2.20 安装到 Agent；从安装目录执行 Agent 自写的跨月 JS、FTS5 和参数化 SQL。见 `test/query.test.mjs`。 | 查询文件导出函数。官方使用异步脚本体，两个运行时有各自的脚本契约。 |
| 四来源与无损引用 | 物理记录保留原字节，message 引用固定 SHA-256，session 引用固定分段末端。真实三来源库逐条核对 3,113 条。见 `test/trace.test.mjs`、`test/sources.test.mjs`。 | 本地可在源文件移除后复查；引用采用来源、会话、分段和字节坐标。 |
| 会话发现与检索 | overview、sessions、search、messages 支持从工作区和时间范围逐步定位到证据；支持 FTS 摘录、可选 OR 回退、时间邻居和 Claude 显式父链。见 sessions 和 retrieval 测试。 | 同时间戳采用分段和字节顺序。搜索日期用半开区间，session 分页日期用开区间。未知的父关系保留为空。 |
| 可见性与去重 | 对 Codex 的事件/响应镜像和 Claude 控制消息有回归。DSH v0–v4 子会话继承前缀在检索中排除，原始引用仍可回放。见 `test/dsh-seeds.test.mjs`。 | 源日志中重复出现的真实用户消息各自保留；四来源以外的 provider 特有分支规则未参与验收。 |
| 工具和工作流 | failures、fileHistory、toolChain 可回查具体调用或结果。Claude 原生 workflows、workflowTree 按 run ID 展开参与者及父调用；工具链与原生运行分别引用。见 tool-history 和 workflow-runs 测试。 | 文件触及以结构化参数为据；没有关联结果的调用不能证明写入成功。 |
| 子 Agent 与宿主摘要 | subagents 可关联晚到的子会话。summaries 可检索宿主已写入的摘要及其原文，测试覆盖四种来源。 | 查询结果描述本库实际记录；没有摘要或子会话记录时保持缺口。 |
| 刷新与归档 | 通过 track 登记来源后，先校验前缀，再从游标解析完整追加行，多个来源原子提交。导入的冻结归档可离线查询。见 `test/refresh.test.mjs`。 | 使用 Penguin 的原生调用会话 ID；已提交前缀重写时报告失败，旧证据继续可读。 |

**同输入差分**。可用 `node test/compare-obelisk.mjs /绝对路径/obelisk` 运行。测试自行创建隔离 HOME，在 10 月与 11 月每天写入合成记录，并在 12 月追加一条后续决策。两端分别建库，再检查三条原始决策、11 月过滤后的命中数、错误原文、文件调用、原生工作流状态及参与 Agent 数。两端结果还要与预标答案匹配。此项是功能比较，尚无跨月真实数据的准确率、延迟或 token 优劣结论。

第二层 Graph View、按时间分层的 Live-Update 与结论版本保留属于后续设计。38% 和 no negative effect 的评测口径见上节。
