# 0015 · Graph View M4 安装与查询

开项基线为 feat/graph-view 的 5949fa2。交付范围沿用[实施计划第 5、6 节](../GRAPH_VIEW_PLAN.zh.md)。用户应能在已安装的 history-research Skill 中先获得简短概览，再按需要查到支撑结论的原文。

## 实现与独立验收

1. 实现 graphOverview、claimHistory、linkedMemories、drillDown 和参数化只读 graphSql。概览呈现有效确认结晶、争议、主题计数、覆盖缺口和水位。版本、关系理由和逐跳引用可追溯。方向、类型、跳数、指定终点、稳定分页及截断标记按计划工作，消息与精确 workflow 引用均能还原。
2. 沿用 Stage 1 原语。宿主从可信绑定选择图，固定两库读取快照，先检查工作区、归档代际、水位和截止，再运行查询脚本。图缺失、不兼容或无法对齐时说明回退原因；滞后时显示实际水位与原文查验路径。覆盖活跃 WAL、只读归档和 M3 冻结对。冻结查询保留阶段摘要，原文回退也遵守相同截止。查询与图 SQL 延续现有只读权限。
3. 在实际 npm 包安装到独立 Penguin 0.2.20 Agent State 后运行 Skill 随附的可执行示例。分别在 Node 24、26 验证从概览选择主题、查修订、沿有向依赖找到受影响项、取所需引用并逐字节还原原文。用同名外项目和未来阶段证据作负对照。另从安装入口验证缺图和不兼容两种原文回退。
4. 从 M0 已登记的问题中选同一题、工作区和截止对照 A 组。保留实际返回并分开计算概览、关系查询、下钻与原文回退的字节、token 和调用次数，沿用 M0 的计数口径。报告单题实测；发版评测沿用 M5 分工。

执行直接回传提交、安装复跑命令及已知边界；计划侧从提交隔离安装、独立复验后回填结论。

## 执行侧实现

起点 4570b7e。实现之前在 9c3ddfd 登记了 M0 的 downstream 题、工作区 A、阶段 11、A 组第 1 次运行、完整查询步骤和计数口径。[预登记](../eval/graph-m4/registration.json)

**安装入口与权限。** query.mjs --graph SCRIPT 从当前工作区同步 Stage 1，只选择绑定原库的同目录 graph.sqlite；--graph DATABASE SCRIPT 只读打开指定归档，不刷新其跟踪根。--snapshot DIR SCRIPT 使用 M3 配对阶段并跳过同步。原有调用方式保留五原语接口。运行器先开启只读事务并固定读取视图，在加载调用者脚本前验证工作区、代际、M1 与 M2 的有序前缀、水位、图模式和冻结配方，在两个连接分别设置 SQL authorizer。两库各自有确定的快照；如果并发写入使水位无法对齐，返回相应的滞后或回退状态，不将两个头部假作同一时点。

只有显式申请图时才增加单个图文件的读取权限。不接受以 --graph 指定任意图路径。存在但校验失败的图在加载查询脚本之前退出验证进程；原文回退重新启动无图文件授权的工作进程。图 SQL 与原库 SQL 都拒绝修改和 ATTACH。冻结原库须通过绑定、摘要、H 和变更前缀验证，原库不可信时停止；仅图库不合格时仍可回退到经过验证的同阶段原库。脚本可取得阶段、两库摘要和原文查验水位，冻结摘要在返回结果前再核对。共享或含未归属记录的归档不作为隔离阶段向原始 SQL 暴露。[宿主路径与权限](../src/runtime/query.ts) · [只读工作进程](../src/runtime/run.ts) · [绑定校验](../src/runtime/graph/query-binding.ts)

**图原语。** 概览按主题计数，只列当前有效确认，展示有明确挑战或冲突边的争议、缺根和已扫描为空的来源。修订历史按事件时间与 ID 排序，保留 authority、立场、条件、关系方向和理由。关系导航按入向、出向或双向进行有界广度优先搜索，可指定类型、目标和跳数。边给出原始方向、遍历方向与证据指针。查询目标时返回限定范围内的一条最短路径并标出中间节点；页界、跳数和工作上限分别报告。下钻可从版本、关系、实体或结晶取支持、反驳、测量出处及可定位的验证缺口。记录引用可接原有五原语，workflow 引用直接还原精确版本。冻结阶段决定可读取的历史前缀；UTC 事件时间过滤作用于已选快照。graphSql 的 SELECT 使用调用者的参数和过滤条件。[图查询实现](../src/runtime/graph/queries.ts) · [随包示例](../skills/history-research/examples/downstream.mjs)

**复验数据。** 图与原文同题比较从 M0 不变的归档压缩包取出原库、摘要和 A 组记录。图由 M1 管理入口、M2 的既有确定性开发夹具及 M3 freeze 产生，之后只通过已安装 Skill 查询。双跳正例另行离线重放 GCC 已保存的真实 dsflash 响应。测试覆盖已确认结晶和原生测量引用、带证据的活跃挑战、双向遍历和截断、逐项 resolve、同名跨项目和未来引用的负对照；不把确定性测试作为模型准确率。活跃 WAL 夹具在脚本已读两库后更新原库、刷新图并发布新的 workflow 版本，原脚本仍逐字节还原旧版，包括 CRLF；另一次查询才见新版。图刷新因未知事件失败时展示滞后和原文查验路径；已消费前缀分叉时拒用图库。另验缺图、不同代际、不兼容模式、图文件读取权限撤回和冻结原库损坏。[查询回归](../test/graph-queries.test.mjs)

### 独立安装复跑

以下命令在 Linux 仓库根目录执行，两次分别将 Node 24.14.0 和 26.13.1 置于 PATH 首位。依赖使用仓库锁定的 @prismshadow/penguin-core 0.2.20；计量脚本使用 tiktoken 0.14.0、o200k_base。每次准备全新的临时目录和 Agent State。

~~~sh
out=$(mktemp -d)
npm pack --pack-destination "$out"
mkdir "$out/bundle"
tar xzf "$out"/*.tgz -C "$out/bundle"
runner=$(node eval/graph-m0/install.mjs "$out/bundle/package" "$out/agent")
M4_INSTALLED_RUNNER="$runner" node --test test/graph-queries.test.mjs test/graph-crystals.test.mjs
python eval/graph-m4/measure.py "$out/compare" "$runner"
M4_INSTALLED_RUNNER="$runner" npm test
~~~

每条路径调用一次 Skill 脚本。运行器在验证失败时可能更换工作进程；表中的原语次数和字节按 M0 定义，只计用户脚本实际得到的各原语输出。原库同步、图构建、SQLite 内部读取和 JSON 外层审计包装均不折算为模型 token。最终原文上下文另按行拼接计量，未请求回答模型或裁判模型。

### 预登记同题结果

两版同题输出计数一致，逐次调用、参数、返回和最终原文分别保存在 [Node 24 记录](../eval/graph-m4/november-node24.json)和 [Node 26 记录](../eval/graph-m4/november-node26.json)。两次均由 Penguin 0.2.20 安装各自构建的 npm 包，从独立 Agent State 运行随包示例。两版均命中 storage:4、storage:5、replay:1，取得带 CRLF 的旧决定、替换决定和下游回放计划。此结果支持应复核本地回放计划；材料中没有回放已经失败的观测。

| 路径或阶段 | 原语调用 | 读取字节 | 读取 tokens |
| --- | ---: | ---: | ---: |
| graphOverview | 1 | 652 | 182 |
| claimHistory | 1 | 1,840 | 691 |
| linkedMemories | 1 | 792 | 336 |
| drillDown | 3 | 1,432 | 448 |
| resolve | 3 | 561 | 144 |
| 图路径合计 | 9 | 5,277 | 1,801 |
| M0 A 组原记录 | 4 | 1,415 | 441 |
| 冻结阶段缺图回退 | 4 | 1,415 | 441 |

这道题的 Stage 1 全文搜索一次就返回全部三条必要证据。图路径额外读到修订方向、关系理由和出处，因此总读取量更高。各路径交给回答者的三条原文上下文均为 962 字节、334 tokens；缺图回退的原语调用记录和上下文与 A 组逐项相同。这里报告单题，没有对其他问题的花费、召回率或答案质量作推断。

**边界。** 只读授权作用于完整数据库文件。未绑定的共享手工归档可以按原有显式授权运行 Stage 1，不能据图中的 workspace 标签将其变成一个隔离的冻结原库。图 SQL 可读已选快照中的审计与历史表，当前确认概览只选仍有效的确认结论。关系搜索按 ID 确定性排序，优先最少跳数；工作上限为 256 条不同的边，有界未找到不能证明整个历史中没有路径。上下文截断、缺口和额外原文需求由调用者按返回标志继续检查。原语输出成本不等于数据库 IO，也不包含模型作答成本。

**最终执行侧自测。** Node 24.14.0 和 26.13.1 各完成独立 npm pack 和 Penguin 0.2.20 安装。两个 npm 包的 SHA-256 相同，为 88464ddb5a681f3b795c840b49465fa6d888e36e5f6e68d4d4b2f787df2e86d4。安装定向测试每版 5/5，全量 npm test 每版 64/64，均零失败、零跳过；大小写别名夹具在 /mnt/c 运行，其余使用 Linux 临时目录和同一份编译产物。首轮全量发现普通查询的 Object.keys 接口从五项变为七项，已在入口修正为显式图模式才扩展接口，原回归断言保持不变。执行侧等待计划独立验收。

## M4 返修 · 短摘录与原文字段的右端点

c0376b7 的独立反例在 UTF-16 位置 159 放置 😀，原始证据共 169 个代码单元。旧下钻直接取前 160 个单元，留下单独的高代理项；同时返回的 end 仍指向完整证据末尾。版本和确认概览又由 SQLite 按码点截断，同一长度限制在不同入口产生了不同的前缀。

修复在查询层统一以 160 个 UTF-16 代码单元为上限。如果边界切开代理对，退到该码点之前。版本预览、确认结论、关系理由、诊断以及支持、实体提及、结晶成员的摘录共用同一规则。带位置的摘录用 [start,end) 对应实际返回文字；截断时另带 fullEnd，对应完整证据的右开端点。整条调用引用仍可通过 resolve 获取。该约定保证码点完整，不做字素簇分词或原文归一化。

新增默认工作区回归，从原生 Penguin 多行字段进入 Skill 同步、M2 发布、claimHistory 和 drillDown，再按路径读取 resolve 的原文。在边界相对位置 158、159、160 分别放置非 BMP 字符。六条支持/实体证据均从非零 start 精确切回短摘录，fullEnd 可恢复完整原句。计划侧原 span.mjs 在两个版本的新安装中均返回 previewUnits=159、previewWellFormed=true、reproduces=true。其报告字段 fullEnd 实际打印的是 s.end，值为 159；直接读取新 API 的 s.fullEnd 为 169。用旧安装生成的原库/图库可由新安装直接读取，无需重建或再次抽取。

~~~sh
node /mnt/c/dev/penguin/.m4-independent-y5jzpF/span.mjs "$runner"
M4_INSTALLED_RUNNER="$runner" node --test test/graph-queries.test.mjs
python eval/graph-m4/measure.py "$out/compare" "$runner"
M4_INSTALLED_RUNNER="$runner" npm test
~~~

沿用 9c3ddfd 的同题口径，逐项比对两版复跑与各自已提交记录的 primitive_metrics、graph/fallback 的 calls、context 和原生位置，均一致。图路径仍为 9 次、5,277 字节、1,801 tokens；A 组与回退均为 4 次、1,415 字节、441 tokens；三者最终原文上下文均为 334 tokens。原始预登记和两份原始回执均保留。

最终返修自测：Node 24.14.0、26.13.1 分别重新打包并安装到 Penguin 0.2.20 Agent State，安装入口定向各 4/4、全量各 65/65，零跳过。两版均另外核对独立反例及旧图库回读。

## 计划侧独立验收与收尾 · 95a28ee

从最终提交分别构建、打包并安装到独立 Penguin 0.2.20 Agent State。Node 24.14.0 与 26.13.1 全量各 65/65，安装查询定向各 4/4，均零跳过。另从 Linux 原生文件系统打包并安装，复核长句截断。原始句中非 BMP 字符位于 UTF-16 偏移 159 时，旧版返回了半个代理对；返修版的摘录可按 [0,159) 从 resolve 原文精确重建，完整证据终点为 169。

两版独立重跑已登记的十一月 A/downstream，按每一次实际返回的紧凑 UTF-8 JSON 复算 o200k_base tokens，并从原库逐字节比对最终三条记录。图路径 9 次、5,277 字节、1,801 tokens；A 组与缺图回退均为 4 次、1,415 字节、441 tokens。三者最终上下文相同，均为 962 字节、334 tokens。仅 claimHistory 与三次 drillDown 的中间返回就占 1,139 tokens。这一题有可核对的结构化路径，读取量高于原文基线。

用同一安装入口分别查询十月、十一月的冻结对，校验 6 个、5 个阶段外或外项目独有引用均不可解析。独立构造不兼容图库后，Skill 报告 schema_incompatible，仍能从所选原库命中原文。复验使用已保存的开发夹具，外部模型调用为零。M4 安装与查询通过独立验收；总体节省和答案质量交由 M5 配对评测。
