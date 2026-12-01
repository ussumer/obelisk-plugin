# 0004 · 从工具名找到 Penguin 的实际调用

2026-12-01，基线 0a45db6。来源为[实现评价「字段漏采」](../IMPLEMENTATION-REVIEW.zh.md)。本项聚焦实际调用名称的全文检索。

**对照。** 固定版官方 Obelisk 的 Codex provider 把工具名存为调用的结构化字段，可用来识别工具；这只支持工具名称属于调用记录，并不规定本插件的全文索引策略。[上游实现](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/providers/codex.ts#L1900-L1907) 。Penguin 的[宿主样例](../references/reading/penguin-harness/packages/core/test/fixtures/trace-bytes.jsonl)中，工具清单声明 exec_command，另一条 tool_call 用它运行 ls，随后有同一 call_1 的审批和结果。插件已解析结构化工具名，但正文投影只收录字符串 text/output/arguments。[Penguin adapter](../src/runtime/adapters/penguin.ts)

**复现。** Linux 隔离构建上述提交，普通 import 导入整份宿主样例，两版 Node（24.14.0、26.13.1）各新增 26 条。Skill 的 fts('"exec_command"') 与 CLI search exec_command 都返回零条；fts('ls') 有一条。toolChain 按 call_1 已能取回调用、审批和结果，说明调用已归档。

## 给执行会话的 prompt

在 Linux 的 /mnt/c/dev/penguin/penguin-harness-obelisk 实现 0004。从真实 CLI search 与 Skill fts 检索官方样例中的 exec_command，两者都应命中 call_1 的实际调用；工具清单、审批和返回值各自保留其语义。验证命中引用逐字节还原原始调用，参数 ls 仍能检索，按调用 ID 仍能找到完整链。沿用两个入口已有的短语、表达式与可见性规则。此次限 Penguin tool_call 的名称。

验证冷导入和已有可写索引：已有游标即使没有新 trace 也应有清楚的升级路径；分别检查升级前保存的引用、重复执行、变更水位和只读冻结归档的既有读取能力。选择最小的已有入口实现升级并在记录中说明触发条件。用两版 Node 运行针对性回归及 npm test，回填实改、命令、结果、范围后直接回传提交号。

## 2026-12-01 实现完成

**摘要**　新导入的 Penguin `tool_call` 将工具名和参数一起写入全文索引。对宿主样例搜索 `exec_command` 会命中实际运行 `ls` 的 `call_1`。已有可写数据库运行一次 `node trace.mjs migrate DATABASE` 即可补齐旧调用的索引，即使日志没有追加或原始文件已移走，也可升级。

[Penguin adapter](../src/runtime/adapters/penguin.ts)只在 payload.type 为 tool_call 时将 name 放入正文。[迁移入口](../src/runtime/cli.ts)在现有写事务内从库中的原始字节重新计算 Penguin 调用正文，仅写入有差异的全文记录。旧调用仅有名称、没有可索引参数时，同时补建全文记录和 CLI 检索需要的可见性条目。[补建逻辑](../src/runtime/store/trace.ts)

[入口回归](../test/penguin-tool-name.test.mjs)通过 CLI 和构建后的 Skill 查询脚本读取指定数据库，逐项核对：

| 情形 | 观察到的结果 |
| --- | --- |
| 冷导入官方 trace-bytes.jsonl | 导入 26 条。CLI search exec_command 和 Skill 的 FTS 短语查询各命中 1 条。按 CLI 定位及 Skill 引用分别取回的字节均等于官方样例中 call_1 的调用行。参数 ls 指向同一条记录。 |
| 工具声明、审批与输出 | 按名称搜索只返回实际调用。按调用 ID 查询仍依次返回 tool_call、approval_decision、tool_call_output。 |
| 带既有游标的旧库 | 使用基线 0a45db6 的程序先创建旧库并保存引用和水位。对副本连续两次执行 migrate，名称命中从 0 变为 1，原文、原引用和变更水位均与升级前相同。 |
| 没有新增日志，以及只有名称的调用 | 自动回归还原了旧版的两种索引状态：仅索引参数，以及没有全文记录。重复 import 报告新增 0 条。移走源文件后迁移，两种调用均可由 CLI 和 Skill 搜到。再次迁移后命中、引用、游标和水位相同。 |
| 只读旧归档 | 在 0555 目录中读取 0444 的旧库副本，仍可按参数搜索和按旧引用取回原文。读取前后主文件字节相同，目录中只有主文件。只读访问保留旧索引的词汇；需要工具名检索时，可对可写副本执行 migrate。 |

两个版本从 Linux 的仓库根目录执行：

```sh
node --test test/penguin-tool-name.test.mjs test/trace.test.mjs test/retrieval.test.mjs test/sqlite-contention.test.mjs
npm test
```

| Node | 针对性测试 | 全量 npm test（含重新构建） |
| --- | --- | --- |
| 24.14.0 | 12/12 | 32/32 |
| 26.13.1 | 12/12 | 32/32 |

两版均零跳过。验证覆盖 Linux 本地数据库、官方样例和补充的仅名称调用；大型归档迁移耗时和 Windows 原生环境尚未实测。

## 2026-12-01 计划侧独立验收通过（d0e12d3）

在 Linux 的 /mnt/c/dev/penguin/penguin-harness-obelisk 下从提交建立隔离副本，Node 24.14.0、26.13.1 各自执行 npm test，均 32/32，零跳过，含只读冻结归档回归。

另用独立脚本从 CLI 和 Skill 查询导入的 26 条宿主样例。两个版本上按 exec_command 均只找到 call_1 调用，按参数 ls 得到同一引用；CLI 定位和 Skill 引用都可还原与输入相同的字节，调用链按序保有调用、审批、输出。

用 0a45db6 实际建旧库，再向样例追加两行字节相同、只有工具名且没有参数的调用（含中文及 CRLF）。移走输入文件，用返修版对旧库执行两次 migrate，每次均与直接冷导入的查询快照一致。两个相同调用保持各自的稳定引用，各能逐字节还原。原调用升级前保存的引用仍然有效，文件游标保持 4388，变更水位保持 28。未测生产规模归档的迁移耗时及原生 Windows。
