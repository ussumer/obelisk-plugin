# 0009 · 让检索与证据窗口默认使用同一逻辑视图

基线 e22d9d8。用户要求修复 fts 和 sessionWindow 的可见性，并为 Stage 2 抽取、下钻提供一致的默认输入。[Graph View 设计](../IMPLEMENTATION_PLAN.md)尚无对应生产抽取器。以一份消费原语的端到端样例验证图层输入，保持此次修改聚焦在 Stage 1。

## 对照与复现

[官方 Obelisk 查询参考](../references/reading/obelisk-skill/skills/obelisk/references/api-reference.md)分别定义普通检索、元信息开关、邻居和锚点可见性。Penguin 原始 trace 保存多种信封和事件；旧引用的原生字节属于证据契约。插件 CLI search 已使用 logicalView 和 retrieval_policy；[Skill 原语](../src/runtime/primitives.ts)直接查物理记录，文档和旧测试也写明隐藏行能命中。这次会变更这项默认语义。

Linux 实测一份带 CRLF 的 Codex + DSH 归档，基线夹具在本机 /mnt/c/dev/penguin/.0009-baseline-nEvvmT。依次对 decisionword（两次真实发言和一条响应镜像）、ctxword（environment_context）、copiedword（子会话继承种子）、nativeword（子会话自己的消息）查询，Skill fts 命中数为 [3,1,1,1]，CLI search 为 [2,0,0,1]。以 ctxword 为锚的 sessionWindow 也直接返回控制行和响应镜像。

## 给执行的行为要求

复用已有 logical_records 和 retrieval_policy，让两个原语共享检索规则。默认排除 hidden、duplicate、is_meta 和 DSH 继承行/非活动代际。过滤要早于 FTS limit、窗口两边的计数；保持真实重复发言的独立引用、现有排序、项目/来源/会话边界和原有调用形式。窗口不能通过显式隐藏锚点把隐藏记录带回默认结果：已知但被排除的锚点返回空窗口，未知引用沿用原有报错。既有窗口仍应能提供合法的非文本上下文，避免因没有 FTS 行或策略条目而误删正常工具链上下文。

fts 的选项和 sessionWindow 的可选第四参数均支持 includeHidden 与 includeMeta，默认 false。includeHidden 放宽策略里的 hidden/duplicate，includeMeta 独立控制 is_meta；同时具有两种标记的行需两个开关同时开启。两个开关都在逻辑记录集合内生效。查 DSH 物理种子或旧代际仍可凭已知 stable_ref 用 resolve 逐字节取证。保留 FTS5 表达式、只读查询权限和原始 ingest_changes 水位语义。针对既有只读库复用实际兼容路径，验证策略/逻辑视图尚未持久化时的正常调用。不要扩大查询脚本权限。

更新安装用 Skill 说明和既有断言。从真实 Skill query 入口，用同一份输入验证默认值、开关组合、limit 与窗口边界，至少覆盖 Codex 迟到的镜像对应事件、两条字节相同的真实发言、控制行和 DSH 种子。用真实原语得到候选稳定引用、取邻居、resolve 原文，证明默认抽取/下钻都只能得到符合策略的候选和邻居；直接消费原始变更流的未来实现仍须在建节点/边前按同一规则筛选。不要在这一项引入图数据库、后台作业或推出整套图产品。两版 Node 运行针对性测试及 npm test，记录实改、结果与未测范围。处理当前工作树时保留其他会话对 tool-events.ts 的未提交工作。

## 实现完成

**摘要**　默认 Skill 的 fts 和 sessionWindow 现在从同一逻辑记录集合检索，默认过滤响应镜像、隐藏行、元信息以及 DSH 继承行和非活动代际。两次真实发言即使原文字节相同，也各有可引用的记录。已知引用若在当前选项下不可见，窗口为空；resolve 仍能逐字节还原该引用的原文。[查询原语](../src/runtime/primitives.ts)

- 两个开关独立。includeHidden 放宽 hidden / duplicate，includeMeta 放宽 is_meta；同时命中两种标记的行要两者同时开启。所有组合均保留 DSH 的逻辑边界。FTS 先筛选后按 rank、ingest_seq 排序取 limit，窗口按来源、会话、项目以及原来的分段/字节顺序，在锚点两侧分别取足可见邻居。
- 窗口允许没有 FTS 行的合法上下文，如 Penguin 的审批。缺少策略行的无正文 JSONL 仍按来源 adapter 的注解检查隐藏和元信息，不会把无正文的 Codex developer 消息当作普通邻居。原始 BLOB 型 native adapter 保留其字节契约。
- [只读查询 worker](../src/runtime/run.ts)在安装 SQL authorizer、加载用户脚本前，调用与 CLI search 共用的[检索视图初始化](../src/runtime/semantics.ts)。既有主库视图可直接使用。旧库缺少策略或逻辑视图时在当前连接的 TEMP 中补建；仅缺策略视图时复用已有的 message_semantics 表。脚本仍由原 authorizer 和 Node 读取权限约束。
- [安装用 Skill](../skills/history-research/SKILL.md)给出候选取证与邻居下钻示例。ingest_changes 发布的是原始变化，未来图层若直接消费该表，应先检查记录和关系端点在当前快照中的可见性。此次验证覆盖原语消费者的输入，仓库中尚无生产图抽取器。

### 从真实入口验证

[端到端回归](../test/logical-primitives.test.mjs)在实际工作目录运行构建后的 Skill query.mjs，仅传查询脚本。Codex 先出现响应项，再追加真实事件，以复核同一稳定引用从可检索变为镜像的过程。DSH 子会话与 Codex、Penguin 故意使用相同的会话 ID，以核对窗口边界。按 UTF-8 原始字节和 CRLF 核对引用。

| 场景 | 实测结果 |
| --- | --- |
| 两次真实发言、一条响应镜像 | 默认返回两条不同引用，resolve 得到相同原行。镜像最早入库且文本相同，limit=1 仍命中第一条真实发言。仅开启 includeHidden 时，三条均可查。 |
| 独立开关 | 单独的元信息仅需 includeMeta，普通响应镜像仅需 includeHidden，带两种标记的控制行需两者同时开启。四组分别核对 FTS、已知锚点和完整会话时间顺序。未知引用仍报 Unknown evidence reference。 |
| DSH 和工具上下文 | 四种组合均不含复制种子或旧代际。物理引用可逐字节取回。窗口不跨来源；Penguin 工具调用向后取两条，依次得到无正文的审批和工具结果。 |
| Graph View 输入样例 | 用默认 FTS5 表达式取出两条真实发言及子会话自身的一条消息，以各自引用取前后邻居，排除锚点自身后逐条 resolve。断言候选引用、邻居列表及原文字节；重复运行的结果和消费水位相同。 |
| 旧库只读 | 分别构造仅缺视图、同时缺策略数据表和视图的两种旧库。数据库 0444、父目录 0555。相同查询的候选、窗口、原文和水位均与当前库一致。禁止的 CREATE TEMP TABLE / ATTACH 仍被拒绝，读取前后主文件字节相同且无伴生文件。 |

在仅含本项变更的 e22d9d8 隔离构建上，按两个 Node 版本分别执行：

```sh
npm test
node --test test/logical-primitives.test.mjs test/foundation.test.mjs test/query.test.mjs test/retrieval.test.mjs test/dsh-seeds.test.mjs test/sqlite-contention.test.mjs
```

两版均直接运行安装用 Skill 文档的抽取示例。开项夹具上得 3 个候选、4 条邻居引用，逐条对照逻辑记录、策略和原生字节，均吻合。该库原始 record 变更中仍有 3 个引用不属于默认可见集合，说明消费者直接读取变更流时仍需筛选。另在只有 Penguin 数据且连 visible_records、dsh_current 都不存在的旧库副本上，默认 FTS 的引用、原文和窗口与去除派生表前完全相同，0444/0555 目录中只有主文件。

| Node | 针对性回归 | 全量 npm test（重新构建） |
| --- | --- | --- |
| 24.14.0 | 16/16 | 39/39 |
| 26.13.1 | 16/16 | 39/39 |

两版零跳过。开项四词的默认 Skill 命中数均由 [3,1,1,1] 变为 [2,0,0,1]，与 CLI search 实测相同；同时开启两个开关时为 [3,1,0,1]，默认控制行锚点窗口为空。实测平台为 Linux；未测大型生产归档上的窗口耗时或生产图抽取效果。

## 计划侧独立验收通过（35a82c2）

Linux /mnt/c 隔离构建，Node 24.14.0、26.13.1 的全量 npm test 各 39/39，零跳过。另用开项时由旧版创建的真实归档副本，从两版 Skill query 入口运行独立查询。四词命中数：默认 [2,0,0,1]、仅 includeHidden [3,0,0,1]、仅 includeMeta [2,0,0,1]、两个开关同时开启 [3,1,0,1]。两条字节相同的真实事件分别持有独立引用；以其中一条为锚取一个邻居，跳过中间的控制行和响应镜像，准确返回另一条。不可见锚点默认返回空，DSH 继承锚点在两个选项全开时仍返回空；未知引用报错。

Graph View 输入样例得到 3 个默认候选和 4 个邻居引用，候选及邻居均排除了镜像、控制行和 DSH 种子。按保存的物理引用取回 9 条记录，与原始两份 JSONL 的各行（包括 CRLF）逐字节一致，查询前后数据库 SHA-256 相同。工作树本地重建后也核对了默认命中。验证范围为 Stage 1 给图层提供的候选与下钻上下文；第二层持久化图和大库负载尚未验证。
