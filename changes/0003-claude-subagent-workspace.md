# 0003 · 默认工作区查询遗漏无 cwd 的 Claude 子会话

2026-12-01 开项。基线 `a032fa5`。从 Linux 在 `/mnt/c/dev/penguin/penguin-harness-obelisk` 工作。

## 对照与基线

官方 Obelisk 按 Claude 的项目和会话目录定位所属主 transcript，区分仅祖先目录恰好叫 subagents 的情况。上游的孤立子文件索引不能单独证明本插件的工作区归属。[Claude provider](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/providers/claude.ts#L1311-L1324) · [上游测试](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/tests/claude-orphan-session.test.mjs)

Penguin 原生 Session 从 meta 获取 workspace，Writer 按日期、会话 ID、分段编号写入。Claude 子目录语义归 Claude adapter 处理。[Session](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/src/session.ts#L448) · [Writer](../references/reading/penguin-harness/packages/core/src/trace/writer.ts)

本插件的 [Claude adapter](../src/runtime/adapters/claude.ts) 已为 workflow JSON 查找父文件。无 cwd 的子 JSONL 在[工作区首次导入](../src/runtime/store/trace.ts)时被跳过。计划会话用两个来源项目，各放 same.jsonl 和 same/subagents/agent-one.jsonl，父记录分别声明工作区 A、B，子记录均无 cwd。在 Node 24.14.0 和 26.13.1 从默认 Skill 查询 parenta、parentb、childa、childb，A 均返回 [1,0,0,0]，B 均返回 [0,1,0,0]。

## 给执行会话的 prompt

让标准布局中的 Claude 子记录在父文件已明确归属当前工作区时可查。复用现有 adapter 和导入入口。保留子记录自身有明确归属时的行为、子会话身份、工作区隔离和原始字节引用。

通过默认 Skill 验证同名跨项目样例分别得到 [1,0,1,0]、[0,1,0,1]，用返回的引用逐字节取回含 CRLF 的原文。覆盖父文件晚到后的补收、重复刷新稳定、父子归属冲突、父文件属于别的项目、祖先目录恰名 subagents 等反例。检查既有 workflow 和显式导入回归。用 Node 24.14.0、26.13.1 运行针对性测试及 npm test，把实际改动、命令、结果与未验证项追加到本记录。

## 2026-12-01 实现完成

**摘要**　从工作区运行默认 Skill 查询时，Claude 子文件即使没有 cwd，只要同一来源项目目录内对应的父 transcript 已成功归档到当前工作区，就能查到子记录。父文件晚到时，下一次查询会补收子记录。子记录带有冲突的 cwd 时，该子文件本次导入回滚。没有父文件但自身能证明归属的子文件仍可导入。

Claude adapter 只从以 `<session>/subagents/agent-*.jsonl` 结尾的分段推导相邻的 `<session>.jsonl`。工作区导入按来源根、来源和完整父分段检查已提交的文件游标及导入错误。首次认领子文件时继承已核实的工作区，把归属写入现有记录和会话投影。子记录仍使用原来的会话 ID、分段、字节位置和内容摘要生成引用。[Claude adapter](../src/runtime/adapters/claude.ts) · [工作区导入](../src/runtime/store/trace.ts)

[默认 Skill 回归](../test/claude-workspace.test.mjs) 分别以两个临时工作目录为 cwd，运行构建后的 `skills/history-research/scripts/query.mjs`。两份父文件均为 same.jsonl，两份子文件均为 same/subagents/agent-one.jsonl。

| 场景 | 实测结果 |
| --- | --- |
| A 的父文件晚到，B 的父文件已就绪 | A 首查四词均无命中，B 得到 [0,1,0,1]。补齐父文件后，A 得到 [1,0,1,0]，B 的结果和水位保持原值。 |
| 子身份、引用和幂等性 | 两处子会话均为 same/agent-one，各自归属本工作区。按 FTS 返回的引用运行 resolve，与各自含中文和 CRLF 的原始 Buffer 逐字节相同。重复查询的引用、命中和水位全部相同。 |
| 父在 B、子显式指向 A | A、B 均查不到冲突子记录。父文件自身混入两个工作区时，该父文件回滚，无 cwd 的子记录在两处均不可见。 |
| 非标准目录与独立子文件 | 即使放入两个属于 A 的诱饵父文件，只有祖先名为 subagents 的无 cwd 记录仍不可见。缺少父文件、但子文件显式声明 A 的记录仅在 A 可见。 |

工作目录为 Linux 下的 `/mnt/c/dev/penguin/penguin-harness-obelisk`，查询夹具、数据库和只读权限测试目录由用例建在 Linux 临时目录。迁移副本的 npm 命令链接缺失，使用 `npm rebuild --offline --ignore-scripts --no-audit --no-fund` 恢复本地依赖入口。每个版本从该仓库运行：

```sh
npm test
node --test test/claude-workspace.test.mjs test/project.test.mjs test/workflow-runs.test.mjs test/sources.test.mjs test/subagents.test.mjs
```

| Node | 针对性测试 | npm test（含重新构建） |
| --- | --- | --- |
| 24.14.0 | 7/7 | 30/30 |
| 26.13.1 | 7/7 | 30/30 |

两版均零跳过。针对性测试包括既有 Claude workflow、显式归档与跨来源子会话回归。未实测 Windows 原生 Node、生产规模的 Claude 历史库或非标准布局的归属继承。此次自测供计划会话独立验收。

## 2026-12-01 计划侧独立验收，95585db 待返修

在 /mnt/c/dev/penguin/penguin-harness-obelisk 下从 git archive 95585db 分别建立隔离副本。Node 24.14.0、26.13.1 各运行 npm test，均 30/30，零跳过。另写独立夹具走默认 Skill：无 cwd 的子文件先到，父文件确认同属 A 后可以查到；再次追加的中文和 CRLF 能按引用逐字节取回，重复查询结果与水位稳定，B 看不到 A 的记录。

**增量反例。** 将 other/subagents/agent-two.jsonl 的第一行 selfowned 写为 sessionId=other、cwd=A。在缺少父文件时由 A 刷新并成功认领。随后补上 other.jsonl，父记录 sessionId=other、cwd=B，再向原子文件追加没有 cwd 的 afterconflict。从 A 的默认 Skill 查询，两个版本上均能命中新行并完整还原其字节；从空索引对相同输入查询 A 却没有该命中。B 只命中父记录。当前工作区导入仅在子文件没有游标时检查父文件，已建游标绕过了后来出现的归属冲突。

**返修要求已直发执行。** 当新增父记录表明归属冲突时，停止向 A 发布冲突后追加的字节；保留此前合法引用，验证重复刷新时冲突部分的游标及发布水位稳定，并复测正常追加。等待新提交回传后重新独立验收。

## 2026-12-01 增量归属返修

**摘要**　子文件先凭自身的 cwd 归档到 A，父文件随后声明属于 B 时，A 的下一次刷新会停在最后一次合法归档的位置。旧引用仍能还原原文。父子均属于 A 时，新字节仍可正常归档。

[工作区导入](../src/runtime/store/trace.ts)现对已有游标的子文件同样核对父归属。发现冲突会在读取增量、写记录和更新游标之前结束该文件的处理。首次认领仍检查子文件自身的工作区或已核实的父文件。

[增量回归](../test/claude-workspace.test.mjs)从两个真实工作目录运行默认 Skill。在父文件出现前保存 A 中首行的引用和游标，再补入属于 B 的父文件及无 cwd 的子文件后缀。返修前，新增用例在 95585db 的 Node 26.13.1 上复现：冷建 A 索引对后缀零命中，热索引命中一次，子文件游标从 119 推进到 194 字节，消费水位从 1 升到 2。

修复后，A 的热索引与冷索引均查不到冲突后缀。热索引连续刷新两次，子文件游标和消费水位与父文件出现前相同。用当时保存的引用仍可逐字节还原含中文和 CRLF 的首行。B 的重复查询同样看不到后缀，也没有为该子文件创建游标。另一个父子同属 A 的子文件正常追加后，新引用能还原原始字节，消费水位随新记录推进，冲突文件的游标保持原值。

在仓库根目录按两个 Node 版本分别执行：

```sh
npm test
node --test test/claude-workspace.test.mjs test/project.test.mjs test/workflow-runs.test.mjs test/sources.test.mjs test/subagents.test.mjs
```

| Node | 针对性测试 | 全量 npm test（含重新构建） |
| --- | --- | --- |
| 24.14.0 | 8/8 | 31/31 |
| 26.13.1 | 8/8 | 31/31 |

两版均零跳过。自测覆盖本次刷新阻止新字节发布；旧版本已误收的后缀未做历史清理。未实测原生 Windows 和生产规模的日志。等待独立复验。

## 2026-12-01 计划侧独立复验通过（0a45db6）

在 Linux 的 /mnt/c/dev/penguin/penguin-harness-obelisk 下从 git archive 0a45db6 建立两个隔离副本，分别用 Node 24.14.0、26.13.1 执行 npm test，各 31/31，零跳过。

另建独立的 A、B 工作区，从默认 Skill 入口复跑上轮反例。子文件先凭 cwd=A 归档，保存首行引用；随后写入 cwd=B 的父文件并给子文件追加无 cwd 的新行。两版上，A 的已有索引连续刷新两次均查不到新行，子文件游标停在第 183 字节，变更水位保持 1。先前保存的引用每次都能逐字节还原首行中文和 CRLF。对同一输入新建 A 索引也查不到新行；B 能查到父记录，未收录冲突子文件。

同一 A 工作区另建无冲突的父子文件。正常追加可被检索并逐字节还原，水位从 3 升至 4，再刷新保持稳定。0003 验收通过。覆盖本次修复后的导入与增量发布；既有索引中由旧版误收的数据未作迁移或追溯清理。
