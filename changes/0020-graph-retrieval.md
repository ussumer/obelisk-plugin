# 0020 · Graph View 多跳检索与条件更新

2026-12-12。用户要求根据 9 道退步题查原因、迭代检索、独立复测并分阶段提交。基线 `7df644c`，首轮[验收](0019-graph-quality-acceptance.md) `4e944d0`，[诊断和复测口径](../eval/graph-m5/quality-retest/diagnosis.zh.md) `c1ac63c`。

## 依据与反例

[Obelisk ae94d182](../references/reading/obelisk/) 以原始记录为取证终点，[PenguinHarness ed6ea3c](../references/reading/penguin-harness/) 的消息时间、会话内原生位置与插件安装契约见 [0018](0018-graph-view-design-and-iteration.md)。二者没有指定插件的路径评分。依据 [#91](../references/issue/91.txt) 和[知识图谱的关联导航](../references/nowledge/knowledge-graph.txt)，保留原文核验，图提供候选。无须新增原语、改库、重新建图或重跑抽取模型。

若一件交付物经码头、航线找到最终站点，第二跳的航线名在原句出现却没有单独的提及，仍要能找到站点前后两版记录。若用户只报告换了引擎，还要能从打包命令经驱动找到更新。已有时间顺序和同名线索不足以声称条件成立。不得将开发集答案或事实编号用于查找和排序。

## 可直接转交的实现及复验 prompt

> 在 7df644c 随包的 research.mjs 中，保留无图对照、原文前缀与冲突回退。允许跨越词面不相交的中间陈述，补查完整主体名称，保留新旧版本，限制深度和宽度，截断后恢复预算。沿依赖的主题寻找后续用户声明。用安装包验证多跳、同名片段、循环、过多候选和二级条件；在相同原库和图库上盲答同一批 134 对题，报告每个退步、修复和成本。

## 实现和反证

- [安装示例](../skills/history-research/examples/research.mjs) 使用原有 `graphSql`、`searchGraph`、`fts` 和 `resolve`。只读查询，增量摄取、消费水位、提案及结晶均无改动。调用失败不会影响已发布库。缺图和滞后仍回原文。
- [设计第 8 节](../GRAPH_VIEW_DESIGN.zh.md#query) 记载了边界、排序、词面补查和条件追踪。先尝试 16 个引用，回退过多使 MAB 仅节省 33.45%。扩至 24 个引用后，可额外探测一跳以区别未完成路径和循环。用有限候选驱动原有索引查询。在 BEAM 图用 SQLite 查询计划核验，指针汇总不再全表扫描主张和支撑。
- 在真实 Penguin 原始记录上运行[受控提案的安装查询测试](../test/graph-queries.test.mjs)，三组新反例在旧包全部失败。新实现开发验证 3/3 通过。固定历史的开发回放已恢复九题的全部引用，且原 A 70 题、原 B 72 题正确回答所报事实均在候选入包正文中。检索核查不能替代独立复测。

## 从提交独立复验

对 `20e259b` 分别以 Node 24.14.0 和 26.13.1 从 `git archive` 建立干净副本，运行 `npm ci`、`npm pack`、`node eval/graph-m0/install.mjs` 后将 `M4_INSTALLED_RUNNER` 指向新安装的脚本，执行 `npm test`。各 77 通过，0 失败，1 个大小写别名用例在 ext4 跳过。两版本各复制打包产物到 NTFS 运行 `node --test test/workspace-path-identity.test.mjs`，各 2/2，通过用例去重后每版本 78 项。两份包 SHA-256 同为 `223deadf326cf90b72827b6659c556b43ae3b8f2b12f5060b59e3a6c7ba95dac`。

两套安装各自生成 268 份输入与 8 份检索清单，逐字节一致。14 题分别从 `--snapshot` 读回，各阶段原文、引用和上下文匹配。`7df644c` 的 134 份对照输入、引用、调用及成本与此次完全一致。9 链的[现场消融](../eval/graph-m5/quality-retest/ablation.json)中，老版只放宽深度恢复 1 链，只取消关键词硬过滤恢复 0 链，合用恢复 2 链。新版关闭字面主体补查时仍是 2 链，开启后 9 链齐全。
