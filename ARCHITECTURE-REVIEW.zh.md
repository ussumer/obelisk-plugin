# Issue 91 第一层架构评审与重构验收

2026-12-01，评审基线 `b6f4831`。此前 16 项测试和 Obelisk 同输入差分证明样例可用；扩展成本、项目隔离和跨层增量消费还需要独立验收。此文保留评审意见，作为后续改动的检查依据。

## 第一层的四项问题

1. Issue 列出的来源还包括 Copilot、Kiro、OpenCode、Kimi Code。当前阶段优先 Codex、Claude Code、DeepSeek Harness，加上 Penguin 原生 Trace。已有四来源判断散落在解析、语义、工具事件、会话目录、子 Agent 和摘要代码中，SQL 又重新解释原始 JSON。新增来源的目标成本是编写 adapter 并登记它。
2. CodeAct 的价值在于现场写 JS 和 SQL。厚重的 Skill 和不断增长的固定 helper 增加阅读成本，还让范围、排序、可见性规则分叉。常规入口收敛为 sql、fts、resolve、sessionWindow、toolChain，专题查询用示例表达。
3. 静态 Skill 安装本身不能解决数据接入。宿主需要确定索引位置、当前项目、默认日志发现与显式覆盖方式，并能在项目范围内自动同步。不能默认将用户全机历史暴露给每个项目。
4. hidden、meta、duplicate 是检索注解。带合法引用的原文读取应能查看控制消息、镜像和过往版本，包括按窗口读取。工具返回即使使用 user 角色，也不能被标作用户决策。

## 第二层所需的第一层契约

- 稳定紧凑的证据引用由来源命名空间、原生位置和内容身份构成。重建可复现，同一句原文在不同位置可区分。独立来源数还要考虑继承关系。
- 记录及其变更序号在同一事务提交。下游用 watermark 分页读取增量；重复导入不重复发布。迟到、改写、工作区归属变化要有可解释语义。
- 物化 session、space/project_path、git_branch、时间与 speaker。用户、助手、工具、宿主控制信息和未知来源应可区分。未知工作区不应自动归入当前项目。
- 原文读取和图写入可由不同连接或不同库承担。下游消费者自行保存图及消费进度。此轮只建设第一层，Graph View、结晶、演化关系与按时间频率更新留待后续。38% 及零负收益仍需实测。

## 工程验收

按文件发现、原生身份、归一化和游标定义 adapter 边界；共享存储与查询层不依赖新增来源的分支。普通追加使用 stat 和已提交尾部校验，半行等待下次；完整性审计另行验证全前缀。坏文件单独回滚并报告路径，健康文件仍可提交。构建、查询、发现和子进程环境须验证目标 Node 版本及平台，特别检查 RegExp.escape、import.meta.main、空环境及路径假设。保留旧证据与可核验的迁移路径。

## 实现与上游对照

| 评审关注点 | 本轮落点与复核入口 |
| --- | --- |
| 新数据源的改动范围 | [adapter 契约](src/runtime/adapters/contract.ts)与[内置登记表](src/runtime/adapters/index.ts)。[扩展测试](test/project.test.mjs)另行登记一个读 SQLite BLOB 的假来源，经通用导入器写入真实 SQLite。生产来源为 Penguin、Codex、Claude Code、DSH。 |
| 原文与说话者 | [基础表](src/runtime/store/foundation.ts)存原生 role 和推断的 speaker。工具返回可以是 user 信封、tool 说话者。只能靠正文猜测的控制消息可以保留为 unknown。稳定引用校验归档原始字节，图消费者按工作区保存引用。 |
| 可组合查询 | [五个原语](src/runtime/primitives.ts)和[安装用 Skill](skills/history-research/SKILL.md)。[跨月回放](test/query.test.mjs)从命中定位决策、整个会话及工具调用链，逐字节核验。专题 helper 已退出打包运行时，旧实现只在测试目录作回归对照。 |
| 宿主与隔离 | [宿主声明](src/index.ts)注册 Skill 和 user_prompt hook。提示到达时只同步当前 trace，查询时刷新当前工作区的原生与外部历史。项目测试同时覆盖两个工作区与未知工作区。 |
| Graph View 消费 | 同一事务发布记录和变更。项目测试用只读原文连接、单独的提案库和持久游标消费两批数据。[工作流测试](test/workflow-runs.test.mjs)验证发布新版后仍可用旧指针取回旧原文。 |
| 导入恢复 | [文件游标](src/runtime/store/delta.ts)按已提交换行更新。[基础层测试](test/foundation.test.mjs)验证坏文件回滚、健康文件继续提交、修复后重试、重复导入、隐藏注解原文和引用重建稳定性。 |

上游 Obelisk 提供更广的来源集合、文件监听能力和专题查询。这里采用独立 TypeScript 实现，把查询入口放进 Penguin 的 Skill，以 SQLite/FTS5、工作区库、稳定原文引用和消费游标支撑同一类溯源任务。差分脚本用相同三个月合成输入，比较官方 CLI 0.3.2 与本地查询得到的决策原文、失败结果、文件调用和工作流。该对照覆盖这些样例的语义，吞吐、token 开销、所有原生格式的等价性均须单独测量。参见[上游来源表](references/reading/obelisk/README.zh-CN.md)、[上游 adapter](references/reading/obelisk/packages/core/src/providers/types.ts)和[差分脚本](test/compare-obelisk.mjs)。

需求出处为[归档的 Issue #91](references/issue/91.txt)、[RAW-RAG 的原文检索实验](references/reading/raw-rag/README.md)及 Nowledge 的 [Space 内关联](references/nowledge/memory-links.txt)和[多来源结晶](references/nowledge/crystals.txt)。第二层的时间分层调度、图节点及边、独立来源判定和 A/B 指标仍是后续交付。

## 本地验收记录

- Node 24.14.0 与 26.13.1 分别构建并运行测试。隔离的 PenguinHarness 0.2.20 安装 npm tarball 中的插件到服务端和 Agent。核心的 user_prompt dispatcher 调用已安装 hook 导入 7 条 fixture，随后安装目录里的 Skill 运行工作区的 JS，沿 `call_1` 还原具体断言。
- 从已有真实索引的只读副本验证迁移与重建。三份归档原文经 adapter 重新导入空库，Claude Code 2,808 条、Codex 168 条、DSH 137 条。3,113 条记录的位置与 SHA-256 全部对齐，重复导入新增 0 条。FTS5 的 `test` 查询命中 171 条。验证过程中识别出 Claude 会话内的工作目录变化，现有项目隔离测试覆盖进入项目子目录的情形。
- 旧库副本连续迁移两次，3,113 条原文字节串摘要一致，稳定引用、记录序号分别有 3,113 个唯一值。真实个人数据及索引只用于本机验收。
