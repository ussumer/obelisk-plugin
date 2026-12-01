# 0002 · 索引写入期间的查询

2026-12-01。0001 已通过，按实现评审中下一项 P0 进入 SQLite 读写争用。基线为插件 `b632c8d`。当前已复测旧行为，交由实现会话修改。[原始评审及优先级](../IMPLEMENTATION-REVIEW.zh.md)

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
