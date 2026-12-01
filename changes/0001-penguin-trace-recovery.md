# 0001 · Penguin 崩溃残行后的历史恢复

2026-12-01。讨论基线为插件 `35c2bac`。用户已确认 Penguin 来源跟随宿主的恢复读取行为。当前状态为待实现、待验证。

## 决策依据

官方 Obelisk `ae94d182` 将坏行和游标语义交给来源适配器。Claude 普通会话跳过已经换行的坏 JSON，Codex 已有检查点的增量导入则保留原游标。PenguinHarness `ed6ea3c` 有与本项输入相同的写入和索引测试，恢复前只读到此前的好记录，恢复后还读到新追加的好记录。[Obelisk 两种来源的对照](../REVIEW-SYNTHESIS.zh.md#penguin-崩溃后继续追加) · [Penguin 写入器测试](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/test/trace.test.ts#L374-L386) · [Penguin 分页索引测试](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/server/test/trace-line-index.test.ts#L104-L115)

## 给实现会话的 prompt

请在 `penguin-harness-obelisk` 实现这一项修改：让身份和工作区已确认的 Penguin Trace 在崩溃恢复后，继续导入残行之后的合法记录。先按上面的固定版本核对 Obelisk 的来源差异、Penguin 的宿主测试，再看插件的行解析、归属探测和文件事务。选择能让正常用户入口通过验收的最小改动。[行解析](../src/runtime/adapters/contract.ts) · [Penguin 适配器](../src/runtime/adapters/penguin.ts) · [工作区归属](../src/runtime/store/scope.ts) · [导入与游标提交](../src/runtime/store/trace.ts)

用一个带合法 `session_meta` 的会话，从用户实际使用的刷新／查询入口验证下面的过程。A、C 是正文可检索的两条消息。

1. 导入 A，保存它的证据引用。追加只写到一半且无法解析的 B。刷新后仍能读取 A，B 没有记录或变更事件，已提交字节游标停在 B 之前。
2. 模拟宿主恢复，在 B 后补换行并写 C。刷新后跳过 B，能检索 C，能按 A 的旧引用及 C 的新引用取回各自的原始字节。偏移按源文件计算，覆盖好记录自己的行尾。空行和纯空白行跳过；中间坏行给出可定位的诊断。持久化诊断表结构不作为本项验收条件。
3. 再刷新一次，记录数和消费水位保持稳定。把恢复后的同一文件首次导入空库，核对好记录及其稳定引用与分步导入一致。

把改动限定在 Penguin 的残行恢复。保留其他来源的解析语义，以及工作区隔离、已提交前缀的既有校验和真正文件错误的回滚。调整与宿主行为冲突的旧断言，保留健康兄弟文件可继续导入的覆盖。注意此例的 B 是**无法解析**的尾行；完整 JSON 只差换行是宿主单独测试的相邻情形，勿将“所有未换行行均损坏”写成通则。[现有基础层回归](../test/foundation.test.mjs) · [刷新入口测试](../test/refresh.test.mjs) · [宿主对完整尾行的单独断言](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/server/test/trace-line-index.test.ts#L91-L102)

完成后运行相关回归及仓库的 `npm test`，在下方按实际情况追加改动文件、行为差异、运行的命令、结果和仍待验证的事项，再向用户汇报。

## 实际修改与验证

截至本次交接，只记录了决策与 prompt。本项代码修改和测试结果待实现会话回填。
