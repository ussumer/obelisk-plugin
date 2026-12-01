# Obelisk 插件的两份评审合读

2026-12-01。架构评审以 `b6f4831` 为起点，也记录了随后一轮重构和验收。这里按插件 `35c2bac` 的源码、宿主 Trace 契约和随库归档的上游 Obelisk `ae94d182` 对读。新评价的原话、行号和 P0/P1 排序单独保留。已确认的行为在对应段落链接到修改记录。[架构评审](ARCHITECTURE-REVIEW.zh.md) · [新评价原文](IMPLEMENTATION-REVIEW.zh.md) · [归档版本](references/README.md)

## 两份评价合起来要解决什么

旧评审问的是：一个 Agent 回答“上个月为什么保留 SQLite”时，能否找到当时的决策、失败的工具结果，以及两者各自的原文？这要求来源和工作区清楚、工具输出与用户发言可区分、同一位置的旧证据可复查，也要求新增来源时能把格式知识留在 adapter。重构已有四个来源、五个 CodeAct 原语，以及与记录一同提交的 `ingest_changes`。旧专题 helper 仅供测试对照。旧评审还记录了宿主安装、三个月合成样例差分和 3,113 条既有记录的迁移核对。本轮没有重跑这些验收。[宿主入口](src/index.ts) · [安装用 Skill](skills/history-research/SKILL.md) · [历史验收记录](ARCHITECTURE-REVIEW.zh.md)

新评价追问同一个问题在什么情况下会答错、漏答或等太久。会话中间的一行损坏，可能使稍后的决定无法入库；无 `cwd` 的子会话可能在工作区查询里消失；同一句话可能因镜像或继承出现数次。冷导入能完成，也没有回答每次提问前要重新读取多少别的项目的文件。两份评审都要求把“可找到候选”和“能用原文证明结论”分别验收。[工作区同步](src/runtime/store/project.ts) · [导入与搜索](src/runtime/store/trace.ts) · [查询原语](src/runtime/primitives.ts)

## Penguin 崩溃后继续追加

案例限定在身份和工作区都已确认的会话。A 已经归档，B 只写了一半就崩溃，恢复后写入完整的 C。

1. **官方 Obelisk（`ae94d182`）。** 内置来源中没有 Penguin。各适配器自行解释游标：Claude 普通会话跳过已经换行的坏 JSON 并计入行游标，尚未换行且无法解析的尾行留待再读。Codex 在已有检查点的增量导入中遇到已经换行的坏 JSON，会报告该文件并保留旧游标。两者都是上游明确规定的行为。[来源登记](references/reading/obelisk/packages/core/src/providers/builtins.ts) · [Claude 游标测试](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/tests/claude-parse.test.mjs#L710-L743) · [Codex 增量契约](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/docs/adr/0013-codex-cooperative-offset-read-plans.md)
2. **PenguinHarness（`ed6ea3c`）。** 恢复写入时，写入器在 B 后补换行，再写 C。宿主恢复读取会跳过空行和这条中间坏行，返回 A、C；容错读取会报告跳过的中间坏行行号。服务端分页索引还专门测试了两次读取：恢复前只看到 A，恢复后看到 A、C。[写入器](references/reading/penguin-harness/packages/core/src/trace/writer.ts) · [恢复读取](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/src/trace/resume.ts#L156-L206) · [服务端索引断言](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/server/test/trace-line-index.test.ts#L104-L115)
3. **本插件（`35c2bac`）。** 共用的 `lines()` 解析 B 时抛错，本次文件增量回滚，因此 A 可查、C 无法入库。按上述两份契约，Penguin 来源应在恢复后读到 C，并能凭 C 自己的原始字节位置复查。诊断是否需要持久化字节范围是插件自己的设计问题。这个案例的结论限于 Penguin，已提交前缀被改写、身份不明和其他来源各有自己的验收条件。[行读取器](src/runtime/adapters/contract.ts) · [导入事务](src/runtime/store/trace.ts) · [当前回滚断言](test/foundation.test.mjs)

2026-12-01 用户已确定此场景跟随 Penguin 的恢复读取行为。实现提交 `b632c8d` 已通过两个 Node 版本的全量回归，以及宿主 Writer 恢复写入的独立对照。见[修改记录 0001](changes/0001-penguin-trace-recovery.md)。

## 其他待对照的行为

| 议题 | 当前行为与证据 | 需要定下的行为或补的证据 |
| --- | --- | --- |
| 默认能看到谁的历史 | Penguin 会读 project/agent 环境变量，也支持显式根覆盖；缺省才回退到默认 ID。Hook 从当前 trace 上推两层。自动发现首次认领要求工作区根精确匹配，已认领会话允许之后进入子目录。Claude 的 workflow JSON 能查父文件，无 `cwd` 的子 agent JSONL 本身无法据此认领。差分脚本走显式导入，不能覆盖这个遗漏。[Penguin](src/runtime/adapters/penguin.ts) · [Claude](src/runtime/adapters/claude.ts) · [项目隔离测试](test/project.test.mjs) · [差分脚本](test/compare-obelisk.mjs) | 用两个项目、一个已有归属的父会话、一个无 `cwd` 的子会话说明哪些应可见。根目录缺失、同名会话、多 Agent 和跨平台路径另需各自的归属依据。缓存一次未匹配的文件时，要允许之后补上的归属生效。 |
| 普通搜索和按引用取证 | CLI `search` 按字面短语查逻辑视图，过滤 hidden、duplicate 和 meta，没有结果上限。Skill `fts` 接受 FTS5 表达式，走物理记录，默认 20 条。Skill 文档和测试都明确允许隐藏记录命中。即使两者都用参数绑定，FTS5 表达式仍有自己的语法。Penguin 的工具名、thinking 文本和子会话指针保存在原始行，各自在全文索引里的可发现性不同。[搜索实现](src/runtime/store/trace.ts) · [原语](src/runtime/primitives.ts) · [现行断言](test/foundation.test.mjs) · [宿主样例](references/reading/penguin-harness/packages/core/test/fixtures/trace-bytes.jsonl) | 用一次 Codex 镜像、一次真实重复发言和一次 DSH 继承说明默认命中应是什么。即使改变默认过滤，也要能凭授权引用复查原文。再决定普通词、含标点的短语和高级表达式分别承诺什么。工具路径需按来源的结构化参数核对；命中一次文件调用只能证明发生过调用。[工具字段](src/runtime/adapters/tools.ts) |
| Hook、刷新与查询同时运行 | 写侧 `syncWorkspace` 配置 10 秒等待，`refresh` 写连接配置 5 秒；查询子进程、刷新前的只读探测和普通 CLI 连接没有显式 timeout。插件建库没有显式设置 WAL。`track` 的 BEGIN 在 try 外，后续异常时无条件回滚；`migrate` 依赖 finally 关闭连接。Hook 输入解析和读文件异常可直接冒出。[刷新](src/runtime/store/refresh.ts) · [CLI](src/runtime/cli.ts) · [Hook](src/runtime/hook.ts) · [查询进程](src/runtime/query.ts) | 先约定锁等待与失败时用户能看到什么，再比较事务方案。分别考察读写重叠、提交失败、重试和原始异常。WAL 伴生文件的访问应按支持版本和路径实测；把整个目录都授予查询脚本会扩大读取范围。上游将事务原子性、等待和重试分别处理。[上游事务 ADR 0006](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/docs/adr/0006-write-transaction-rollback-and-concurrency.md) |

[0002](changes/0002-sqlite-read-contention.md) 已在 a032fa5 通过独立验收。[0003](changes/0003-claude-subagent-workspace.md) 已在 0a45db6 通过工作区归属及增量冲突独立验收。

## 性能判断要怎样核实

- **没有新消息时。** 工作区查询会重新发现文件。未归属文件没有导入游标，下次还要读到足以判断归属的位置；普通 JSONL 可能在前部提前停止，压缩文件会整包解压。文件 savepoint 和清理旧诊断的 DELETE 都在判断增量前执行。每文件的实际同步写盘次数仍待观测。适合分别记录冷导入、原样再查和只追加一条时的打开文件数、读取字节、写事务与耗时。[归属读取](src/runtime/store/scope.ts) · [字节游标](src/runtime/store/delta.ts) · [导入循环](src/runtime/store/trace.ts)
- **同一会话增长时。** 带项目路径的记录会逐条执行 `orphaned.get()`。当前还有以 `project_path` 开头的索引。扫描行数、是否呈平方增长要看查询计划、数据分布和不同会话长度；“5,000 行扫描 1,250 万次”是原评审的估算。任何减少探测的方案都要保住迟到归属的回填和变更通知。[归属表、索引与回填](src/runtime/store/foundation.ts)
- **大行、大结果及旧库。** `fileProject` 在首个换行前反复复制已读字节，zstd 解压未设置应用级体积预算。CLI 高频词搜索会取回全部命中正文，展开 session 会逐条回查；DSH 视图查询会解析原始 JSON。旧库的 TEMP 语义表按连接复用，新连接会再建。可分别观测峰值内存、查询条数和数据库大小。FTS 存的是抽取的正文，原行里的图片等字段并非一概存两次，2–3 倍体积仍待测。[分段读取](src/runtime/store/sources.ts) · [证据展开](src/runtime/archive.ts) · [DSH 视图](src/runtime/dsh-seeds.ts) · [旧库语义](src/runtime/semantics.ts)

## 兼容与交付边界

插件已声明 Node `^24.14.0 || >=26.13.0`。新评价中的 Node 22 版本号不能直接用作插件支持线。本机 Node 26.13.1 用 `--permission` 启动后，`process.permission.has('net')` 返回 `false`。这项检查只涉及该版本的权限声明；查询脚本的资源预算、不同宿主和 WAL 行为各需独立验证。无 Claude 表的显式库解析 workflow 引用时会触及缺表；DSH 限定 v0–v4，通常的文件发现已先过滤文件名。两处都值得明确用户应收到的诊断。[包声明](package.json) · [查询运行器](src/runtime/run.ts) · [引用解析](src/runtime/archive.ts) · [DSH 适配器](src/runtime/adapters/dsh.ts)

上游把发现、原生身份与游标解释交给 provider，把记录交给共享持久化层。本插件独立归档原始字节，并把 CodeAct 查询放进 Penguin 的 Skill。继续比较时应使用同一输入和同一入口。Copilot、Kiro、OpenCode、Kimi Code 等属于 #91 的来源缺口；现有变更流能让下游续读，分层 Graph View、修订历史和约 38% 的读取 token 节省仍要分别交付、实测。[上游适配器契约](references/reading/obelisk/packages/core/src/providers/types.ts) · [本地适配器登记](src/runtime/adapters/index.ts) · [任务原文](references/issue/91.txt) · [评测口径](IMPLEMENTATION_PLAN.md)
