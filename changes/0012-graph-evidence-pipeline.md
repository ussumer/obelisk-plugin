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
