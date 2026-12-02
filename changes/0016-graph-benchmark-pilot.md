# 0016 · M5 外部 benchmark 配对试跑

代码基线 d1f85b5。本轮回答“图在外部 benchmark 上是否有可测收益”。采用 M0 已登记的 MemoryAgentBench Conflict Resolution 多跳 6k 来源 factconsolidation_mh_6k，完整导入编号 0 至 454 的 455 条事实，一条事实一个完整单位。固定取 no1 至 no8 共八题，排除 M0 评分器冒烟用过的 no0。数据与版本从 eval/graph-m0/registration.json 核对。该小样本单列，不代表整个 M5 门禁。

- 同一份冻结历史，A 使用已安装的 Stage 1 原语，B 使用同一套原语并可调用已安装图查询、回退原文。用真实生产抽取器建图。保留原始编号、顺序、话语归属和引用；问题、答案及评分信息均不进入建图。
- 用同一 dsflash reader、温度、输出上限、问题、证据预算和检索轮数。开跑前锁定检索策略。若使用固定策略则报告策略与局限，若由模型选择工具则报告真实轨迹。阶段 5,000-token Control 口径沿用计划，披露检索超预算及最后上下文裁切。单轮试跑，失败和拒答照录。禁止用这八题调提示或改产品后重抽成绩。
- 使用公开来源的官方 factconsolidation 评分器，记录每题答案、得分以及 A 对 B 错/B 对 A 错。记录返回证据、最终上下文、工具/模型调用、图是否提供可用线索及回退、建图时间与用量。复验引用与冻结前后摘要。若默认产品无法在正常路径建成图，保留该结果；附带诊断与已完成的原文分数分开。

## 实际结果

同一公开来源、八道未用于冒烟测试的问题，A 和 B 的官方 substring_exact_match 均为 2/8（25%），配对差 0 个百分点。两组共同答对 no1 和 no6，各自单独答对 0 题。B 八次从安装入口打开图，均返回 extraction_unavailable，使用与 A 逐字相同的最终上下文。此次测到了建图失败时的回退质量与成本；可用图的得分增益仍未知。

| 题 | 官方答案 | A | B | 每组读入 reader 的事实数 | A/B 主分 |
|---|---|---|---|---:|---|
| no1 | Rodez | Rodez | Rodez | 3 | 1/1 |
| no2 | Italy | UNKNOWN | UNKNOWN | 48 | 0/0 |
| no3 | Russellville | UNKNOWN | UNKNOWN | 53 | 0/0 |
| no4 | rugby | American football | American football | 40 | 0/0 |
| no5 | Baldwin Wallace University | University of Bucharest | University of Bucharest | 33 | 0/0 |
| no6 | France | France | France | 57 | 1/1 |
| no7 | Oceania | Europe | Asia | 61 | 0/0 |
| no8 | North America | Europe | Europe | 67 | 0/0 |

no1 的两份上下文均含第 175 条婚姻关系、第 125 条旧死亡地点 Kyiv 和第 450 条更新 Rodez，两次回答均采用了更新。no7 的两份上下文也都含完整两跳：第 366 条将 Thomas Arne 的出生地从第 342 条的 London 更新为 Bengaluru，第 234 条将 Bengaluru 所属洲从第 4 条的 Asia 更新为 Oceania。两次回答均错，即使在相同上下文、温度 0 下也给出了不同答案。这一题可排除关键证据未送达；模型内部选错的原因无法从回执确定。

## 执行与计量

- 协议和固定两轮检索代码在首次模型调用前提交为 47cffdd。按官方 README 的 Conflict Resolution 指定指标，在查询、作答与计分前以 0a9d69d 更正主指标。两臂各用同一个 dsflash 独立读取一次，按 no1 至 no8、每题先 A 后 B。工具选择使用固定程序。严格 EM 两组均为 25%，平均 F1 均为 29.17%；UNKNOWN 和其他错误均保留在分母。
- 完整导入编号 0 至 454 的公开原文。每条一个原生记录，来源角色归为 unknown，时间只编码原顺序。Stage 1 入库 0.289 秒，M1 建图 0.101 秒，水位 456（含一条元数据）。运行环境为 Node 26.13.1、已安装的 Penguin 0.2.20 Skill；95a28ee 到本轮基线的 src 和 skills 无差异。
- 生产 M2 抽取耗时 169.465 秒，发出 57 次请求，已送达 369 个不同事实。第 57 个响应 HTTP 200、正常停止，但在 dependencies 中放入 contradicts 边。生产校验器在组别校验处报 Invalid edge endpoint types or group。先前 56 个成功缓存保留，最终发布的主张与关系均为 0。按登记在此停止，所有 455 条原文仍可检索。抽取输入/输出分别为 162,439/36,165 tokens，共 198,604。
- A/B 各 8 次 reader 请求，全部返回；各用输入 5,385、输出 16 tokens。含建图在内总计 73 次调用、209,406 tokens。reader 回执耗时相加分别为 6.545 秒和 6.081 秒，检索子进程耗时相加分别为 1.058 秒和 1.616 秒。
- 每组共 378 次原语调用，返回内容累计 221,683 字节、71,562 tokens。每组 7/8 题的原语返回总量超过 5,000 tokens。每组最终送入 reader 的事实累计 21,824 字节、4,734 tokens，各题都在 5,000 上限内，无裁切。逐题原语、返回原文、选入的编号、请求体与响应均保存在证据包。本次未测由 Agent 动态选择工具，也未扩展到其他来源或整个 M5。

## 离线复算

eval/graph-m5/mab-pilot 下的 results.json 保存逐题原始预测、金标、所有官方指标与资源用量。evidence.tar.gz 的 SHA256 为 662768776592e59b512240c62ce6832a282d2a4f9938ff953fba45fa68acc965，含原生 trace、455 项编号与 stable_ref 的映射、冻结数据库、构建记录、各题工具轨迹和全部模型请求/响应。SHA 和 parquet 版本由 M0 registration.json 锁定。

在仓库根目录，RUNNER 指向已安装的 history-research/scripts/query.mjs，PYTHON 指向装有 M0 评分依赖的 Python 3.11。PILOT_DATA 默认为 /mnt/c/dev/penguin/benchmarks/memory。以下三项均已从解包到新目录的档案运行通过，模型调用为零。

~~~sh
p=eval/graph-m5/mab-pilot
work=$(mktemp -d)
tar -xzf "$p/evidence.tar.gz" -C "$work"
"$PYTHON" "$p/score.py" "$work" "$p/results.json"
node "$p/replay.mjs" "$work" "$RUNNER"
"$PYTHON" "$p/replay_retrieval.py" "$work" "$RUNNER"
~~~

score 验证两个冻结库、原文与引用、请求、预测和官方分数；replay 从空图重放 57 次保存的响应，复现校验失败和发布表；replay_retrieval 从安装入口重做全部 16 条检索轨迹并比较 reader 输入。原始联网运行依次使用 build.py、collect.py、read.py，各自在全新运行目录执行一次；collect 和 score 均无需凭证。

## 计划侧独立复验 · 8c6709b

从提交解包回执，使用固定版本的官方 parquet 和 scorer 独立逐题复算。两组各答对 no1、no6，其余六题均错，主指标均为 2/8。再从已安装的 M4 Skill 离线重放 57 次建图响应与 16 份检索轨迹，逐一核对引用、冻结库摘要和 reader 请求。B 的八份输入均与对应的 A 输入逐字相同；两组累计原语返回各 71,562 tokens，最终证据各 4,734 tokens。5,000-token Control 限制施加于每题最终 reader 证据；两组均有七题的中间原语累计返回超过 5,000。

另将前 56 个原始响应逐包送回同一生产校验器：可暂存 363 条主张与 715 个提及，模型共提议 54 条关系（46 条 contradicts、6 条 depends_on、2 条 same_topic），通过关系校验的为 0。第 57 个包把 contradicts 放入 dependencies 而中止；数据库没有发布本轮图。no2 的 reader 取到事实 417，却漏掉与它相连的事实 389，两臂都回答 UNKNOWN。这是可定位的第二跳检索缺口，尚无已发布图证明能补上。

本次外部试跑完成。结果适用于一个来源和八个预先固定的问题；当前默认路线增加建图成本，八题中图提供证据的次数为零。M5 全量发版门禁仍待验证。
