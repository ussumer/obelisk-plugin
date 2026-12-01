# PenguinHarness 社区任务 #91 · 本地开发资料

归档于 2026-11-29。此目录与插件源码仓库并排存放。下表中的文件均可离线阅读。

| 用途 | 从这里读起 |
| --- | --- |
| 任务原文、参考来源和认领记录 | [#91 正文与动态](issue/91.txt) |
| 第一步，核对相同时间戳下的工具调用与结果 | [Penguin 官方 JSONL 样例](reading/penguin-harness/packages/core/test/fixtures/trace-bytes.jsonl)、[中文 Trace 说明](reading/penguin-harness/packages/docs/content/sessions-and-traces.zh.md)、[实际写入器](reading/penguin-harness/packages/core/src/trace/writer.ts) |
| 理解 Obelisk 如何接入来源、建库和执行查询 | [中文说明](reading/obelisk/README.zh-CN.md)、[适配器契约](reading/obelisk/packages/core/src/providers/types.ts)、[数据库 DDL](reading/obelisk/packages/core/src/schema.sql)、[JS 查询参考](reading/obelisk-skill/skills/obelisk/references/api-reference.md) |
| 把检索能力接入 PenguinHarness | [宿主插件文档](reading/penguin-harness/packages/docs/content/plugins.zh.md)、[Obelisk 对另一宿主的插件示例](reading/obelisk/packages/dsh-plugin/README.md)、[插件索引贡献指南](reading/penguin-harness-plugins/CONTRIBUTING.md) |
| 理解 Obelisk 设计取舍 | [COSCon 讲稿](talk/agent-infra-transcript.md)、[幻灯片原稿](talk/slides.md)、[演讲 HTML](talk/agent-history-research-talk.html) |
| 设计结论关系、版本和派生视图 | Nowledge Mem 官方文档的[知识图谱](nowledge/knowledge-graph.txt)、[记忆关系](nowledge/memory-links.txt)、[结晶](nowledge/crystals.txt) |
| 设计原始历史检索基线 | [Raw-RAG 论文 v1，全 62 页](paper/raw-rag-v1.pdf)、[可检索全文](paper/raw-rag-v1.txt)、[作者代码说明](reading/raw-rag/README.md) |

## 归档说明

`code/` 保存五个仓库的完整 Git 提交源码快照（tar.gz）；用 `tar -xzf` 解包即可查阅其他路径。快照保留上游许可证及仓库内文件，不含 Git 历史、外部依赖或另行托管的数据集。`reading/` 是从相应快照逐字节提取的常用入口。演讲保存了本次报告的三份主要材料。网页保存 HTML，并为任务与图谱文档另存纯文本，方便离线检索。

在此目录运行 `sha256sum -c SHA256SUMS` 可复核文件。下表给出每份原始资料的版本或来源。阅读副本与对应归档同版；论文文本由 PDF 提取，版面以 PDF 为准。

| 本地原件 | 上游来源 |
| --- | --- |
| [code/penguin-harness.tar.gz](code/penguin-harness.tar.gz) | [来源](https://github.com/Prism-Shadow/penguin-harness/tree/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f) |
| [code/obelisk.tar.gz](code/obelisk.tar.gz) | [来源](https://github.com/tommy0103/obelisk/tree/ae94d182a3811a4f6a1d5128fc666a96e5bee113) |
| [code/obelisk-skill.tar.gz](code/obelisk-skill.tar.gz) | [来源](https://github.com/tommy0103/obelisk-skill/tree/84b58250aaf504eee45076c2e319c92df91b0525) |
| [code/raw-rag.tar.gz](code/raw-rag.tar.gz) | [来源](https://github.com/Litmeb/RAW-RAG/tree/95639191e9547219b426710e50fe1a36235e26fc) |
| [code/penguin-harness-plugins.tar.gz](code/penguin-harness-plugins.tar.gz) | [来源](https://github.com/Prism-Shadow/penguin-harness-plugins/tree/597ab581c61a9f8a552e18a57d2e3a7ff0de6bbd) |
| [issue/91.html](issue/91.html) | [来源](https://github.com/Prism-Shadow/penguin-harness-community/issues/91) |
| [nowledge/knowledge-graph.html](nowledge/knowledge-graph.html) | [来源](https://mem.nowledge.co/docs/knowledge-graph) |
| [nowledge/memory-links.html](nowledge/memory-links.html) | [来源](https://mem.nowledge.co/docs/concepts/memory-links) |
| [nowledge/crystals.html](nowledge/crystals.html) | [来源](https://mem.nowledge.co/docs/concepts/crystals) |
| [paper/raw-rag-v1.pdf](paper/raw-rag-v1.pdf) | [来源](https://arxiv.org/pdf/2610.30755v1) |
| [paper/abstract-v1.html](paper/abstract-v1.html) | [来源](https://arxiv.org/abs/2610.30755v1) |
| [talk/agent-infra-transcript.md](talk/agent-infra-transcript.md) | [来源](https://github.com/tommy0103/talks/blob/e493519da8d0e14356147a2627c90bae94fc3175/2026-11-15-coscon26-magic/agent-infra-transcript.md) |
| [talk/slides.md](talk/slides.md) | [来源](https://github.com/tommy0103/talks/blob/e493519da8d0e14356147a2627c90bae94fc3175/2026-11-15-coscon26-magic/deck/slides.md) |
| [talk/agent-history-research-talk.html](talk/agent-history-research-talk.html) | [来源](https://github.com/tommy0103/talks/blob/e493519da8d0e14356147a2627c90bae94fc3175/2026-11-15-coscon26-magic/agent-history-research-talk.html) |
