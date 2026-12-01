# 0007 · 默认工作区收录 Claude workflow 子会话

基线 3f3be65。默认 Skill 的双版本试验：父记录和平铺子文件各命中一次，标准嵌套的无 cwd 子文件零命中，子记录自行声明 cwd 时可见。显式 import 五条测试记录全部可见。[插件夹具](../test/compare-obelisk.mjs) 与 [上游 Claude provider](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/providers/claude.ts#L1353-L1358) 均有该布局。

## 实现与验收

沿 0003 已有的父 transcript 验证路径，支持同一项目下 <session>/subagents/workflows/<runId>/agent-*.jsonl。保留平铺布局、非标准祖先反例、自身已有 cwd 的行为，以及父文件晚到和增量归属冲突检查。用默认 Skill 从两个工作区运行；检查同名父或子文件不会串到其他项目，重复刷新稳定，实际命中的子行可按各自引用逐字节还原。测试多个 run 使用相同子文件名时各证据分段独立。保留已有引用标识。

## 实现完成

**摘要**　Claude 默认工作区查询现在从 `<session>/subagents/workflows/<runId>/agent-*.jsonl` 定位同一来源项目的 `<session>.jsonl`，复用 0003 的父归属验证。只有父文件已成功归档到当前工作区，才能继承它的归属。子记录仍按原分段、字节位置与原文生成引用。[Claude adapter](../src/runtime/adapters/claude.ts)

[默认 Skill 回归](../test/claude-workspace.test.mjs)使用 A、B 两个工作区。A 的两个 run 和 B 的一个 run 使用同名父会话和同名 agent 文件。A 的两个 run 使用逐字节相同的中文 CRLF 行，分别命中不同分段、不同引用，每条引用还原各自文件的完整原行；B 只得到自己的分段。重复查询时水位和结果相同。深一层的非标准文件未被认领。平铺与 workflow 嵌套两种布局均实测：子文件先凭自身 cwd 归属 A，B 的父文件晚到后，无 cwd 的追加不会发布到 A；旧引用、水位与游标保持稳定。同工作区追加正常。

在隔离的 3f3be65 源码副本加本项改动，分别用 Node 24.14.0 和 26.13.1 执行：

```sh
npm test
node --test test/claude-workspace.test.mjs test/workflow-runs.test.mjs test/subagents.test.mjs
```

两版针对性各 6/6、全量各 36/36，均零跳过。另在 Node 26 的默认入口先放无 cwd 的嵌套子文件，首查零命中；补入归属当前工作区的父文件后命中 1 条，连续两次查询能还原原始 CRLF 行。未测其他非标准嵌套布局或生产数据规模。

## 计划侧独立验收通过（e8585a1）

在 Linux /mnt/c 下从提交分别隔离构建，Node 24.14.0 和 26.13.1 全量 npm test 各 36/36，零跳过。另用默认 Skill：A 的两个 run 各有一份同名、同字节的 agent-17.jsonl，B 也有同名子文件。A 的父文件未出现时零命中；父文件补齐后 A 的两份证据分段引用不同，都还原原中文 CRLF 字节，B 的独立记录仅 B 命中，重复查询结果稳定。
