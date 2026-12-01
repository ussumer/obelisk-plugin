这份代码能跑通自带单测的 happy path，核心思路（原始字节归档 + SHA-256 证据校验 + `node:sqlite` + 增量游标）方向是对的，但离生产级 PenguinHarness 插件差得还很远。下面按**兼容面、容错面、性能面**逐项拆解，全部对应源码具体位置。

---

### 一、兼容面（Compatibility）

1. **Node 运行时版本门槛极高，且 `--permission` 与 SQLite WAL 存在隐性冲突**
* `src/runtime/run.ts:17` 依赖 `db.setAuthorizer`（Node 22.18+/24+），`src/runtime/store/delta.ts:3` 依赖 `node:zlib` 的 `zstdDecompressSync`（Node 22.15+），`src/runtime/query.ts:17` 依赖稳定版 `--permission`（Node 22.13+）。低版本 Node 直接启动即崩，但代码里没有任何版本探测或降级。
* `src/runtime/query.ts:18` 只给子进程放行了 `--allow-fs-read=${db}` 单个文件路径。一旦数据库开启 WAL 模式（见下文并发问题），SQLite 只读连接仍需访问同目录下的 `-wal` 和 `-shm` 伴生文件，会被 `--permission` 直接拦死。


2. **与 PenguinHarness 自身 Trace 格式和目录模型的多处失配**
* **字段漏采**：对照官方 `trace-bytes.jsonl`，`src/runtime/adapters/penguin.ts:39` 只索引了 `[p.text, p.output, p.arguments]`，漏掉了 `thinking` 消息的 `payload.thinking`、工具调用的 `payload.name`（搜工具名如 `exec_command` 搜不到）、以及 `subagent` 指针事件与 `hook` 事件。
* **默认根目录硬编码**：`src/runtime/adapters/penguin.ts:9-16` 只扫描 `default_project / default_agent`，多 Project / 多 Agent 部署下 `syncWorkspace()` 会漏掉所有非默认 Agent 的历史。`src/runtime/hook.ts:11` 用 `dirname(dirname(trace_path))` 硬拆两层目录作为 `root`，路径布局一变游标主键就会错位。
* **Workspace 边界判定过严且在目录删除后失效**：`src/runtime/store/scope.ts:7-13` 用 `relative(realpathSync(candidate), workspace) === ''`。问题有三：
1. PenguinHarness 临时 workspace（`workspaces/tmp-<8hex>`）或已清理的历史目录在 `realpathSync` 时直接抛 `ENOENT`，被 `catch` 吞成 `false`，历史记录静默丢失；
2. 严格相等判定不支持 monorepo 子目录与根目录之间的归属匹配；
3. macOS/Windows 大小写不敏感路径未统一用 `realpathSync.native`，容易和 `foundation.ts:70-75` 的 `normalize` 结果产生漂移。




3. **外部 Harness 适配与 Obelisk 契约落差**
* **Claude 子会话在 Workspace 模式下被静默丢弃**：`src/runtime/adapters/claude.ts:18` 的 `ownerFile` 只处理 `.json` sidecar；对于 `<sid>/subagents/.../agent-*.jsonl`（通常不带 `cwd`，如 `test/compare-obelisk.mjs:52`），`fileProject()` 返回 `null`，在 `trace.ts:146` 被直接跳过。
* **工具文件路径提取过于狭隘**：`src/runtime/adapters/tools.ts:25` 只认 `['read', 'edit', 'write', 'notebookedit']` 且只认 `input.file_path`，Codex 的 `apply_patch`、PenguinHarness 的工具以及使用 `path`/`filePath` 参数的适配器全军覆没。
* **DSH 未来版本硬拒 + 非空断言**：`src/runtime/adapters/dsh.ts:50-51` 对 `version > 4` 直接抛错，且 `generation.exec(basename(segment))!` 用了非空断言，传入非标准文件名会直接 `TypeError`。
* **Query Runtime 检索语义与 `search()` 分裂**：`src/runtime/primitives.ts:12-14` 的 `fts()` 直接查原始 `records` 表，**完全绕过了 `logical_records`（DSH 种子去重）和 `retrieval_policy`（hidden/duplicate/meta 过滤）**；而 `trace.ts:227-229` 的 `search()` 却带了过滤。Agent 写 `query` 脚本用 `fts()` 会搜出大量 Codex 重复消息、隐藏的 `<environment_context>` 和 DSH 继承自父会话的种子副本。
* **覆盖范围缺口**：相对 Issue #91 的目标，当前只有 4 个 adapter（缺 Copilot、Kiro、OpenCode、Kimi 等），且 Stage 2 的分层 Graph View 尚未实现（仅预留了 `ingest_changes` 水位表）。



---

### 二、容错面（Fault Tolerance）

1. **【P0】遇到崩溃断行或空白行直接整文件回滚，违背 PenguinHarness Trace 容错契约**
* PenguinHarness 官方 `writer.ts` 的恢复机制明确约定：进程崩溃留下截断行后，恢复写入时会在末尾补一个 `\n`（偶尔还会产生空行）继续追加，**读端必须跳过损坏行和空行，保留后续合法记录**。
* 但 `src/runtime/adapters/contract.ts:66-70` 遇到任意一行 `JSON.parse` 失败（包括空行）就立刻 `throw`；`src/runtime/store/trace.ts:197` 捕获后执行 `ROLLBACK TO trace_file` 并卡住游标。结果是：**一个活跃会话只要发生过一次崩溃断行，后续所有新对话都会永久导入失败**，且每次 `refresh` 反复报错重跑。
* `src/runtime/store/scope.ts:20` 的 `fileProject` 也复用 `lines()`，同样会被文件前部的单条坏行打断。


2. **【P0】未启用 WAL + 只读连接缺 `timeout`，并发读写极易 `SQLITE_BUSY**`
* 全仓库没有一处开启 `PRAGMA journal_mode = WAL;`。
* `src/runtime/run.ts:6`、`src/runtime/cli.ts:41`、`src/runtime/store/refresh.ts:25` 打开连接均未设置 `timeout`（默认为 0）。在默认 `DELETE` 日志模式下，只要 `hook.ts`（`user_prompt` 钩子）正在写库，并发的 `query` 或 `search` 会瞬间因 `SQLITE_BUSY` 失败，完全没有等待重试。


3. **【P1】Hook 入口裸跑无兜底、事务回滚二次抛错、解压无上限**
* `src/runtime/hook.ts:7` 直接 `JSON.parse(readFileSync(0, 'utf8'))` 且无 `try/catch`。stdin 为空、非 JSON 或文件瞬态不可读时，钩子直接非零退出污染主链路。
* `src/runtime/store/refresh.ts:17` 在 `catch` 中无条件执行 `db.exec('ROLLBACK')`，未先判断 `db.isTransaction`；若 `BEGIN IMMEDIATE` 本身失败或事务已被 SQLite 自动回滚，会抛出二次异常掩盖根因。`cli.ts:45-49` 的 `migrate` 则完全没有失败回滚。
* `src/runtime/store/delta.ts:42` 和 `sources.ts:11` 对 `.zst` 文件直接 `zstdDecompressSync` 整包解压，没有任何解压体积上限，遇到损坏流或高压缩比炸弹直接 OOM。


4. **【P1】输入校验与沙盒边界漏洞**
* `src/runtime/primitives.ts:16` 的 `fts(expression)` 直接透传给 `MATCH ?`，不像 `trace.ts:231` 做了转义；传入含 `-`、`:`、未闭合引号的字符串会直接炸 `fts5: syntax error`。
* `src/runtime/archive.ts:71-80` 的 `resolveRef` 遇到 `obelisk://workflow/` 直接查 `workflow_refs`，在从未导入过 Claude 数据的库上会抛出原生 SQLite `no such table` 异常。
* `src/runtime/query.ts:17` 的 `--permission` 仅限制了文件系统和子进程，**Node 权限模型默认不阻止网络访问（`fetch`/`http`）**；同时 `run.ts:16` 允许 `SQLITE_RECURSIVE`，恶意或失控脚本可通过递归 CTE 在 60s 内打满 CPU/内存。



---

### 三、性能面（Performance）

1. **【P0】`syncWorkspace()` 无“阴性缓存” + 每文件一次独立写事务/fsync，查询延迟随历史文件数线性爆炸**
* 调用 `node query.mjs script.mjs` 时，`query.ts:37` 会触发全量 `syncWorkspace()`，同步递归遍历 4 个 Harness 的全部历史目录。
* **重复扫描非当前 workspace 的文件**：`trace.ts:143-150` 对不属于当前 workspace 的文件不写 `file_offsets`，所以**每一次查询都会重新打开、读取、解析（`.zst` 甚至整文件解压）所有其他项目的全部历史文件**。几千个跨项目会话就能把单次查询拖到秒级甚至超时。
* **0 变更也要疯狂写盘**：`trace.ts:124-131` 在判断文件是否变更或是否属于当前 workspace **之前**，就对每个文件执行 `SAVEPOINT trace_file` + `DELETE FROM import_issues` + `RELEASE trace_file`。在顶层未开启事务（第 87 行已提前 `COMMIT`）且非 WAL 模式下，每个未变更的文件都会触发一次独立写事务与磁盘 fsync。


2. **【P0】`foundation.ts` 单会话导入退化为 $O(M^2)$**
* `src/runtime/store/foundation.ts:77`：每插入一条带 `projectPath` 的记录（Claude Code 每行都有 `cwd`），都会执行 `orphaned.get(source, id)`（`SELECT 1 FROM records WHERE source=? AND session=? AND project_path IS NULL AND stable_ref IS NOT NULL LIMIT 1`）。
* 因为 `records` 上只有 `(source, session, segment, start)` 索引，不含 `project_path`，SQLite 每次都要扫描该会话已插入的全部前序行来确认没有 `NULL`。一个 5,000 行的会话导入要做 $1250$ 万次行扫描。用内存 `Map<string, boolean>` 跟踪本批次或基于 `sessions.project_path IS NULL` 判断即可降为 $O(1)$。


3. **【P1】无 `LIMIT` 的全量 FTS 关联 + 视图内高频 JSON 解析 + N+1 查询**
* `src/runtime/store/trace.ts:227-231` 的 `search()` **没有 `LIMIT**`，且需要和 `logical_records`、`retrieval_policy` 做 JOIN 后全局 `ORDER BY`。搜高频词会把数万条 `body` 全量拉进 JS 堆内存。
* `src/runtime/dsh-seeds.ts:13-31` 的 `dsh_seed_bounds` 和 `logical_records` 在视图里对 `CAST(raw AS TEXT)` 反复调用 `json_extract` 且无物化索引，DSH 记录一多查询就会明显变慢。
* `src/runtime/archive.ts:62-67` 的 `expand()`（`session` 类型）先查 locator 列表，再在循环里逐条调 `resolve()`，形成典型的 **N+1 查询**，且 `select()`（`types.ts:116`）每次调用都在重新 `db.prepare()`，无语句缓存。
* `src/runtime/store/trace.ts:127, 205`、`claude-workflows.ts:32, 39`、`dsh.ts:21, 31` 也在文件/记录循环内反复 `db.prepare()`。


4. **【P1】存储双倍膨胀与 `fileProject` 大行退化**
* `records.raw` 原样存了包含 base64 图片和超大 tool output 的完整 JSONL，`messages` FTS5 虚拟表又独立拷贝了一份全量 `body`（未用 contentless 或剥离超大噪声负载），磁盘体积接近源文件的 2x~3x。
* `src/runtime/store/scope.ts:34-38` 的 `fileProject` 遇到单条超大行（如几十 MB 的 base64）时，每读 64KB 就把整个 `pending` 做一次 `Buffer.concat` 全量拷贝，退化为 $O(L^2 / 64\text{KB})$。
* 只读旧库在 `trace.ts:224` 每次 `search()` 都会触发 `prepareSemantics(db, true)` 全表重建 `TEMP` 表并逐行 `JSON.parse` + SHA-256。



---

### 四、建议修复优先级

| 优先级 | 缺陷 | 最小修复方向 |
| --- | --- | --- |
| **P0** | 断行/空行导致整文件永久卡死 | `lines()` 跳过空行，坏行记录到 `import_issues` 并推进偏移继续解析后续行 |
| **P0** | 缺 WAL & 读连接无 `timeout` | 建库时启用 `WAL` + `busy_timeout`，所有只读连接加 `timeout`；`query.ts` 放行数据库所在目录而非单文件 |
| **P0** | `syncWorkspace` 重复扫非本目录文件 + 0 变更 fsync | 先检查 `(size, mtime, ino)` 缓存（含非本 workspace 的阴性缓存），确认有增量再开事务/写库；批量文件合并事务 |
| **P0** | `foundation.ts` 单会话 $O(M^2)$ 扫描 | 仅当 `sessions.project_path` 首次从 `NULL` 变为非空时执行一次 `assign`，取消逐行 `orphaned` 查询 |
| **P1** | `fts()` 绕过过滤视图 & 缺转义/上限 | `fts()` 改走 `logical_records` + `retrieval_policy`（可提供 `includeMeta` 开关），给 `search()` 加默认 `limit` |
| **P1** | Penguin/Claude 漏采与 Hook 裸崩 | `penguin.ts` 补 `thinking`/`name`，`claude.ts` 修复 subagent `ownerFile`，`hook.ts` 加顶层异常捕获 |

如果你准备基于这份代码提 PR，我可以按上述 P0 列表直接帮你先写失败复现测试（断行恢复、并发读写、大历史目录扫描、长会话 $O(M^2)$），再逐个收敛修复。