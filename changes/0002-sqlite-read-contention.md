# 0002 · 索引写入期间的查询

2026-12-01。0001 已通过，按实现评审中下一项 P0 进入 SQLite 读写争用。基线为插件 `b632c8d`。提交 `46acfac` 的读写争用验收通过；冻结归档在只读目录中读取失败，0002 待返修。复现和返修 prompt 见文末。[原始评审及优先级](../IMPLEMENTATION-REVIEW.zh.md)

## 官方与宿主怎样处理同一个问题

1. **Obelisk `ae94d182`。** 索引写连接设置 WAL；CLI 写连接和只读连接显式设置 250 ms 等待。其事务约定还区分“当前锁尚未释放”和“应重新开始事务”这两种情况。读端打开现有库时只配置本连接。[连接实现](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/db.ts#L35-L55) · [WAL 设置](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/packages/core/src/tx.ts#L137-L141) · [事务契约](https://github.com/tommy0103/obelisk/blob/ae94d182a3811a4f6a1d5128fc666a96e5bee113/docs/adr/0006-write-transaction-rollback-and-concurrency.md)
2. **PenguinHarness `ed6ea3c`。** 宿主自己的数据库由拥有者启用 WAL。读已有库的连接以只读方式打开，将 busy timeout 设为 5 秒；对已有库做小范围写入也有相同等待。这里对照的是宿主面对短时锁的行为。插件拥有独立的历史索引。[宿主连接实现](https://github.com/Prism-Shadow/penguin-harness/blob/ed6ea3c53221982acc27fd429fb9d20b2fcceb6f/library/db/src/database.ts#L28-L60)
3. **插件 `b632c8d`。** 工作区写连接已等待 10 秒，`refresh` 写连接等待 5 秒。刷新前的探测、实际查询子进程和普通 CLI 连接未显式设置等待。一次查询可能在启动查询子进程之前就失败。[探测与刷新](../src/runtime/store/refresh.ts) · [工作区](../src/runtime/store/project.ts) · [CLI](../src/runtime/cli.ts) · [查询进程](../src/runtime/run.ts)

## 已复测的基线

在 Linux、Node 24.14.0 和 26.13.1 上分别从 `trace.mjs import` 创建显式归档，用独立 SQLite 连接持锁，再启动真实 CLI。两个版本结果一致。

| 条件 | 插件当前表现 |
| --- | --- |
| 新归档，写方持有 `BEGIN IMMEDIATE` 并写入尚未提交的数据 | 日志模式为 `delete`。查询成功，只看到之前已提交的数据。 |
| 同一归档，另一连接持有 `BEGIN EXCLUSIVE`，500 ms 后释放 | `query` 和 `search` 都在释放前报 `database is locked`，退出码 1。故障位于 `refresh` 的初始只读探测。释放后查询成功。这个实验控制了锁的类型和时机。 |
| 在验收副本上启用 WAL，保留活跃的 `-wal`、`-shm`，先提交 B 再写入未提交的 C | 现有权限参数下，查询子进程的 SQL 能读到已提交的 A、B，FTS 能检索已索引正文，均无须放宽目录权限。此结果覆盖上述两个 Linux 运行时。 |

## 给实现会话的 prompt

在 `penguin-harness-obelisk` 实现 0002，目标是写入期间读到一致的已提交历史，短时争锁时查询能正常结束。先核对上面的 Obelisk 和 Penguin 对照，再检查本插件从刷新探测到查询子进程的所有相关连接。

- 让插件从可写入口创建的新历史索引使用 WAL。给缺少等待的相关连接设置有限的 busy timeout，缺省可参照宿主的 5 秒。已有只读归档仍能原地查询，只读打开无需改日志模式或迁移库。记录已有写连接的超时如何处理。
- 用独立连接或进程确定持锁时机。对旧 `DELETE` 归档，短排他锁在等待预算内释放后，`trace.mjs query` 和 `search` 都应成功；超出预算要能识别真实 SQLite 锁错误。对新 WAL 工作区，在实际 hook 写入和 Skill 查询入口验证读到一致的已提交证据，重复刷新时证据引用和水位稳定。
- 沿用查询脚本现有读取权限。用活跃 WAL 验证 Node 24.14 和 26.13；对无法复测的平台注明范围。此次无需引入后台写入服务、重做扫描缓存或处理下一项性能评审。
- 运行针对性回归及 `npm test`。在本记录后面追加实际改动、命令、结果和未验证项。

## 实际修改与验证

待实现会话回填。

### 2026-12-01 实现完成

**摘要**　插件创建新索引时启用 WAL。遇到短锁，刷新前的探测、CLI 和 Skill 查询子进程均可等待 5 秒，工作区同步沿用 10 秒。读事务只看到开始读取时已提交的历史。旧归档可以原地只读查询，超出等待预算时调用方能看到 SQLite 的锁错误。

**改动。** [历史库连接](../src/runtime/store/database.ts)在打开连接时设置 SQLite 的 busy timeout。可写连接用数据库页数识别尚未初始化的空库，仅在这一步选择 WAL。[工作区同步与 hook](../src/runtime/store/project.ts)保留 10 秒的写等待；[刷新探测、刷新写入和登记入口](../src/runtime/store/refresh.ts)、[CLI](../src/runtime/cli.ts) 和 [Skill 查询子进程](../src/runtime/run.ts)使用 5 秒。等待预算按 SQLite 锁操作计算。默认 Skill 查询先做可写同步，这一步与其他写方争锁；进入只读事务后才固定查询快照。

**实际验收。** [并发回归](../test/sqlite-contention.test.mjs)由测试进程先取得 SQLite 锁，再启动独立的 CLI 或 Skill 进程。WAL 用例通过 PenguinHarness core 0.2.20 的安装接口把插件装入临时 Agent State，使用已安装的 user_prompt hook 命令和 Skill 脚本访问同一份工作区索引。

| 场景 | 观察结果 |
| --- | --- |
| 已有 DELETE 归档持有排他锁，约 650 ms 后释放 | `trace.mjs query`、`search`、直接 `resolve` 和查询 worker 都成功。A 的稳定引用可还原原始 CRLF 行。 |
| 排他锁持续超过 5 秒 | `query` 退出码为 1，stderr 保留 `database is locked` 和 SQLite 原始 `errcode: 5`（SQLITE_BUSY）。释放锁后，将旧库设为只读再查询仍成功，文件字节相同，日志模式保持 DELETE。 |
| 新工作区 WAL 中 A、B 已提交，另一个写事务已导入 C | 写方看到水位 4。活跃的 `-wal`、`-shm` 存在时，指定该索引的 Skill 查询只检索到 A、B，水位为 3，两条引用均能还原原文。写方回滚后读到相同结果。 |
| 默认工作区查询已取得快照，此时安装后的 hook 提交 C | 同一查询在提交前后读到相同的 A、B、原文、引用和水位 3。下一次查询读到 C，水位为 4。重复 hook 和同步后引用与水位稳定。默认查询的前置同步也通过了短写锁释放后的复查。 |
| 脚本尝试直接读工作区的 `-wal` | 得到 `ERR_ACCESS_DENIED`。SQLite 在原有脚本权限下能够正常查询已提交的 WAL 内容。 |

Linux 上分别以 Node 24.14.0、26.13.1 从仓库根目录执行：

```sh
node --test test/sqlite-contention.test.mjs test/query.test.mjs test/refresh.test.mjs
npm test
```

两个版本的针对性回归各 4/4 通过，全量测试（含重新构建）各 27/27 通过。此次实测覆盖本地文件系统和进程间争锁。Windows、macOS、网络文件系统及长时间多写方压力未实测。

### 2026-12-01 独立验收：争锁通过，冻结归档待返修

在 `git archive 46acfac` 的临时副本中，Linux 上的 Node 24.14.0 和 26.13.1 各运行一次 `npm test`，均为 27/27 通过。另用独立进程精确复跑上轮用例：旧 DELETE 库持有 500 ms 排他锁时，`query` 和 `search` 都在等待，锁释放后两者均正常返回。活跃 WAL 中先提交 A、B，再写入尚未提交的 C，两个运行时的实际查询都只看到 A、B。

**剩余回归。** 用修改前后的代码分别对相同输入运行普通 `trace.mjs import`，待命令正常退出，此时原目录中均只有一个数据库文件。把该文件复制进一个空目录，文件权限置为 `0444`，父目录置为 `0555`。以无目录写权限的普通用户运行三个现有入口，查询脚本放在归档目录外。没有复制活跃数据库，也没有删除任何伴生文件。

| 产生归档的提交 | 默认日志模式 | 从只读目录运行 query / search / resolve |
| --- | --- | --- |
| `b632c8d` | DELETE | 两个 Node 版本上三项均成功，能读取已保存的原文。 |
| `46acfac` | WAL | 两个版本上三项均退出 1，报告 `attempt to write a readonly database`，SQLite 扩展码 1544（`SQLITE_READONLY_DIRECTORY`）。 |

两组检查前后数据库文件的 SHA-256 相同。现有回归把库切回 DELETE，并只对文件设置只读；它覆盖了旧库，却没有覆盖新版 `import` 生成的单文件放入只读目录的情形。官方 Obelisk 和 Penguin 的连接策略见上文。对这个插件的显式归档，SQLite 还对 WAL 伴生文件与目录权限有单独说明。[连接设置](../src/runtime/store/database.ts) · [现有并发回归](../test/sqlite-contention.test.mjs) · [SQLite 只读 WAL 说明](https://www.sqlite.org/wal.html#read_only_databases)

### 给实现会话的返修 prompt

基于 `46acfac` 继续 0002。恢复这个原有使用方式：普通 `import` 完成并关闭后，用户只复制生成的数据库到不可写目录，仍可用原来的 `query`、`search` 和 `resolve` 读取同一条证据。请先用上述 `0444` 文件、`0555` 目录和无目录写权限的进程建立失败回归。核对返回的原始字节和引用，并确认归档目录无需写入。

沿用已经通过的短锁等待、超时错误、在线工作区的 WAL 快照和脚本读取权限。按现有冻结归档与在线索引的生命周期处理；对可能仍有写方的数据库应继续读取已提交的 WAL。若方案需要用户另做一次导出或改变既定接口，把该取舍带回讨论。分别在 Node 24.14 和 26.13 运行针对性回归及 `npm test`，将实改和结果追加到本记录。

### 2026-12-01 单文件冻结归档返修完成

**摘要**　普通 `import` 新建冻结归档时使用 SQLite 默认的 DELETE 日志模式。命令正常退出后，只复制主文件即可在无写权限的目录中查询和逐字节取证。工作区同步和显式 `track` 使用 WAL。只读入口仍通过 SQLite 的正常读事务读取已提交的数据。

**实际改动。** [连接配置](../src/runtime/store/database.ts)按连接用途选择日志模式。[CLI](../src/runtime/cli.ts) 的普通导入沿用数据库自身模式，显式登记在线目录时启用 WAL。[工作区同步](../src/runtime/store/project.ts)和[独立登记入口](../src/runtime/store/refresh.ts)同样以在线索引方式打开数据库。已登记的 WAL 库再次普通导入时保留 WAL。读脚本使用原来的文件权限和 SQLite 锁等待预算。这个选择发生在创建和登记索引的写端，既有 `46acfac` WAL 主文件的文件头不会由查询自动转换。[SQLite 对只读介质的日志模式说明](https://www.sqlite.org/wal.html#read_only_databases)

**复现与验收。** [回归用例](../test/sqlite-contention.test.mjs)在 Linux 以普通用户 `ussumer`（UID 1001）执行。普通导入退出后检查源目录只有一个数据库文件，将它复制到空目录，将副本设为 `0444`、父目录设为 `0555`，并确认当前用户对两者的写权限检查均返回 `EACCES`。查询脚本位于该目录外。

| 入口或场景 | 实测结果 |
| --- | --- |
| 修复前，同一只读副本 | Node 24.14.0 和 26.13.1 上的 `query`、`search`、`resolve` 各自退出 1，均返回 SQLite 扩展码 1544。 |
| 修复后，`query` | FTS 命中唯一一条消息。稳定引用、变更水位和读取的原文与源库相同。 |
| 修复后，`search` 与 `resolve` | 搜索结果及字节定位与源库一致。分别用搜索返回的定位和复制前保存的稳定引用运行 `resolve`，输出都与输入的 UTF-8 中文 JSONL 原始 Buffer 相等，包括 CRLF。三个入口结束后，副本字节与读取前相同，目标目录仍仅含主文件。 |
| 冻结归档登记为在线索引 | `track` 启用 WAL。在独立连接持有读事务期间再次普通导入成功，WAL 模式、水位和证据均保持稳定。 |
| 既有 0002 回归 | 短排他锁释放后读取成功，超过等待预算保留 SQLITE_BUSY。在线 hook 提交前后，已开启的查询快照保持原有证据；新查询看到新提交。脚本直接读取 WAL 伴生文件仍收到 `ERR_ACCESS_DENIED`。 |

在仓库根目录按所列 Node 版本分别执行：

```sh
# 46acfac 的生产代码，加上新的失败回归
node --test --test-name-pattern='ordinary import:' test/sqlite-contention.test.mjs

# 返修后
node --test test/sqlite-contention.test.mjs test/query.test.mjs test/refresh.test.mjs
npm test
```

| Node | 针对性回归 | 全量测试（含重新构建） |
| --- | --- | --- |
| 24.14.0 | 6/6 | 29/29 |
| 26.13.1 | 6/6 | 29/29 |

两版均零跳过。本次只读复制验收覆盖修复后由普通导入新建并正常关闭的冻结归档。Windows ACL、macOS 和网络文件系统未实测。

### 2026-12-01 计划会话独立验收通过

既有验收结果同步至本工作树。Claude-Ubuntu 普通用户 UID 1001 在 Linux 本地文件系统隔离副本验证 a032fa5，Node 24.14.0、26.13.1 的 npm test 各 29/29，零跳过。独立探针在 0555 目录读取 0444 的单文件副本，46acfac 的 query、search、resolve 均报只读错误，a032fa5 三项均成功。稳定引用与搜索结果同复制前，resolve 逐字节取回含中文、CRLF 的 92 字节原文。副本 SHA-256 不变，目录仍只有主文件。本结果未覆盖 /mnt/c 的挂载权限语义。

### 2026-12-01 补验：受限 Skill 读取未 checkpoint 的已提交 WAL

基线 3f3be65。在 Linux 隔离构建后，从已安装的 Penguin hook 和 Skill 运行现有端到端场景，并在临时副本中加强断言。先写 A，checkpoint(TRUNCATE) 后保存主文件全部字节，另开只读事务固定在 A，再用 hook 提交 B。确认 WAL 有数据帧、SHM 非空，默认 Skill 查询得到 A、B 和新水位。查询前后的主数据库字节与仅有 A 时完全相同。另从受限 Skill 显式查询同一在线库，FTS 得到两条，脚本直接用 node:fs 读取已存在的 -wal 和 -shm 均为 ERR_ACCESS_DENIED。原场景还核对了未提交的 C、回滚和读快照隔离。

Node 24.14.0、26.13.1 各通过此针对性用例。当前 Linux 支持版本下，原权限配置已经满足该 WAL 读取场景。放行数据库目录还将扩大脚本对同目录其他文件的读取权限。本次仅复测此入口，未重跑全量或测试原生 Windows。
