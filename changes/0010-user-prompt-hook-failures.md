# 0010 · 避免可选历史同步拖慢 user_prompt

基线 35a82c2。[插件入口](../src/runtime/hook.ts)读取 stdin、判断 trace 归属并同步已知文件。固定版官方 Obelisk 的 [DSH 插件](../references/reading/obelisk/packages/dsh-plugin/README.md)提供查询 Skill，未规定对应的 Penguin prompt 同步契约。Penguin 的脚本运行器将合法 JSON 加换行写入 stdin；非零退出会携带 stderr 尾部成为失败原因。宿主在首个模型请求前等待 hook，捕获失败、记录 hook 事件并继续后续钩子。[运行器](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/src/hooks/script-hook.ts#L123-L156) · [宿主异常路径](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/packages/core/src/hooks/prompt-hook.ts#L61-L83)

Linux 普通用户，两个支持版本 Node 24.14.0 与 26.13.1，对构建后的 hook.js 注入空 stdin、坏 JSON、JSON null、绝对路径指向不存在的 trace、权限为 000 的 trace，均为退出 1、stdout 空。合法 {} 缺少 trace_path 已经静默成功。合法 trace 首次同步成功；独立 SQLite 连接持 BEGIN IMMEDIATE 时再次触发，分别 10.28 秒和 10.29 秒后退出 1，释放锁后恢复。该计时含 Node 启动，不是宿主 UI 基准。复现脚本位于本机 /mnt/c/dev/penguin/.0010-hook-Mrhu5G/probe.py。

## 给执行的 prompt

把 user_prompt 的附带同步处理成尽力而为。没有可用输入（空、坏 JSON、null、缺少或非绝对 trace_path）时空 stdout、退出 0，避免创建索引。仅在 hook 边界处理失去文件、权限不足和可判定的瞬态读写/SQLite 争锁；预期无法同步时不向模型注入内容。hook 使用独立短等待或立即让步，记录实际用时，消除默认工作区写连接的 10 秒停顿。正常默认查询或后续 hook 应能补收缺失记录。保留当前工作区归属、已提交引用和游标；保留 CLI 原有错误与锁等待语义。真实数据库损坏或程序错误应可诊断，避免用 catch-all 静默吞掉所有异常，也避免在诊断中打印原始 stdin/prompt。无需添加后台队列或重试服务。

从已安装的 hook 命令测试异常输入、正常输入、trace 消失/不可读与独立连接持锁；核对 stdout、退出码、耗时，验证释放锁后的证据、重复执行的水位。两版 Node 运行针对性与全量测试，将实改、结果和未实测范围回填后回传提交号。

## 实现完成

**摘要**　user_prompt 收到空输入、坏 JSON 或不可用的 trace_path 时静默成功。合法 trace 按原工作区规则同步；SQLite 已有写者时，hook 以 0 ms 锁等待预算立即让步，stdout 为空。释放锁后，后续 hook 或默认 Skill 查询从已提交游标补收。损坏的数据库仍让 hook 非零退出并给出 SQLite 诊断。

[hook 入口](../src/runtime/hook.ts)只读取输入对象的 trace_path。缺字段、非字符串、相对路径或含 NUL 的路径在建库前返回。JSON 解析错误不会回显输入。文件消失、权限不足及明确的瞬态文件系统错误在 hook 边界让步；SQLite 的 PERM、BUSY、LOCKED、READONLY 按主结果码区分，涵盖其扩展码。遇到含义不确定的 CANTOPEN 时，检查实际索引路径和父目录权限；无法证实文件系统原因则保留 SQLite 错误。[工作区同步](../src/runtime/store/project.ts)保留原有的工作区路径与索引选择，默认连接仍等 10 秒，只有 hook 显式传入零预算。没有后台重试任务。

### 已安装入口回归

[回归](../test/sqlite-contention.test.mjs)通过 PenguinHarness core 0.2.20 的 installPlugin 安装插件，从 Agent State 的 hooks.json 取 user_prompt.command，在该 hook 目录执行。使用 Linux 普通用户（UID 1001）。

| 情形 | 实际检查 |
| --- | --- |
| 空/空白 stdin、含测试 prompt 的坏 JSON、null、数组、缺字段、数值、相对路径或 NUL 路径 | 退出 0，stdout 为空，stderr 不含测试 prompt，索引目录未创建。 |
| trace 不存在，或权限为 000 | 同样成功跳过。恢复读取权限后，正常 hook 建库并归档 A。 |
| 追加 B 时独立连接持 BEGIN IMMEDIATE | 持锁期间 hook 退出 0、stdout 为空，水位与已提交字节位置不变。释放锁后，下一次 hook 单独补收 B。 |
| 再次持锁并追加 C | 让步后由已安装的默认 Skill 查询补收 C。B、C 各自只推进一个水位，A 的原引用及 CRLF 原文一致，游标到达文件末尾。重复 hook 和查询均保持稳定。 |
| 现有主文件权限为 000，随后恢复 | hook 成功跳过；恢复后查询得到原来的水位 4。 |
| 已选索引主文件被替换为无效 SQLite 数据 | hook 退出 1、stdout 为空，stderr 给出 file is not a database，未输出测试 prompt。 |

原有回归同时检查默认查询短写锁释放后成功、CLI 的锁等待超时报告原始 SQLITE_BUSY、活跃 WAL 查询的快照，以及只读归档字节。测试在 35a82c2 的隔离构建上进行，不含共享工作树中其他任务的修改。按两版 Node 分别执行：

```sh
npm test
node --test test/sqlite-contention.test.mjs test/refresh.test.mjs test/penguin-recovery.test.mjs
```

### 争锁耗时

另将未修改的 35a82c2 和本项构建安装到不同的 Agent State。沿用开项 probe.py 的临时 trace、普通用户和独立 SQLite 写连接，仅将程序入口换为各自 hooks.json 中的命令。BEGIN IMMEDIATE 一直持有到 hook 进程退出。每个数字为一次实测墙钟，包含启动 Node。

| Node | 已安装旧 hook | 已安装新 hook | 同样持锁时，新版本普通默认 Skill 查询 |
| --- | --- | --- | --- |
| 24.14.0 | 10.06 秒，退出 1 | 0.09 秒，退出 0 | 10.070 秒，退出 1，database is locked |
| 26.13.1 | 10.07 秒，退出 1 | 0.05 秒，退出 0 | 10.084 秒，退出 1，database is locked |

前后 hook stdout 均为 0 字节。旧版的空输入、坏 JSON、null、ENOENT 和 EACCES 均退出 1，新版这五项均退出 0；合法输入、缺少 trace_path 以及释放锁后的调用均成功。另用已安装新 hook 在两个版本分别验证了两类诊断：archive_space 与工作区不符，及数据库路径实际指向可访问的目录而触发 CANTOPEN。两种情况都非零退出、stdout 为空、stderr 未包含输入 prompt。

两版还从已提交的索引出发验证 trace 中途不可见。先用已安装 hook 发布中文 CRLF 记录 A，直接读取数据库，水位为 2。移走文件时再次触发，引用、原文、游标和水位相同。向移走的文件追加 B，放回后下一次 hook 补收一次，水位为 3。追加 C 再将文件设为 000 时 hook 同样让步；恢复权限后，默认 Skill 查到水位 4。重复 hook 与直接读库确认 A、B 引用及字节稳定。

| Node | 针对性回归 | 全量 npm test（含重新构建） |
| --- | --- | --- |
| 24.14.0 | 8/8 | 40/40 |
| 26.13.1 | 8/8 | 40/40 |

两版均零跳过。测试覆盖 WSL/Linux 的本地文件权限、真实 SQLite 写锁与已安装的入口命令。耗时是独立 hook 进程的墙钟；未测宿主 UI 的首 token 延迟、原生 Windows ACL 或网络文件系统上的阻塞 I/O。

## 计划侧独立验收通过（f25da85）

Linux 隔离构建，Node 24.14.0 和 26.13.1 全量 npm test 各 40/40，零跳过。另在两个版本中分别安装插件，从各自 Agent State 的 hooks.json 解析并直接运行 user_prompt 命令。空输入、坏 JSON、null、数字、数组、无效或相对 trace_path、消失及无读取权限的 trace 均退出 0，stdout 为空，无索引副作用，stderr 未回显输入的 prompt。

合法首行和一条消息发布后，用独立连接持 BEGIN IMMEDIATE，再追加一条中文 CRLF 消息并触发 hook。两版分别用 0.090 秒和 0.062 秒退出 0（含进程启动），原引用、游标和水位均保持原值。解锁后再触发 hook，新增原文逐字节匹配，水位从 2 到 3，再触发保持 3。损坏隔离数据库的文件头，hook 退出非零并明确报告 file is not a database。工作树重新构建后空 stdin 入口也正常退出。上述用时仅针对已安装的 hook 子进程；未测 UI 首 token 延迟和原生 Windows ACL。
