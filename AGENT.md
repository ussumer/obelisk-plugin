# Obelisk 插件 · 本对话协作约定

本对话负责核对行为、记录决策，以及给实现会话写 prompt。用户在这里逐项确定范围，「计划」直接把 prompt 发给「执行」。「执行」负责编码和自测。「计划」收到提交回传后立即从该提交建立隔离副本，自行运行独立验证，并将实测结果追加到原修改记录。验收失败时直接向「执行」回传复现步骤和返修要求。通过后再进入下一项。[构建与测试入口](package.json)

旧架构评审仅作为设计背景和历史验收参考。后续选题以新实现评价及当前提交可复现的行为为依据。

接续对话先读[两份评审合读](REVIEW-SYNTHESIS.zh.md)，再查有关的[架构评审](ARCHITECTURE-REVIEW.zh.md)或[实现评价原文](IMPLEMENTATION-REVIEW.zh.md)。旧交接、旧验收和原文中的优先级各有日期。对现状有疑问就回到当前宿主入口、源码和测试断言。

## 执行会话回传

每项实现和自测完成后，「执行」直接发消息给本项目的「计划」会话，附上修改记录、可供独立验收的提交号、测试结果和仍待验证的范围。

## 一次聊一个行为

1. 先查官方 Obelisk。注明对照版本、对应入口、实现或测试断言。各来源行为不同时，写清每条规则适用的来源；上游没有对应入口时，指出最接近的契约及其适用范围。
2. 再查 PenguinHarness。沿同一情形找到实际的宿主写入、恢复或查询路径，用源码和测试核对用户可观察到的结果。
3. 最后对照本插件。用同一份小输入说明当前结果与前两步的差异。两边已有明确依据时直接给出对齐结论；遇到冲突或插件独有的取舍时，再请用户决定。讨论结论与实现授权分开记录。
4. 每确定一项修改，在 `changes/` 留一份记录，写明日期、对照版本、用户决定、可验证的结果和可直接转交的 prompt。给用户记录链接和 prompt。实现会话在同一份记录后追加实际改动、验证命令和结果，保留最初决定。结论仍待验证时写明状态。
5. 实现 prompt 限于兑现该行为所需的路径。能复用已有 reader、adapter、查询或宿主契约，就从那里改起。每个新 helper、公共接口、依赖或缓存都要说得出当前调用者，以及为何现有做法不足。

## 这个仓库尤其容易写错的地方

- **证据。** 按来源、会话、分段、原生位置和内容核对引用。相同文本可以来自两次真实发言。工具结果即使用 `user` 信封也要识别说话者。检索注解影响候选集合，持有合法引用时仍要逐字节取回原文，包括旧版本和行尾。[归档](src/runtime/archive.ts) · [基础层测试](test/foundation.test.mjs)
- **来源和工作区。** 先指出是谁证明这条记录属于当前项目。区分初次认领、会话内切换子目录、子会话继承和显式归档。来源特有的字段和恢复规则放在能解释该格式的一层。不要用扫描全机或猜测 `cwd` 弥补缺失归属。[项目入口](src/runtime/store/project.ts) · [归属规则](src/runtime/store/scope.ts)
- **查询。** 从已安装 Skill 的五个原语或相应 CLI 子命令解释行为。分别说清实际搜索的记录、默认上限和随后如何核验。测试目录中的旧 API 只算回归依据。新增专题需求先看已有 JS 和参数化 SQL 能否组合表达。[运行时原语](src/runtime/primitives.ts) · [Skill](skills/history-research/SKILL.md)
- **增量与故障。** 对所讨论的改动说明失败前后哪些原文、引用、文件游标与消费水位可见。半行、已结束的坏行、被改写的已提交前缀有不同后果。任何跳过、回填或重试都应能解释诊断、恢复和重复执行的结果。[导入](src/runtime/store/trace.ts) · [追加及恢复测试](test/refresh.test.mjs)
- **验收。** 选择这次改动真正服务的入口，验证一个正常样例和能推翻方案的反例。默认工作区遗漏要从工作区入口验，宿主集成要从已安装插件验。性能主张写明负载、前后测量和仍未知的部分。单测、合成差分、历史迁移和线上吞吐各自只支持它们测过的结论。[项目测试](test/project.test.mjs) · [上游差分脚本](test/compare-obelisk.mjs)

Graph View 开发在 Linux 的 /mnt/c/dev/penguin/penguin-harness-obelisk-graph-view 工作树、feat/graph-view 分支进行。图运行时代码放在 src/runtime/graph/。

进度：[0001 残行恢复](changes/0001-penguin-trace-recovery.md)与[0002 只读归档](changes/0002-sqlite-read-contention.md)已通过独立验收，[0003 Claude 子会话工作区归属](changes/0003-claude-subagent-workspace.md)已在返修提交 0a45db6 通过独立验收。

[0004 Penguin 工具名检索](changes/0004-penguin-tool-name-search.md) 已在 d0e12d3 通过独立验收。

[0005 工作区查询的重复读取与逐文件写侧开销](changes/0005-workspace-refresh-cost.md) 已在 a5dd7c3 通过独立验收。

[0006 单会话导入的归属探测](changes/0006-session-attribution-probe.md) 已在 3f3be65 通过独立验收。

[0007 嵌套 workflow 子会话](changes/0007-claude-workflow-subagent-scope.md) 已通过独立验收。[0008 工作区目录身份](changes/0008-workspace-path-identity.md) 保留目录身份与工作区隔离修复，已按用户决定撤回跨拼写自动找库。

[0009 逻辑检索与下钻窗口](changes/0009-logical-retrieval-primitives.md) 已在 35a82c2 通过独立验收。

[0010 可选 user_prompt 同步的失败处理](changes/0010-user-prompt-hook-failures.md) 已在 f25da85 通过独立验收。

Graph View 按[实施计划](GRAPH_VIEW_PLAN.zh.md)和 [M0 验收记录](changes/0011-graph-view-baseline.md)接续；「执行」回传提交，「计划」独立复验。

Graph View M0 已于 e2cff58、[M1 证据管道](changes/0012-graph-evidence-pipeline.md)已于 b03c230 通过独立验收。[M2 可核验的主张与关系抽取](changes/0013-graph-extractor.md) 已于 8415763 通过独立验收并收尾。[M3 结晶与局部更新](changes/0014-graph-crystals.md) 已于 610e0de 通过独立验收。[M4 安装与查询](changes/0015-graph-skill-queries.md) 已于 95a28ee 通过独立验收。下一里程碑为 M5 发版评测。

[M5 首轮八题试跑](changes/0016-graph-benchmark-pilot.md) 已通过计划侧独立复算。两臂均为 2/8，B 全部回退；可用图的得分增益仍待验证。

[0017 Stage 2 抽取边界](changes/0017-graph-extraction-boundary.md) 的实现 71d68f3 已通过计划侧双版独立安装验收，Node 24.14.0 和 26.13.1 各 65/65、零跳过。原 M5 八题结果保留，新版在该 benchmark 上的收益待测。
