# Graph View 实现与验收计划

2026-12-02 修订。Stage 1 基线为 `raw-history-foundation@d07cc50`。首批消费已归档的 Penguin、Codex、Claude Code 和 DSH 历史。用户应能先看到某段时间有哪些结论和缺口，再沿一条依赖追问“上游决定改了，哪个下游计划需要复查”，最后打开当时可见的原文。约 38% 的读取节省是待验目标。参见 [#91 原文](references/issue/91.txt)、[总路线](IMPLEMENTATION_PLAN.md) 和 [Stage 1 架构验收](ARCHITECTURE-REVIEW.zh.md)。

## 1. 用一条跨月依赖验收

在工作区 A，十月的工具输出记录一次迁移失败，助手提出两个选项，用户明确决定保留 SQLite。另一会话约定“本地回放依赖 SQLite 归档格式”。十一月用户改变归档方案。十二月收到独立验证。工作区 B 留同名实体和相似决定，A 内另放无关主题、重复转述与未扫描来源。预标每题的允许引用、必需证据组、首次可答阶段及应拒答的问题。题目和标注由评分端保管。

| 操作 | 用户应能看到 | 放行用例 |
| --- | --- | --- |
| 浏览十月 | 主题分布、已确认结晶、争议、扫描覆盖和水位 | 未扫描、读取失败、已扫描无记录及图滞后分别呈现 |
| 十一月追查下游 | 新旧决定、依赖方向、连接两者的实体和每一跳的依据 | “回放计划依赖旧格式”足以提示复核；只有出现回放失败证据，才可声称回放已经失败 |
| 核对谁做了决定 | 提议者、拍板者、工具实际返回内容，以及可打开的片段 | 只看到助手建议时不能写成用户决定；只看到工具调用时保留结果缺口 |
| 回到十月底 | 当时的主张版本、关系、概览和原文 | 十一月修订不能改变十月冻结快照的回答 |

## 2. 工作区、归档代际与图结构

在 [Stage 1 工作区绑定](src/runtime/store/project.ts)选定的 `history.sqlite` 旁建 `graph.sqlite`。构建器只读前者、写后者。默认沿用当前工作区已有路径键；显式多项目归档须选定项目，逐条校验归属。未知归属等到回填再处理。

在可写工作区库现有的 `archive_space` 单行上增加 `archive_generation`。新建或显式迁移时在事务内生成一次，重复打开或迁移保持原值，重建产生新值。将现有按位置插入改为显式列名，验证已有库的绑定、引用和水位保持稳定。显式多项目库保持其原有归属语义；评测所用冻结旧库若无代际，以清单里的整库摘要绑定。图状态必须同时匹配工作区、原库代际和构建版本；同路径或相同最大序号不能证明是同一库。

| 数据 | 核心字段与约束 | 消费方式 |
| --- | --- | --- |
| `graph_state`、`scan_coverage` | workspace、archive_generation、schema_version、build_id、processed_seq；来源、扫描根、已证实的时间范围、结果及诊断 | 比较两库快照，解释“没有证据”的原因 |
| `evidence`、`support` | (workspace, stable_ref)、来源、会话、分段、speaker、event_time、origin_group；主张版本、片段位置、摘要、支持或反驳角色 | 片段保存 JSON 字段及解码方式或原始字节范围，可逐字节复查 |
| `topic`、`claim_version`、`evolution` | 命题键、不可变版本、主体、条件、stance、authority、event_time、published_seq；新旧版本及两端证据 | 同一命题的 EVOLVES 边细分为 replaces、enriches、confirms、challenges |
| `memory_link` | workspace、from_id、to_id、relation、reason、support_refs、published_seq；端点绑定到同工作区的具体版本 | supports、contradicts、depends_on、example_of、blocks、same_topic。A depends_on B 表示 A 依赖 B；查 B 的下游沿入边走 |
| `entity`、`mention`、`entity_relation` | 工作区内实体键、类型、别名；实体到版本及证据片段的提及；RELATES_TO 两端、含义、理由、证据和可见水位 | 跨主题定位实体，返回有依据的最短路径及桥接实体。同名或共同出现只产生候选 |
| `crystal_version`、`crystal_member` | 综合结论版本、成员版本、独立来源组、各组贡献、异议、审阅状态与事件 | 解释结论强度，保留撤回、驳回及重评历史 |

索引服务三类实际查询：按 `(workspace,event_time)` 检索 evidence、claim_version 和 crystal_version；按版本或实体双向走边；从 stable_ref 反查受影响的主张、边及结晶。所有图边、提及和支持引用在发布时核对工作区。逻辑键由规范化命题、范围、排序后的证据键与抽取配方确定；消费序号仅在同一原库代际内有序。表随首个调用它的里程碑交付。[Memory Link](references/nowledge/memory-links.txt) · [实体与图导航](references/nowledge/knowledge-graph.txt)

## 3. 从证据包提出、校验和审阅主张

**M1 只做证据管道。** 在同一只读快照按工作区、逻辑可见性和 speaker 选择候选，写入 evidence、覆盖与消费水位并验证时间窗查询。复用 [Stage 1 五原语](src/runtime/primitives.ts)。消息可用 `sessionWindow(ref,0,0)` 核对可见性；workflow 版本用其精确引用 [resolve](src/runtime/archive.ts) 并另验归属。

**M2 使用同一个 Extractor 契约。** 输入是固定 workspace、archive_generation、H、build_id 的证据包，每条含 stable_ref、speaker、时间、可定位片段，以及同快照中供比较的既有命题版本。输出 JSON 分成四组：claims（主体、命题、条件、stance、authority、support_refs 和片段）、entities/mentions、relations（类型、端点、reason、support_refs）和 dependencies（依赖项、先决项、依据）。dependencies 发布为有方向的 depends_on 或 blocks 边。模型可返回空提案或缺口；它的输出先经校验器，再由图写事务发布。

确定性 fixture mock 用来测重放、状态转换和拒绝无效输出。真实会话走模型抽取，M2 即在预留的真实软件历史开发切片上人工核对主张和依赖，记录漏提、误连、错误归因、每包 token 与延迟；合成夹具通过仅证明管道行为。按输入引用及内容、模型/提示版本、配方缓存已验证结果；超时和无效输出保留待处理位置。抽取器看不到评测问题、gold、未来摘要或求解轨迹。模型或配方改变时使用新 build_id，差分复核后切换。

**发布依据。** 每条主张和关系都要能用 resolve 的字节按声明的方式重建摘录。authority 至少区分 `user_decision`、`assistant_suggestion`、`tool_fact`，归属不明时标未知；另存 stance 表示提出、采纳、反对或撤回。只有用户采纳的原话才能把助手建议提升为用户决定；工具输出只证明观测结果。对同一范围、同一命题，明确替代才建 replaces，尚存争议可用 challenges。跨命题冲突建 contradicts。每条边校验两个端点、方向和支持关系本身的片段；共享一个实体仅能说明关联候选，不能推出依赖。依赖的先决条件变更时返回受影响下游、关系理由和旧依据；下游是否失效须再取证。相同文本在不同原生位置保留不同引用。

**Crystal 的发布与检索。** 至少三个可证明独立的原始来源组才能结晶。按会话谱系、继承、镜像和转述归组，无法证明独立的材料暂不计数。保留贡献、条件和异议。审阅与重评沿用 [Crystal 规则](references/nowledge/crystals.txt)。

| 状态 | 检索及后续动作 |
| --- | --- |
| unreviewed | 可标注展示，排序无额外加权 |
| confirmed | 在相关性接近时适度提权；精确匹配的失败原文应排在泛化结晶前 |
| dismissed | 大幅降权，退出默认概览；按工作区、命题和证据组合保留驳回墓碑，重放相同材料不能再次生成 |
| stale | 支持版本被 replaces / challenges、证据失去可见性或独立组不足时标记，退出当前已确认概览，生成含新旧证据的重评提案。已确认文本和历史审阅事件保留；接受提案才发布新确认版本 |

## 4. 快照消费、时间分层与冻结

一轮在 history 只读事务内固定 H，按 `processed_seq < seq <= H` 有序分页；对本轮触及的会话复核可见性。页只控制内存。首版用单写者和一次图事务发布本轮证据、受影响版本/关系状态及新水位，提交前核对起始水位。读者在提交前看到上个完整结果，崩溃重放同轮；未知事件或永久错误报告受阻位置。模型输出可按输入缓存，复用已经完成的调用。首版按受影响范围重算，保留旧版本及人工判断，支持与洁净重放逐项比对。[变更表](src/runtime/store/foundation.ts) · [导入入口](src/runtime/store/trace.ts)

| 原始事件 | 消费与局部更新 |
| --- | --- |
| record | 解析引用，复核当前会话的候选；迟到 Codex 事件可能使旧镜像退出可见集合 |
| session-attributed | 此事件的 stable_ref 可以为空；按来源和会话重查已补归属的旧行 |
| active-segment | 重查 DSH 活动代际和继承种子；撤下受影响的当前派生项，旧引用仍可解析 |
| workflow-head | 解析精确 workflow 版本，更新当前指针，历史版本继续支持当时的关系 |

按 UTC 日、ISO 周、自然月和半开区间在查询时聚合。M1 用 event_time 索引和 SQL GROUP BY 直接从可见证据计数；M2 纳入当时可见的主张版本，M3 再纳入结晶。周、月各自从基础数据计算；重叠的周不会给跨月统计重复计数。用实际数万行负载记录查询计划、p50/p95，再决定是否需要预计算。首版省去日周月物化表、逐层脏队列与暂存代。用证据反查仅更新相关命题、边和结晶；迟到旧记录会影响对应历史时间窗，无关主题版本应稳定。缺根、坏文件、权限失败和单条 hook 都不能证明该来源某段时间已扫完；旧库覆盖未知时据实展示。

event_time 是事实发生时间，published_seq 是派生版本的发布时间水位。支持关系的所有材料在 H 可见后才能发布；同一快照下的边、计数、排名和邻居都服从相同截止；同时间戳按阶段边界与原生顺序裁切。阶段未知或时间定位不足的证据在带截止的查询中报告排除量。

**按阶段冻结，复用抽取。** 对同一历史按官方 phase/序号顺次导入并增量建图。在 before 截止暂停两库写者，核对原库代际、图配方、水位 H，完成 WAL checkpoint 并关闭写连接，将两库复制或写时复制到独立只读快照，记录摘要。恢复工作副本继续追加至 after，仅消费新增和受影响材料。后续写入不能改变冻结文件；普通硬链接不能用于仍会原地写入的 SQLite 文件。MEME 的 before/after 和 LongMemEval 同源历史的多个 cutoff 按此复用，每个不同历史仍独立。查询、SQL、原文回退及评分只挂载对应阶段的一对快照；运行后复核摘要。线上没有旧快照时，用留存的历史前缀与当时配方重放；材料缺失则报告该时点不可验证。

## 5. 宿主入口与渐进查询

沿现有 TypeScript 包提供受信任的 `graph build / refresh / status`。user_prompt 继续只做轻量原文同步。Skill 脚本取得现有五原语以及可选 `graph` 对象；下面四个函数在同一 workspace、generation 和截止快照中执行。返回短摘录、稳定分页键和已应用的时间范围；详细证据由调用者按需要读取。

| 图原语 | 首次返回 | 下一步 |
| --- | --- | --- |
| `graphOverview({after,before})` | 主题及计数、已确认且有效的 Crystal、活跃争议、扫描缺口、图水位与原库头部 | 按 topic ID 查版本链 |
| `claimHistory(claimOrTopic)` | 各版本的简短主张、authority、条件、EVOLVES 边及直接依赖 | 选择具体版本或冲突两端 |
| `linkedMemories(id, options)` | 按类型、方向和跳数限额返回 Memory Link，或从实体走 RELATES_TO，逐跳附关系理由和证据指针 | 可指定终点，在限定子图内找最短路径并列出桥接实体；达到边界时返回截断标记 |
| `drillDown(versionId)` | 支持、反驳和缺失证据，逐项给出 stable_ref、引用类型、speaker、片段定位及短摘录 | 消息交给 resolve、sessionWindow；精确 workflow 版本直接 resolve；按原生调用 ID 可再查 toolChain |

安装用 Skill 交付一条可执行查询脚本。先用 `graphOverview` 选主题，再用 `claimHistory` 定位修订，沿一条 `depends_on` 查受影响项，最后只对本题必需的引用调用 `drillDown` 和 `resolve`。验收时保存这一轮实际返回的字节、token 与调用次数；与 A 组同题对照。高级查询提供只读、参数化的 `graphSql`。

[query.ts](src/runtime/query.ts) 在宿主侧从可信工作区绑定确定 graphDb；图文件存在且本次请求使用图时，给子进程单独追加 `--allow-fs-read=${graphDb}`，沿用现有 historyDb、运行时和脚本许可。[run.ts](src/runtime/run.ts) 分别打开两个只读连接，固定读事务，核对工作区、代际、图水位与 cutoff，在两个连接上分别安装只读 `setAuthorizer` 后再加载用户脚本。拒绝写入及任意 ATTACH。缺图、图 schema 不兼容或代际不匹配时传入 `graph: null`，Skill 直接走 Stage 1，报告回退原因；图可用但滞后时展示实际 processed_seq/H，并提供 Stage 1 查验缺口；历史与图的代际或截止无法对齐时直接回退。冻结评测入口跳过自动刷新，使用清单中成对的快照。测试含活跃 WAL、单文件只读归档、受限脚本读邻库及图刷新失败。

## 6. 实施顺序与放行条件

| 阶段 | 交付 | 独立验收 |
| --- | --- | --- |
| M0 原文基线 | 固定安装包、双工作区三个月夹具、gold 与 A 组读取量；预登记真实开发切片，跑通一个官方 scorer | 移走源文件仍可还原失败行；题目、gold 与未来阶段材料对检索不可见 |
| M1 证据管道 | 代际迁移、单写者消费、evidence、水位、扫描覆盖；用时间索引按需汇总 | 分页间追加、提交前崩溃、重复刷新、同路径换库与跨项目同名 ID 均可判别；无记录与未扫描分开显示 |
| M2 图结构与抽取 | 实现 Extractor 契约、真实模型路径、实体与提及、Memory Link、EVOLVES；mock 驱动状态机回归 | 在留出的真实对话上找到带证据的跨命题依赖；复核用户决定与助手建议、冲突与替代、多跳路径。公布错误样例后再进入下一阶段 |
| M3 结晶与局部更新 | Crystal 四态及来源谱系，局部重评、实时日周月查询、阶段冻结与重放 | 三个复制会话不足以结晶；三个独立组能解释贡献；已确认结晶变 stale 后原文仍可查，已驳回提案不会重生。迟到镜像、DSH 换代、workflow 修订及跨月窗口与前缀重放一致 |
| M4 安装与查询 | 在原 history-research Skill 发布四个图原语、只读 graphSql 与原文回退 | 经已安装 Penguin 0.2.20 和支持的 Node 24/26 从概览查至原文；图缺失和不兼容时原查询可用；记录首次概览、下钻和回退各自读取量 |
| M5 发版评测 | 第 7 节门禁集、逐题产物和第 8 节配对报告 | 工程硬门槛全部通过，逐项展示质量、节省、回退及不确定性，扩展档单列 |

每步先在 changes/ 固定输入、预期和验收提交，再从隔离副本复跑。M0/M1 可用本地夹具开工；M2 的真实材料和模型预算在开跑前登记，正式测试题只在评测流程中使用。

## 7. 发版门禁与后续研究范围

**本地材料（2026-12-02）。** 本机数据根为 `/mnt/c/dev/penguin/benchmarks/memory`。MEME（含 fillers）、MemoryAgentBench、BEAM、LongMemEval-S 和 LoCoMo 已有代码及数据。运行清单从同目录 `SOURCES.json` 取对应来源与固定 revision；目录索引在上一级 `README.md`。这些材料位于插件仓库之外，换机时按该清单恢复。当前尚未运行评测。MemDev-Bench 目前只有论文 PDF，24 题烟测待取得官方任务清单、测试与镜像后启动。

以下是本项目为验收 #91 选择的题集与规模。任务原文提出分层更新、可复查下钻和 token 目标；具体抽样及运行次数在 M0 固定。

| 档位 | 固定范围 | 要回答的问题 |
| --- | --- | --- |
| 发版门禁 | 自建三个月跨工具决策集，全题配对运行 A/B | 十月决定与十一月修订可复查；覆盖缺口可辨，用户与助手归属正确 |
| 发版门禁 | MEME Software Project 的 50 episodes、32k filler，覆盖各集 before/after | 单列 Cascade、Absence、删除与依赖题，报告下游依赖答案及证据；before 不受 after 信息影响 |
| 发版门禁 | MemoryAgentBench 的两个 Conflict Resolution 来源，全题 Native 与 5,000-token Control | 冲突发生后能否保住基线正确答案；分别报告分数、由对转错和由错转对 |
| 发版门禁 | BEAM-1M 固定同一条 1,710 消息序列测 Add 吞吐；BEAM-100K 固定 5 段对话、100 题测配对读取量 | 报告 raw-ready、graph-ready、积压、证据 token 和答案质量；该切片单独对照 38% 目标 |
| 非阻塞烟测 | MemDev-Bench Verified 预选 24 个 Preservation 任务，按官方 Noisy 条件固定无关轨迹、任务 ID、seed 与镜像 | 查看检索是否干扰原本能完成的任务；不据此推断全部 183 题的 Rescue/Harm |
| 后续研究 | MEME Life、MemoryAgentBench 其余来源、LoCoMo 全量、LongMemEval-S 全量、BEAM 分档 QA（含 10M）、MemDev Verified 全量及其他条件 | 独立预算和报告；扩展覆盖不影响首版合并 |

**各数据集的复现口径。** 下表保留全量规模和评分细节；MemDev 烟测只报告所抽任务在 Noisy 条件下的 Preservation 与 Harm，Rescue 留给含 Improvement 的正式扩展。各档实际执行范围以档位表为准。对子集只报告可计算的分项，完整 Overall 或跨场景指标待相应数据齐全后计算。

项目实验组 **A** 使用 Stage 1 当前原文 CodeAct，**B** 使用相同原文能力并加图，允许回退。RAW-RAG 作为可选第三条论文对照，固定原作者检索器、分块、reranker 和 reader；绝不能把论文成绩记入本插件 A 组。论文配置中常用 256-token 窗、32 重叠、top-128 召回后重排取 15；实际复现按数据集例外锁配置。项目可独立建评测适配层，将每个发布单位映射到隔离 workspace、phase、speaker、时间或序号与原始数据 ID，保留引用反查表。所有题目、rubric 和答案只进出题/评分侧。下表中“独立库”也可由逐题独立的冻结快照实现。[RAW-RAG 附录 C、D、G](references/paper/raw-rag-v1.txt) · [作者实现归档说明](references/reading/raw-rag/README.md)

| 基准与单位 | 证据构建与查询 | 评分、模型及输出 |
| --- | --- | --- |
| MEME：100 episodes，生活/软件各 50，32k filler；494 before、694 after | 每集独立，阶段截止；论文检索选中后按时间排。记录 before/after 配对 ID | 复现条件锁 GPT-4o-mini 或 DeepSeek-V4-Flash reader；原 MEME 的 GPT-4.1-mini 与 GPT-4o judge 单列。ER/Agg/Tr/Del/Cas/Abs 六项按 after 题评分再宏平均，后三类中的 Del/Cas/Abs 必须配对 before 正确。单报未来泄露和错误删除 |
| MemoryAgentBench：14 sources，2,071 题 | 一来源一库复用；禁 turn expansion，两个 FactConsolidation 来源以完整编号事实作单位、无重叠，序号决定新旧 | GPT-4o-mini 或 DeepSeek-V4-Flash 固定一档；按官方各 source scorer。TTL=(ReDial+五个 ICL 分的均值)/2，Overall=(AR+TTL+LRU+CR)/4；保留每来源分。论文原生最大 4,262 tokens 是参考观测 |
| BEAM：100 对话，2,000 题，四档 100K/500K/1M/10M | QA 逐对话建库，按档和能力输出；另固定 BEAM-1M 的同一条 1,710 消息做单 worker 顺序 Add | 论文 RAW-RAG 在此仅测写入。QA 按 BEAM 官方 rubric，九项用 0/0.5/1 nugget，event ordering 用事件对齐与 Kendall tau-b。固定 reader、judge 和提示版本，报告每题证据 token、十项分和样本量。[BEAM §2.4](https://arxiv.org/html/2510.27246v1#S2.SS4) |
| LongMemEval-S：500 题 | 每题独立库，保留 session 日期与 speaker；question_date 注入 reader，也是本项目构建截止。论文检索可展开原 turn | GPT-4.1-mini 条件，论文检索参照 text-embedding-3-small、锁定对应 reranker 变体。全 500 题含拒答，报六类和拒答切片；470 题口径另列 |
| LoCoMo：locomo10 的 10 段对话 | 一对话一库，保留时间、speaker 与发布的图片 caption；论文对选中块可展开 turn | 类别 4/1/2/3 分别 841/282/321/96，共 1,540，排除类别 5。固定 GPT-4o-mini 或 GPT-4.1-mini reader，每个固定答案独立 judge 三次，J 为 3×1,540 个判断的均值；F1/BLEU-1 另报 |
| MemDev-Bench：555 base tasks、4,869 个可执行历史任务；Verified 133 Improvement、50 Preservation | 锁定官方任务清单、Docker 镜像和起始提交，按时间真实求解历史任务，两组复用同一组历史轨迹。按官方 Relevant / Noisy / Repo 列表构建（相关 3–10、Noisy 加 7–21 无关、Repo 上限 35）。求解前冻结两库，另跑 NoMem、FullTraj | 每任务每条件三次独立干净容器；保存实际可控 seed 和 run ID。固定 agent、工具与步数预算。按官方测试判任务 Resolved，分别报 Improvement、Preservation、相对 NoMem 的 Rescue/Harm、输入输出 tokens 与 steps。按任务聚合三轮，官方 Rescue/Harm 用两条件 3×3 组合。[官方协议 §3、附录 E/H](https://arxiv.org/html/2610.27524v1) |

## 8. A/B 运行、计量与判定

**预算。** 每题每组保存 Native 原始结果，再用同一冻结候选做 5,000-token Control。用 o200k_base 对完整序列化证据计数，含标题、时间、引用和分隔符，排除系统提示及问题。超限保留连续完整条目；第一条独自超限时才截取前 5,000 tokens。复现 RAW-RAG 的 expansion-aware 条件时，LoCoMo、LongMemEval、MEME 先撤去 turn expansion 再按该规则装包，保留原顺序；MemoryAgentBench 的六系统控制直接做前缀装包。图摘录和回退原文同受预算。多轮 Agent 模式另设每题累计 5k 新返回证据上限，工具调用前扣除已读余额；单次 reader 的 5k 控制单列。无法继续取证允许拒答。Native 仍有相同的模型上下文、工具次数及执行时限，记录触限。

**模型与隔离。** QA 固定同一 reader 快照、temperature=0、系统及回答模板、输出上限、judge 版本及 prompt；检索能力通过工具配置启用。相同题目的模型输入差异只来自检索材料；judge 盲化组别，答案呈现次序随机化。写图模型、token 和耗时单列。禁止用测试题调抽取提示或主题。MemDev 保留官方 agent 配置，并在清单记录各条件实际可控的种子和重复次数。冻结时完成 checkpoint、关闭写者并生成一致性快照，校验两库摘要，使用只读挂载；每轮独立可写 checkout、HOME 和日志，不启动同步 hook，不将求解轨迹喂回历史。运行后再次比对摘要。跨月自建集同样执行冻结与三轮隔离。

**效率。** 外层 worker=1，记录内部并行、硬件、冷暖缓存、数据库大小和软件版本。BEAM 每条 Add 等到所需层实际可查再开始下一条，分别报 raw-ready、graph-ready、累计 Add 和积压；异步入队时间另列。MEME 固定 10 episodes / 110 题切片，分别计 Add-to-ready 与 Search，后者含图浏览和原文回退，分别记录 Reader/Judge 时间。报告均值与 p50/p95；构建一次、多题复用时列总成本及按实际查询数摊销的成本。

**逐题产物。** 清单记录代码/数据版本及 SHA、稳定样例 ID、分割规则、阶段、时区、快照代际和水位、工具与模型配置、预算、seed、评分器提交。每题保存组别、run ID、各轮工具调用与序列化返回、最终 context、answer、原始 judge 判定与 score、引用及验证结果、截断位置、回退原因、延迟和错误。分开统计新增读取 token、最终证据 token、API 累计输入/输出、抽取成本。超时、缺答案和执行失败保留在清单，按预登记重试/失败规则计入，禁止只取两组成功交集。报告从这些产物离线重算。

**预登记与快跑。** M0 先冻结第 7 节各档位的题目 ID、截止、水位、样本量与抽样种子，另固定开发切片。开发快跑可用小样本验证 scorer、入库与预算；曾用于调参的样本单列，另报未参与调参部分。发版结论覆盖门禁表所列四组任务，烟测及扩展结果各自报告。

**判定。** 工程硬门槛为跨项目/截止后泄露 0、已返回证据引用逐字节可解析率 100%、冻结库求解前后摘要相同、重复消费和故障恢复后图与洁净重放等价。每个失败均附最小反例。质量同时报告任务分、引用是否支持答案、必要证据组召回率、拒答、A 对 B 错及图层回退案例。Native 读取节省率按同一批题计算 `1 − Σread_B / Σread_A`；分母为零时报不可估。将 38% 作为本项目待验目标，另报总查询 token；二者的原始出处和分母见[指标复核](IMPLEMENTATION_PLAN.md)。

预登记主分析为自建跨月集的 Native 读取节省与答案、引用质量；实际运行的外部基准按各自协议展示，禁止把异质分数合成一个通过率。按 episode/对话/source/task 等共享历史单位做配对 bootstrap，重新计算官方聚合量与 95% 区间；只有独立二元题对才另报 McNemar。小样本、少 source 的结果同时给原始分子分母。建议默认质量界值为 0 个百分点（分别比较答案和引用正确率），只有 B−A 的单侧 95% 下界达到预登记界值才支持不劣；读取节省的点估计和区间分别对照 38%。通过、未达标、样本不足以判定分别记录。单列 Preservation 的掉分、无图可用和图导致多读的成本。发布决定保留基线复查和回退入口。
