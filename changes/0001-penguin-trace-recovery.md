# 0001 · Penguin 崩溃残行后的历史恢复

2026-12-01。讨论基线为插件 `35c2bac`。用户已确认 Penguin 来源跟随宿主的恢复读取行为。实现提交 `b632c8d` 已通过独立验收，结果见文末。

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

### 2026-12-01 实现完成

**摘要**　Penguin 的逐行读取器增加了一个坏行回调（`SkippedLine`）。B 只写了一半时，游标停在 B 前。宿主补上换行后，若会话和工作区已确认，读取器就报告 B 的字节区间、跳过 B，再按 C 的原始偏移归档 C。若被改坏的是已经归档的 A，前缀校验仍会让该文件本次刷新回滚。

动手前已在 `1d0c639` 提交评审与交接记录。实现前从仓库归档的固定版本核对了 Obelisk 的 Claude 游标测试、Codex 增量契约，以及 Penguin 写入器和分页索引的崩溃恢复断言。

[Penguin adapter](../src/runtime/adapters/penguin.ts) 复用[逐行读取器](../src/runtime/adapters/contract.ts)，按原缓冲区字节位置处理已换行的 JSON。身份识别和[工作区探测](../src/runtime/store/scope.ts)允许跳过空白，遇到归属未明的坏行仍停止探测。[导入器](../src/runtime/store/trace.ts)在会话分段已有工作区归属时跳过已结束的坏行，向 stderr 报告文件及半开字节区间，继续归档后续合法记录。重复读取已提交前缀时，若坏行或空白覆盖旧记录，仍按文件错误回滚。沿用原文件游标、尾校验和引用格式。

[验收测试](../test/penguin-recovery.test.mjs)从工作区运行构建出的 `skills/history-research/scripts/query.mjs`，实际触发自动刷新，再通过 FTS 与引用查询 SQLite。输入含多字节文本、CRLF、空白行，以及另一个工作区的同名会话。

| 刷新时的文件状态 | 实测结果 |
| --- | --- |
| 已写入会话头和 A | A 可检索并取得引用，共 2 条记录，变更水位为 2。 |
| 追加未换行且无法解析的 B | A 的旧引用仍可还原，游标停在 B 起始字节，记录数和水位均为 2。 |
| 宿主补换行，再写空白行和 C | C 可检索。诊断区间精确覆盖 B 及补上的换行。A、C 各自的引用逐字节还原原文及 CRLF，共 3 条记录，水位为 3。 |
| 再刷新，或用同一恢复文件首次建立空库 | 再刷新时水位和引用稳定。空库的好记录、字节位置、引用、原文和水位均与增量结果一致。外项目会话始终隔离。 |

反例也经过验证。替换文件并将尾校验窗口以外已归档的 A 改坏会触发前缀错误，旧记录、游标和水位继续可用。Codex、Claude、DSH 经 `trace.mjs track` 和 `refresh` 遇到已换行的坏行，仍回滚该文件整批新增记录。[已有兄弟文件用例](../test/foundation.test.mjs)明确了出错的 Penguin 分段缺少工作区归属，保留了坏文件回滚、健康文件提交及修复后重试的断言。

在 Linux、Node.js 26.13.1 的仓库根目录执行：

```sh
npm run build
node --test test/penguin-recovery.test.mjs test/refresh.test.mjs test/foundation.test.mjs test/project.test.mjs
npm test
```

构建成功，相关回归 8/8 通过，全量测试 25/25 通过。宿主写入是按固定版本测试给出的字节序列模拟的。本轮未制造真实宿主进程崩溃，未在 Windows 上运行。完整 JSON 仅缺最后换行仍沿用插件原有的完整行提交时机，本次验收的 B 专指无法解析的残行。

### 2026-12-01 独立验收通过

验收使用 `git archive b632c8d` 的临时副本。在 Linux 上分别以 Node 24.14.0 和 26.13.1 运行 `npm test`，两次均为 25/25 通过。工作区恢复、同名外项目隔离、已归档前缀改写回滚和其他三个来源的原有坏行行为均有回归覆盖。[工作区及跨来源回归](../test/penguin-recovery.test.mjs)

另外在 Node 26.13.1 上使用 Penguin SDK 0.2.20 的 `Writer` 写入会话头和 A，手工追加无法解析的 B，再创建一个新的 `Writer` 写 C。补换行由宿主实际执行。逐步用 `readTraceTolerant` 对照宿主结果，运行插件的 hook 脚本，并在工作区用构建后的 Skill 执行 FTS 和原文查询。

| 观察项 | 实测结果 |
| --- | --- |
| 已写 A → B 尚未补全 → 恢复写 C → 再刷新 | 含会话头的变更水位依次为 2、2、3、3。恢复前已提交游标为 518。 |
| 坏行和新证据 | 宿主报告跳过第 3 行。插件报告 B 的字节区间 `[518,561)`，C 占 `[561,699)`；A 的旧引用与 C 的新引用均逐字节匹配源文件。 |
| 冷导入 | 换用空索引读取同一文件，得到与增量恢复相同的原文、偏移、稳定引用、游标和水位。 |

验收覆盖残行已经存在后的恢复过程。本次通过脚本入口调用 hook，未模拟进程被杀、完整宿主事件分发或 Windows 文件系统。
