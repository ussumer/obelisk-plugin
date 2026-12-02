# 0011 · Graph View M0 原文基线

2026-12-02，Stage 1 基线 d07cc50，功能分支 feat/graph-view。[实施计划](../GRAPH_VIEW_PLAN.zh.md)第 1、6、8 节给出案例和计量口径。此项为 M1 提供同一批可复查输入。

## 给执行会话的任务

在本功能 worktree 实现 M0 并独立提交。交付可重跑的双工作区、三阶段小夹具，经打包安装的 history-research Skill 跑 A 组查询。十月保留 SQLite 的用户决定、助手备选及一次失败输出各有各的依据；十一月修订影响另一会话的回放依赖；十二月仅独立验证。另有同名外项目、重复转述和未扫描来源。固定阶段、题目 ID、允许/必需证据组、缺口及最早可答阶段。把题目和 gold 放在导入与抽取输入之外。

保留可复算的 A 组检索返回、引用、输入/输出边界与读取量；按实际使用的统计单位记录，正式 token 数使用计划约定的 o200k_base。逐阶段用相应前缀验证不能读到未来或外项目证据；移走源日志后仍能逐字节还原指定失败行。固定一个真实软件历史开发切片的 ID 和版本，与正式题集区分；用本地官方 scorer 做最小离线干跑，注明评分覆盖及外部调用情况。M0 是原文与评测链路基线。真实模型问答成绩需实测另记。

实现会话在同一记录追加命令、结果、版本、未验证项，直接回传提交。计划会话从该提交隔离复验，通过后直接派发 M1，无需逐项转交。

## M0 实现与复核入口（2026-12-02）

在 `feat/graph-view@a592ee9` 开始。M0 的改动在 [eval/graph-m0](../eval/graph-m0/)；生产查询沿用 Stage 1。夹具由 [history.json](../eval/graph-m0/history.json) 顺序生成 Penguin 和 Codex 原生日志；十月的提议、用户决定和带 CRLF 的工具失败行各有原生位置，另一会话记录回放依赖。十一月只追加修订，十二月另起验证会话。B 复用会话名和主题；A 的两条重复转述来自同一会话。DSH 根存在且为空，Claude 根缺失。覆盖字段描述夹具的已知布置。

评分端的 [questions.json](../eval/graph-m0/questions.json) 固定 6 道题的检索式、允许原生位置、必要证据组、缺口、首次可答月份。位置是工作区内会话名和从 0 起的物理行号，包含会话头。未来变更不会重新编号。问题文本和标注都不写入来源；查询 worker 只收到固定检索式和相应快照。原文检索允许返回相似但不足以支持结论的证据；每题同时保存实际候选、与允许证据的交集和必要组覆盖。回放是否失败和缺根来源中的批准两题全程保留缺口。

### 重跑安装、阶段查询与独立复算

Linux，从功能工作树根目录运行。选择目标 Node 放在 PATH 首位；仓库构建使用已有的锁定依赖。评测 Python 3.11 单独使用 tiktoken 0.14.0，预先缓存 o200k_base 词表。登记脚本另用 pyarrow 26.0.1，以及本地 MemoryAgentBench 评分模块的 numpy、nltk、rouge-score、editdistance 依赖。

```sh
D=$(mktemp -d)
npm pack --pack-destination "$D"
tar xzf "$D"/penguin-harness-obelisk-*.tgz -C "$D"
runner=$(node eval/graph-m0/install.mjs "$D/package" "$D/server")
python eval/graph-m0/baseline.py "$D/baseline" "$runner"
python eval/graph-m0/recount.py "$D/baseline"
python eval/graph-m0/register.py /mnt/c/dev/penguin/benchmarks/memory "$D/registration.json"
cmp "$D/registration.json" eval/graph-m0/registration.json
npm test
```

install.mjs 使用 Penguin core 0.2.20 的 readLibraryPackage/installPlugin，将打包内容安装到新 Agent State。查询沿安装出来的 skills/history-research/scripts/query.mjs 进行。每个阶段分别从 A/B 的 cwd 走默认查询，比较全部归档行与原生前缀，再执行 WAL checkpoint、关闭连接、独立复制、切为 DELETE 日志、只读目录和只读文件。移走整个源日志根后，重新解析所有引用并按原始顺序比较含行尾的 UTF-8 字节。在阶段库中持有外项目或未来阶段独有的精确引用时，resolve 必须报告未知引用。冻结库在全部查询完成后复查 SHA-256 和目录内容。旧库无代际字段，清单用整库摘要绑定。

A 的三个 H 为 11、12、14，B 为 2、3、5。阶段从 2026-10、11、12 依次发布，以夹具前缀为截止；原生时间使用 UTC。每个阶段分别设置三个独立 HOME、工作目录和输出目录，每轮跑同样的六道题。工具流程固定为一次 FTS（上限 20），随后逐项 resolve。落盘每次调用的参数与返回、引用、最终 context、预算、耗时及 answer/judge 的空值。效率统计只包含交给检索调用者的 JSON 返回。每次返回序列化为紧凑 UTF-8 JSON；新读取量累计每次调用的完整返回，重复引用再次返回时再次计入。最终 context 按行连接序列化条目（含引用、speaker、时间和原文），独立计数。排除问题、脚本、核验探针、系统提示与回答。Control 在本夹具中全部容纳，超长截断分支未测。没有 reader、judge 或抽取 API 调用。

### 外部样本与 scorer

[预登记](../eval/graph-m0/registration.json) 由本地 SOURCES.json 和数据生成，锁定来源提交与输入文件 SHA-256。MEME 32k software 的 50 集共 612 个阶段题，题键为 episode、before/after、阶段内零起始下标，保留官方 position_after_session；另冻结 10 集/110 题效率切片。MemoryAgentBench 按发布数据实际的单跳、多跳各四档保留 800 个 qa_pair_id 和各自的末条事实序号。BEAM-100K 用会话 1–5 的 100 道题，BEAM-1M 用会话 1 的 1,710 条消息。全部按固定 ID 选择，无随机种子。正式外部运行的数据库水位须在实际导入时写入清单；这里记录的是原生截止。MemDev-Bench 的官方任务和镜像清单缺失，尚无可核验的 24 个 ID。

真实开发切片单列 google__yamlfmt-105 的原始项目请求（仅 messages[1]、固定数据 revision 和内容 SHA-256），同时固定 Obelisk 0008 的三次真实修订及对应文件摘要，供核对决策演化。正式门禁数据和该开发材料分开；Vibe 的系统提示及后续求解轨迹均不在选定范围。

离线干跑使用 MemoryAgentBench 的官方 post_process 和真实题 factconsolidation_mh_6k_no0 的参考答案。输入固定正例 Belgium、负例 Canada，EM/F1/ROUGE-L 分别为 1/1/1 和 0/0/0；Python 审计钩子禁止评分期间的 DNS 和网络连接。该题登记为 scorer 接线控制。M0 尚无真实模型问答、B 组、质量不劣或读取节省率结论。

### 留存证据

[基线证据包](../eval/graph-m0/baseline-evidence.tar.gz)保存 Node 26 实跑的 6 份快照、54 条逐题记录、汇总和当次安装使用的 npm tgz（SHA-256 `6df272770d24418e442de5430a4770c3573cbeb1c2f7f3da8170ea0e5eb88c72`）。从该包复算只需 Python 和已缓存词表，不需要宿主或模型。将包解至空目录，再执行 `python eval/graph-m0/recount.py 解包目录`。复算脚本直接用只读 SQLite 验证逐题引用、原文字节、金标位置、必需组和全部计数。

外项目及未来证据拒绝探针在三个阶段分别为 A 的 8/7/5 个引用、B 的 17/16/14 个引用，均报告未知引用。每个版本在三阶段三轮合计有 54 次 FTS、114 次 resolve；后者逐字节对应 114/114，六份冻结库的前后摘要相同。26.13.1 的新读取量为 53,868 字节 / 16,749 tokens，最终 context 为 37,185 字节 / 12,678 tokens。这是 54 次确定性检索累计，生成路径会进入 FTS 返回，稳定引用也参与分词；复跑应以当次实际返回复算。对固定证据包则应精确复现这些数字。

Node 24.14.0 和 26.13.1 分别从各自 Agent State 执行上述针对性查询、recount 和全量 npm test。两次 recount 均得到 54 条记录、114 次引用、53,868 / 37,185 字节、16,749 / 12,678 tokens（累计读取 / 最终上下文）。两个版本的 npm test 均为 40/40，零跳过。另在空目录解开已留存的证据包复算通过；重新生成外部预登记，cmp 字节一致。实测平台为 Claude-Ubuntu WSL；外部基准截至此步仅登记和做评分器干跑，尚未测正式质量、吞吐或模型延迟。

## 计划侧独立验收通过（e2cff58）

在提交的隔离副本解开留存证据包，校验实际安装包摘要。复算固定包内 54 条返回、114 次引用和六个冻结库摘要，得到读取 53,868 字节 / 16,749 tokens、最终上下文 37,185 字节 / 12,678 tokens。另直接查询冻结库，确认同阶段 A、B 引用互斥，同一工作区阶段逐月包含旧前缀；十月无十一月修订，独立验证只在十二月出现。迁移失败原文归属 tool 并保留 CRLF。逐题累计新读证据最高 1,010 tokens。用本地固定版本重新登记外部题集并运行 scorer 正负例，结果与 registration.json 逐字节一致。

Node 24.14.0、26.13.1 各从留存 npm 包安装到新的 Agent State，经真实 Skill 重建六个前缀。每版均完成 54 次查询，114 次引用逐字节核对，67 个越界探针均被拒绝。A 的 H 为 11/12/14，B 为 2/3/5。两次新建库均复算出 17,391 / 12,522 tokens（累计读取 / 最终上下文）。新建夹具的工作区绝对路径参与 FTS 返回和原生引用，token 总数可随路径变化；正式配对 A/B 应共用相同原库快照。M0 没有调用 reader/judge，质量与节省率留到 M5；40/40 全量单测来自执行侧，本轮独立复跑的是 M0 的安装、检索、冻结与计量路径。
