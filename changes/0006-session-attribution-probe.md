# 0006 · 单会话导入时反复扫描已归属记录

2026-12-01，基线 a5dd7c3。用户指定[实现评审](../IMPLEMENTATION-REVIEW.zh.md)中 foundation 的孤立记录探测。本项修复每条已知归属记录都重复扫描会话前缀的成本，保留迟到归属和变更发布。

## 对照与实测

上游 Obelisk 的 Claude provider 分别保留消息 cwd 和会话数据；Penguin 宿主的 Session 从 meta 获得 workspace。本插件还负责为旧原文补归属并通知下游，所以优化需要保留自己的发布语义。[Claude provider](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/providers/claude.ts#L1118) · [Penguin Session](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/src/session.ts#L448) · [本插件 foundation](../src/runtime/store/foundation.ts)

在 Linux /mnt/c 隔离构建 a5dd7c3，Node 26.13.1、SQLite 3.54.1，通过真正的 CLI import --source claude 导入单会话，每行有相同 cwd，每档使用新库。探针用 StatementSync.stat('vmStep') 计数，仅包裹原查询，不改写 SQL。宿主机复测脚本 /mnt/c/dev/penguin/.0006-benchmark-W77KyP/run.py 可传入修改后 trace.mjs 的绝对路径。

| 行数 | 探测次数 | 累计 SQLite VM 指令 | 探测累计 ms | 导入墙钟 ms |
| ---: | ---: | ---: | ---: | ---: |
| 1000 | 1000 | 2516500 | 55 | 1152 |
| 2500 | 2500 | 15666250 | 291 | 1896 |
| 5000 | 5000 | 62582500 | 21463 | 26577 |

每档一次，耗时含本机负载和挂载盘波动。复杂度依据是指令计数和执行计划。库中已有 records_by_space(project_path,speaker,ingest_seq)，但实际用 calls(source,session,call_id) 按来源和会话定位，再逐行检查 project_path。EXPLAIN 显示 Next 循环；在这个没有历史孤行的样例中，前序记录都要排除，当行也已插入、尚未写 stable_ref。按循环可推算 5000 行探测约访问 1250 万个候选条目。此数为推算，62582500 是指令实测。

另在已导入的 5000 行数据库副本中只改索引，添加 records(source,session) WHERE project_path IS NULL AND stable_ref IS NOT NULL 后，一次空结果探测由 25012 条 VM 指令降至 13 条。此结果仅是选型依据，最终以实际导入测量为准。

## 给执行会话的 prompt

在 Linux 的 /mnt/c/dev/penguin/penguin-harness-obelisk 基于 a5dd7c3 实现 0006。优先验证上述部分索引能否消除普通导入的重复扫描，并比较其初始化/维护成本；若采用 session 状态或内存缓存，须覆盖旧库、回滚、重试及其他写者造成的状态变化。不要把 sessions.project_path 非空单独当成历史 records 已全部补齐的证明。回填的 UPDATE 也需正确处理旧库升级时尚无 stable_ref 的行。

用同口径 CLI 测量 1000/2500/5000 行的实际导入、执行计划、孤行探测调用数及实做工作量。若 SQL 或实现改变，请调整探针；原探针不再匹配所产生的零计数不能证明优化。证明每条已归属记录不再扫描此前会话前缀；区分探测开销和整体导入耗时。在有真实未归属记录的同会话案例，先归档无 cwd 前缀，另一次 import 追加带 cwd 的行，验证旧引用逐字节还原、前缀正确补归属、session-attributed 的数量及其与 record 的发布次序、重复导入水位稳定。检查独立会话及跨来源同名会话、失败回滚重试、旧库迁移。不要更改默认工作区隔离与已有证据身份。双版本跑针对性与 npm test，把变更、命令和数据回填本记录，直接回传提交。

## 2026-12-01 实现完成

**摘要**　同一会话连续导入带 cwd 的记录时，每次探测只查已经生成引用、仍缺工作区的记录。5000 行实际导入仍执行 5000 次探测，SQLite VM 指令从 62,582,500 降到 65,000。迟到的 cwd 仍能补齐此前记录，先发布一次 session-attributed，再发布本行的 record。

[生产改动](../src/runtime/store/foundation.ts)只增加如下部分索引。它随既有 foundation 初始化，在导入或显式 migrate 的事务内创建。已归属记录和刚插入、尚未生成 stable_ref 的记录都不占用索引条目。原探测 SQL、回填 UPDATE、引用生成和变更发布逻辑均沿用；UPDATE 仍覆盖该会话所有缺项目路径的行，包括旧库正在迁移、尚未生成引用的行。

```sql
CREATE INDEX IF NOT EXISTS records_pending_attribution ON records(source,session)
  WHERE project_path IS NULL AND stable_ref IS NOT NULL;
```

### 同口径真实 CLI 导入

WSL /mnt/c，Node 26.13.1。在 a5dd7c3 的隔离源码中只加入本项改动后构建。将隔离目录的 trace.mjs 绝对路径传给开项时的 run.py。每档从空库导入单个 Claude 会话，脚本核对实际新增行数。未改动原探针或被匹配的查询。

| 行数 | 探测次数，前 / 后 | SQLite VM 指令，前 → 后 | 探测累计 ms，前 → 后 | 整次导入 ms，前 → 后 |
| ---: | ---: | ---: | ---: | ---: |
| 1000 | 1000 / 1000 | 2,516,500 → 13,000 | 55.2 → 10.3 | 1152 → 1236 |
| 2500 | 2500 / 2500 | 15,666,250 → 32,500 | 291.3 → 20.5 | 1896 → 1503 |
| 5000 | 5000 / 5000 | 62,582,500 → 65,000 | 21,463.0 → 54.9 | 26,577 → 2420 |

实际执行计划从 `SEARCH records USING INDEX calls (source=? AND session=?)` 变为 `SEARCH records USING INDEX records_pending_attribution (source=? AND session=?)`。三个规模的空结果探测均固定为每次 13 条 VM 指令。导入墙钟包含启动、解析、其他索引写入、事务和挂载盘 I/O；1000 行这一档的总时间略有增加。

**索引成本。** 在 Linux 临时目录的真实 5000 行旧库副本上，单独执行同一条 DDL，首次建索引耗时 23.5 ms，15,026 条 VM 指令，库增加一个 4096 字节页。样例全部已归属，索引此时为空。重复执行耗时 0.014 ms、5 条指令，未增加页。另对相同 1000 行输入、各自的新库统计真实导入语句：插入 records 的指令由每行 81 增至 86，写回 stable_ref 等字段由 62 增至 70；这两条语句合计每行新增 13 条指令。上述成本是本夹具实测值。

### 补归属、回滚、迁移

- [回归](../test/session-attribution.test.mjs)先显式导入两条无 cwd 的 Claude 原文，保存稳定引用；同时导入另一个 Claude 会话，以及一个同 ID 的 Codex 会话。追加含 cwd 的行及一条坏行后，整个文件本次导入回滚，旧记录仍无归属，水位和事件序列保持原值。修复坏行再试，只新增一条记录。两条前缀均补到正确工作区，另两组记录仍无归属。先前保存的两条引用逐字节还原原文，包括中文与 CRLF。
- 重试成功时只新增一条 session-attributed，紧随其后是一条 record，其引用指向带 cwd 的那一行。再导入相同文件新增 0 行，水位和事件序列相同。
- 构造保留旧 records 原始字段、没有 stable_ref 等新列的数据库，依次放入无 cwd 前缀、声明 cwd 的行和无 cwd 后缀。通过 CLI migrate 两次，逐行核对引用、原文、归属及 ingest_seq，得到与同一输入冷导入完全相同的变更流：record、session-attributed、record、record。
- 另用基线真实导入的 5000 行库副本运行两次 CLI migrate，逐表核对 records、sessions、ingest_changes 和 file_offsets 的全部行与字段摘要，均与升级前一致。

在隔离构建中按两个 Node 版本分别执行：

```sh
node --test test/session-attribution.test.mjs test/foundation.test.mjs test/project.test.mjs test/penguin-tool-name.test.mjs
npm test
```

| Node | 针对性测试 | npm test（含重新构建） |
| --- | --- | --- |
| 24.14.0 | 8/8 | 35/35 |
| 26.13.1 | 8/8 | 35/35 |

两版均零跳过。性能数据来自 Node 26 的单会话、本地合成输入；未测生产库迁移时间、大量真实待补归属记录时的索引大小或多写者吞吐。

## 2026-12-01 计划侧独立验收通过（3f3be65）

在 Linux /mnt/c 从提交分别构建两个隔离副本。Node 24.14.0、26.13.1 的 npm test 各 35/35，均零跳过。

全量测试结束后同机串行运行 a5dd7c3 和 3f3be65，沿用原始 CLI import、单会话每行包含 cwd 的生成器和原 SQL 的 vmStep 探针，Node 26.13.1。新旧版本都执行每行一次探测，执行计划从 calls 变为 records_pending_attribution。

| 行数 | 探测总 VM 指令：旧 → 新 | 探测累计 ms：旧 → 新 | 完整导入 ms：旧 → 新 |
| ---: | ---: | ---: | ---: |
| 1000 | 2516500 → 13000 | 44.6 → 10.1 | 1072 → 1328 |
| 2500 | 15666250 → 32500 | 290.8 → 19.4 | 1872 → 2275 |
| 5000 | 62582500 → 65000 | 21728.6 → 47.7 | 26859 → 2416 |

三档中空探测均为每次 13 条指令，二次扫描已消除。完整导入时间每档一次，含启动、文件读写和其他索引更新；本轮两个较小规模的完整导入时间上升。

独立夹具先用旧程序归档两个会话，其中一个有两条字节完全相同的无 cwd 记录；复制归档作旧版对照。连续两次用新版 migrate 后，记录、引用与事件和原库一致。追加带 cwd 的一行及一个已换行坏行，两版均回滚；修正后重试，两版的记录和完整事件流一致。只有目标会话补齐 project_path，事件依次为 session-attributed 和 record，再次导入新增 0 条且水位保持 5。先前保存的两个不同引用均能逐字节还原原中文与 CRLF。未测生产规模混合库和多写者吞吐。
