# PenguinHarness #91 开发交接 · 2026-12-01

## 在工作电脑恢复

在开发目录的父目录运行：

```sh
git clone https://github.com/ussumer/obelisk-plugin.git penguin-harness-obelisk
cd penguin-harness-obelisk
git log -1 --oneline
(cd references && sha256sum -c SHA256SUMS)
```

已有 checkout 时，在干净的 main 上运行 `git pull --ff-only`。校验命令适用于 Git Bash、WSL 或 Linux。打开这个 clone 作为开发工作区。研究资料随 Git 下载，按需解压 references/code 下的源码快照。

## 接手时的状态

[社区任务 #91](https://github.com/Prism-Shadow/penguin-harness-community/issues/91) 已由 ussumer 认领。当前交付是设计与资料归档。插件代码、测试、npm 包、索引条目和任务 PR 均待开发。先读 [实现路线](IMPLEMENTATION_PLAN.md)，尤其是末尾的指标复核，再用 [资料目录](references/README.md) 查原始出处。

## 第一个可验收的改动

1. 对照 [官方 JSONL](references/reading/penguin-harness/packages/core/test/fixtures/trace-bytes.jsonl) 搜索 call_1，看同一时间戳上的调用、审批和返回怎样关联。参考 [Trace 分段规则](references/reading/penguin-harness/packages/docs/content/sessions-and-traces.zh.md)。
2. 在 test/fixtures/penguin/ 写一段合成会话，包含失败的工具调用、结果及据此保留 SQLite 的决策，给两道题预标证据：“为什么保留 SQLite？”和“具体哪个测试失败，错误原文是什么？”
3. 实现最小 Penguin Trace → SQLite/FTS5 导入和检索。验收时检索决策，沿调用 ID 找回工具结果，两条引用均能逐字节还原原文；重复导入两次记录数和引用稳定，同时间戳及未知事件保留。通过后再接入宿主 Skill 与 JS 查询。

## 后续边界

原始检索和可核验证据先行，随后做多来源、图层增量更新、跨月评测。A 组仅用原文 CodeAct，B 组增加图视图与原文回退。分别记录读取 token、总查询 token、回答和引用正确率、延迟及回退案例。38% 来自 [Context as Infrastructure 第 8 节](https://arxiv.org/html/2610.41172v1#S8) 的 FRAMES 总查询 token；Penguin 插件的读取节省和质量影响均待实测。

发布插件版本后再使用 [个人索引 fork](https://github.com/ussumer/penguin-harness-plugins) 的 issue-91-obelisk 分支，按 [贡献指南](references/reading/penguin-harness-plugins/CONTRIBUTING.md) 向 Prism-Shadow/penguin-harness-plugins 提交索引 PR。在社区 #91 用 /claim 加 PR 完整 URL 关联。
