# 0012 · Graph View M1 原文到图的证据管道

输入基线 e2cff58。[Graph View 计划第 2、4、6 节](../GRAPH_VIEW_PLAN.zh.md)与 [M0 冻结样例](0011-graph-view-baseline.md)。目标是让受信任的图构建命令从一个已绑定工作区的历史库生成可检查的 graph.sqlite，并能解释截止和覆盖缺口。

## 实现与验收

- 图运行时放在 src/runtime/graph/，接入现有包的构建与管理入口。交付最小 build、refresh、status 的可执行路径；状态能读到所选工作区、原库代际、已消费水位、来源覆盖与半开时间窗的证据计数。M1 的交付到 evidence 为止。
- 将 archive_generation 并入已有可写工作区库的 archive_space。显式列名，迁移一次且可重入，保住现有数据、引用及已发布变更；复制保留代际，真正重建获得新代际。同路径同水位替换来源不能复用旧图。M0 的只读冻结库使用清单记载的整库 SHA-256 进行绑定，图构建进程只读 history，另写图。不确定所属项目时不得将记录发布到当前工作区。
- 在一个原库读快照中固定 H；分页消费到 H，按事件处理 record、session-attributed、active-segment、workflow-head。消息用 0009 的默认可见性；workflow 用精确版本引用核对来源和归属。展示证据保留来源、会话、原生稳定引用、speaker 和可用时间，不复制一份全部原文。基线至少验证稳定引用仍可从原库精确下钻、遗漏或撤下的记录不会出现在当前 evidence 中。
- 发布证据及 processed_seq 在同一图事务中完成。未知事件、失败或中断可定位，已发布结果与水位一致；重复刷新不重复发布；并发或迟来的消费者不可把水位倒退。测试在分页之间追加数据、发布前中断再重试、同路径换原库及两个工作区同名会话。用洁净重建对照同截止的增量结果。兼容 M0 以前的数据库及无图的 Stage 1 查询。
- 时间桶按计划做查询时聚合。来源无记录、未扫描/未知、已证实空、读取失败和派生滞后按实际材料区分：M0 的扫描清单是夹具证明，普通旧库或仅有单条 hook 时不能把“没有可见记录”写成“扫描完且为空”。保留当次截止；后续阶段的覆盖和证据不能泄露到早期冻结库。
- 用 M0 同一份双工作区数据，从真实 CLI 对照状态和证据，并从集成用例验证额外的来源事件。具体 DDL、参数和局部重算方式以已有消费需求为准。两个支持的 Node 版本运行针对性测试和 npm test，回填命令、提交、实测和未测范围后发给计划。通过后进入 M2 抽取。

## 执行记录（2026-12-02）

起点 `feat/graph-view@ba1e59e`。[管理 CLI](../src/runtime/graph/cli.ts) 从包的 `trace.mjs graph` 进入；build 完整重放，refresh 增量消费，status 只读。默认历史库由当前项目的 Stage 1 绑定确定，图位于同目录。覆盖观测发生在 Stage 1 已经执行的发现过程中，不再遍历一次目录。钩子仍只同步原文。

[代际迁移](../src/runtime/store/generation.ts) 在新建绑定、第一次默认工作区同步或显式 migrate 时执行，在事务内补列并生成 UUID。复制保存 UUID，重新建立绑定才生成另一代。显式共享库保持多项目模式。冻结旧库以可信清单中唯一匹配的整库 SHA-256 和 H 为身份；构建只读打开单文件快照。无绑定的冻结共享库还须指定工作区，筛除没有归属的记录，分别对待相邻或嵌套项目。

[证据消费](../src/runtime/graph/evidence.ts) 先取得图写锁，再在原库读事务中固定 H，每页最多 256 个变更。每个受影响的来源/会话只重算一次，复用 Stage 1 的默认逻辑记录及 bodyless 记录的可见性判定，保留同一文本的不同原生位置和来源给出的 speaker。session-attributed 可以没有 stable_ref。active-segment 会撤下旧代；Codex 的迟到事件会撤下镜像。同名 Claude 会话单独不足以认领 workflow，需核对当前 head 的精确版本、归属与其对应父 transcript。图中保存当前证据的 ref、来源、会话、segment、speaker 和可用时间；消息与 workflow 原文字节保存在 history。对旧 workflow 持有的精确引用仍可解析。

一轮证据替换、覆盖表与 processed_seq 同事务提交。未识别事件报告种类及 seq；投影错误同时报告会话和受阻范围的最后一条变更。重试读取上一次成功提交的水位。同代旧副本不能回退已有图水位；整库代际不符时 refresh/status 报告不匹配，显式 build 才重建。图并未改变原文 Skill 的五原语或其文件权限。

### 范围与覆盖

status 返回 processed_seq 与原库 head；覆盖变化而 H 相同也会报告派生滞后。每来源都有快照证据数，可以把“当前没有可见证据”与扫描证明分别检查。unknown 表示没有可用观测；partial 表示仅处理当前 hook 文件；unscanned-missing-root 表示缺根；read-failed 附诊断；scanned-empty 表示一次完整遍历未发现候选文件，scanned 表示遍历过候选文件。M0 旧库使用对应摘要的夹具清单。普通根遍历描述当次目录观测，不给一段历史时间内的完整性背书。没有 event_time 的记录单报 unknown_time，UTC 日、ISO 周、自然月按半开区间在查询时从 evidence 聚合。

### 可独立复验的命令

```sh
npm test
node --test test/graph-evidence.test.mjs
node eval/graph-m1/time-buckets.mjs
D=$(mktemp -d)
npm pack --pack-destination "$D"
tar xzf "$D"/penguin-harness-obelisk-*.tgz -C "$D"
tar xzf eval/graph-m0/baseline-evidence.tar.gz -C "$D" summary.json frozen
node "$D/package/trace.mjs" graph build --history "$D/frozen/10/A/history.sqlite" --manifest "$D/summary.json" --graph "$D/graph.sqlite"
node "$D/package/trace.mjs" graph status --history "$D/frozen/10/A/history.sqlite" --manifest "$D/summary.json" --graph "$D/graph.sqlite" --after 2026-10-12 --before 2026-10-20 --bucket week
```

[集成回归](../test/graph-evidence.test.mjs) 逐库核对 M0 六个冻结前缀的全部原生引用和源库运行前后摘要。三个阶段的 A 水位/证据条数均为 11、12、14；B 为 2、3、5。十月 A 的上述半开窗口在 2026-W42 有 4 条，无时间条数为 3。迁移两次、同代复制、同路径同 H 换库、历史原文逐字节下钻、外项目和未知归属均各有断言。

另从实际导入验证四类事件。并发测试在读完一页后暂停消费者，从第二个 SQLite 进程真实追加，再放行第一位和等候的另一位消费者；两次提交分别停在 302 和 303。用 SIGKILL 在 COMMIT 前终止另一轮，先前的 2 条证据与水位保持，重试后同 H 的 evidence 与洁净重建逐行相同。注入未知种类的第 304 条变更时，错误指出该序号，图仍停在 303。

### 三万条证据的时间查询实测

[测量脚本](../eval/graph-m1/time-buckets.mjs)以单 worker 顺次归档 32,000 条消息与一条无时间会话头，UTC 每 15 分钟一条。在 2026 年 2 月的半开窗口命中 2,688 条，分为 28 个日桶。Intel Core 5 210H、WSL Linux 本地临时盘；每种读法各预热一次。SQL 复用一个只读连接 100 次，CLI 启动 20 个独立进程，含绑定检查、来源计数和 JSON 输出。共享主机未控制其他负载，耗时只描述这次负载。两版查询计划均为 SEARCH evidence USING COVERING INDEX evidence_time (workspace=? AND event_time>? AND event_time<?)，分组使用临时 B-tree。

| Node | 构建 ms | 日桶 SQL p50 / p95 ms | CLI status p50 / p95 ms | history / graph 字节 |
| --- | ---: | ---: | ---: | ---: |
| v24.14.0 | 2001.9 | 1.48 / 2.52 | 1356.3 / 1886.2 | 28,164,096 / 10,829,824 |
| v26.13.1 | 3695.9 | 2.75 / 4.21 | 836.5 / 2872.4 | 28,180,480 / 10,846,208 |

### 双版本结果和未测范围

| Node | M1 针对性集成 | 全量 npm test | 解包后 CLI 构建 M0 十月 A |
| --- | ---: | ---: | --- |
| 24.14.0 | 5/5 | 45/45，零跳过 | current，H=11，unknown_time=3 |
| 26.13.1 | 5/5 | 45/45，零跳过 | current，H=11，unknown_time=3 |

打包烟测使用全量测试构建完成的文件，执行 npm pack --ignore-scripts，然后从解包位置直接调用 trace.mjs。提交只含 M1 的源码、测试、测量脚本及文档。实测覆盖 WSL 本地文件系统、SQLite WAL 并发、进程中断和只读的 M0 快照；未测原生 Windows、网络文件系统、断电或远端部署。未进行模型抽取及图问答质量评估。

## 计划侧独立验收（4b68c34），历史备份分叉后会错误报告 current

Linux 隔离构建，Node 24.14.0、26.13.1 全量 npm test 各 45/45，零跳过。另从两版 npm 包解出的 trace.mjs 构建十月 A、十一月 A、十二月 B，水位及证据数依次为 11、12、5。图 refs 与对应快照相符；十月工具失败引用逐字节还原 CRLF。重复 refresh 幂等，三份冻结原库 SHA-256 保持不变。

**阻塞用例。** 通过实际 Stage 1 默认 Skill 在当前工作区建前缀（H=2），正常关闭写者、切到 DELETE 日志后备份。追加消息 A 并同步，graph build 到 H=3。恢复关闭后的原库备份及日志前缀到相同路径，再追加另一条消息 B，通过默认 Skill 同步到 H=3。两个版本的打包 CLI 均在 graph refresh 后退出 0，报告 current、processed_seq=3、head=3。图中仍是 A，其引用已无法从当前历史解析；当前 B 的合法引用也不在图中。代际相同是恢复备份的正常行为。

已向执行回传最小反例。验收要求：核对已消费边界是否属于当前历史前缀；在分叉历史上不能误报 current 或衔接错误证据；显式重建能恢复。另验证未分叉的正常复制和 H 超过原边界的分叉输入。M1 暂不放行。

### 返修：同代恢复后的前缀校验

沿计划侧给出的操作，在未修的 4b68c34 上用真实默认 Skill 复现 H=2 → A → 恢复 → B；对当前原库 resolve(A) 已失败，旧版 status 仍成功。此次修复只改图侧。graph_state v2 在同一图事务中保存 processed_seq、对应的 SHA-256 和 evidence。在固定的原库读事务里，按 seq 升序把每个变更的 seq、kind、stable_ref、source、session、project_path 编为一行 JSON 数组，保留 null 和换行分隔。record 和 workflow 的稳定引用已绑定原始内容。status/refresh 先校验已发布边界；不匹配时退出非零并指出边界及 graph build 命令，图保持原状。正常追加沿同一个哈希状态延伸到新 H。显式 build 从零重放。旧 v1 图缺少已发布前缀的证明，只允许显式 build 升级；保留早先关于同代更低 H 的防倒退约束。Stage 1 的写入格式、归档代际与写入路径均沿用原实现。

端到端回归使用关闭写者并切到 DELETE 的数据库备份，在同一路径恢复。分别验证 H=3 的分叉、超过该边界的分叉，以及 H=4 处末条事件的所有列完全相同、但 H=3 的稳定引用不同的分叉。status 和 refresh 对两种分叉及其后续追加都拒绝；原图的所有 evidence 行和水位保持，显式 build 后只含当前分支引用，resolve(B) 逐字节一致。正常复制、复制后追加、v1 显式升级及未分叉增量均通过。

**实测开销。** 使用上节 32,001 行负载、WSL 本地临时目录及同一个 Stage 1 原库，分别给 4b68c34 和返修 CLI 建图。先预热，每个命令随后交替运行两版各 20 次，表内为墙钟 p50 / p95，单位毫秒。纯前缀项以同一只读连接单独测 20 次。共享机器存在其他负载，CLI 结果包含进程启动。两份图均为 10,850,304 字节。

| Node | 纯前缀校验 | status 修前 → 修后 | 无新增 refresh 修前 → 修后 |
| --- | --- | --- | --- |
| 24.14.0 | 105.56 / 197.92 | 199.50 / 328.74 → 337.02 / 436.24 | 183.99 / 228.86 → 279.61 / 343.65 |
| 26.13.1 | 147.47 / 177.50 | 158.79 / 308.78 → 253.73 / 470.14 | 275.76 / 374.32 → 473.94 / 581.04 |

前缀校验的读取成本随已消费变更数线性增长，即使无新增也要检查；流式读取仅保留当前事件与哈希状态，不重新读取记录原文。图状态新增一个 64 字符的十六进制摘要。测量可用 `node eval/graph-m1/time-buckets.mjs` 在两版分别复跑 status；本机配对测量脚本和原始结果另存于 `/tmp/m1-fork-rRB6EJ/new/eval/graph-m1/compare.mjs` 和同一临时根目录的 cost24.log、cost26.log。百万级变更、网络文件系统与脱离正常导入路径的底层数据篡改未测。

返修自测：两版分别执行 `node --test test/graph-evidence.test.mjs`（同一编译产物的 Linux 临时副本）及工作树中的 `npm test`（含重新构建）。Node 24.14.0、26.13.1 均为针对性 6/6、全量 46/46，零跳过。原始失败、针对性和全量日志位于上述临时根目录的 red.log、target{24,26}.log 和 full{24,26}.log。

## 计划侧独立复验通过（b03c230）

从提交隔离构建，在 Linux 用 Node 24.14.0、26.13.1 各运行 npm test，均 46/46，零跳过。两版均从单独导出的 npm 包启动 graph CLI。另建冻结正例，十月 A、十一月 A、十二月 B 的证据集合与原库引用集合逐项一致，三份 history 主文件查询前后字节相同，十月失败行可还原 CRLF，重复 refresh 结果相同。

独立反例从默认 Skill 建立 H=2 的已绑定归档并备份。在第一条分支追加 A 和公共尾行；随后在相同位置恢复同代备份，第二条分支追加等字节长度的 B 和完全相同的尾行。直接查 SQLite，确认两分支 H=4 处 ingest_changes 的所有列相等、前一条记录的 stable_ref 不同。status 与 refresh 在 H=4 均拒绝；再向第二分支追加到 H=5 后仍拒绝。四次失败都未修改已发布图文件的摘要、水位或 evidence。显式 build 后发布水位 5，A 已撤下，B 的引用逐字节还原，下一次 refresh 返回 current。

代价已实测并保留。每次热 status/refresh 线性核验已消费的变更元数据。另用 SQLite 内存表喂同一实现，32,001 条时两版纯前缀校验十次测量的中位数为 301 / 275 ms（共享 WSL 主机；不含进程启动和原文读取）。这不是每次 Skill 原文查询的成本；后续 M4/M5 需用真实图查询路径计入读时开销。
