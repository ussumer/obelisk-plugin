---
name: history-research
version: 2026.12.08.1
description: 用 JS 和 SQLite 检索当前工作区的 Penguin、Codex、Claude Code 和 DSH 原始会话，追溯决策、工具结果和跨月变化。
---

在目标工作区根目录写一个默认导出函数的 `.mjs`，运行 `node <本 Skill 目录>/scripts/query.mjs ./review.mjs`。运行器先增量同步归属该工作区的日志，再用一个只读事务执行查询。查询已授权的显式归档时，在脚本参数前加数据库路径。

```js
export default ({ fts, resolve, toolChain }) => {
  const [hit] = fts('SQLite', { limit: 1 });
  if (!hit) return [];
  const decision = resolve(hit.stable_ref).toString('utf8');
  const id = decision.match(/call_\d+/)?.[0];
  return { decision, ref: hit.stable_ref, workflow: id ? toolChain(hit.source, hit.session, id) : [] };
};
```

- `sql(statement,...bindings)` 执行参数化 SQL。查 `sessions` 的来源、项目、分支与起止时间。查 `records` 的时间、role、speaker、stable_ref 和原文。跨月查询用带时区的半开区间。
- `fts(expression, {limit, projectPath, includeHidden, includeMeta})` 接受 FTS5 表达式，默认上限为 20。先按可见性和可选的项目路径筛选，再按相关性和入库顺序取 limit 条。两次真实发言即使字节相同，也有各自的引用。
- `sessionWindow(ref, before, after, options)` 在同一来源、会话和项目中按原始分段与字节位置取邻居，默认前后各 3 条。两侧只计符合可见性规则的记录，审批等没有全文正文的上下文也可返回。已知但本次不可见的锚点返回空数组，未知引用报错。
- 两个原语默认只看逻辑记录中的普通可见记录。`includeHidden: true` 包含 hidden 和 duplicate，`includeMeta: true` 包含元信息；一行同时具有两类标记时要同时开启。选项始终限于 DSH 活动代际的自身记录。
- `resolve(stable_ref)` 校验并返回整条原始 Buffer，包括行尾。已知的隐藏行、继承种子或旧代际引用仍可取证。`toolChain(source,session,...callIds)` 按调用 ID 获取调用链引用。
- `ingest_changes` 按 `WHERE seq > ? ORDER BY seq LIMIT ?` 分页，水位记录原始发布顺序。消费原始变更流时，建节点或边前应在当前快照重新核对候选与邻居的可见性。可用 `sessionWindow(ref, 0, 0)` 核对记录引用；迟到事件可能改变先前镜像的可见性。

以下脚本用默认可见性提取候选、读取邻居，并保存支持每条关系的原文引用：

```js
export default ({ fts, sessionWindow, resolve }) =>
  fts('"decisionword" OR nativeword').map(hit => ({
    ref: hit.stable_ref,
    evidence: resolve(hit.stable_ref).toString('utf8'),
    neighbors: sessionWindow(hit.stable_ref, 1, 1)
      .filter(row => row.stable_ref !== hit.stable_ref)
      .map(row => ({ ref: row.stable_ref, evidence: resolve(row.stable_ref).toString('utf8') })),
  }));
```

## 从图概览下钻到原文

按问题选择入口。精确锚点、具体报错、已知项目或文件名的点查直接使用 Stage 1：用 `fts` 定位命中，用 `resolve` 核对相关原文；需要追踪工具调用时用 `toolChain`。

默认使用上面的 Stage 1 查询。仅在用户明确选择实验性 Graph View 时使用本节命令。

在图模式下，有具体目标词、实体或主题时，直接用 `searchGraph(query, { limit: 5 })` 定位图节点。用命中的 topicId 或主张 ID 查询 `claimHistory`，用节点 ID 和 `linkedMemories` 追查依赖。仅对需要核实的最终版本、有争议或存在证据缺口的引用调用 `drillDown` 和 `resolve`。全景鸟瞰使用 `graphOverview({ limit: 6 })`，每栏最多 20 项，不支持翻页。

宿主侧使用 `node "$SKILL/scripts/cli.js" graph build` 构建图索引。将 `build` 换成 `refresh` 可刷新索引，`status` 可查看状态，`extract` 可抽取主张和关系，`crystal` 后接子命令可管理结晶。

在当前工作区使用图时运行下列命令。将 SKILL 替换为已安装的 history-research 目录。随包示例默认列出可选主题。将主题名或 ID 放在 -- 后，可追踪其变更和受影响的计划；第二个可选参数是用于原文回退的 FTS 查询。

~~~sh
node "$SKILL/scripts/query.mjs" --graph "$SKILL/examples/downstream.mjs"
node "$SKILL/scripts/query.mjs" --graph "$SKILL/examples/downstream.mjs" -- "$TOPIC" "$FTS_QUERY"
node "$SKILL/scripts/query.mjs" --graph /path/to/history.sqlite ./review.mjs
node "$SKILL/scripts/query.mjs" --snapshot /path/to/frozen-phase ./review.mjs
~~~

默认工作区先同步 Stage 1；显式 --graph DATABASE 只读打开已绑定归档，图由宿主选择同目录的 graph.sqlite。--snapshot 从 M3 的 phase.json 固定两库，跳过同步。归档摘要、绑定或截止不可核实时停止；仅图损坏时仍可使用该阶段经过核对的原库。图模式和原文模式均不调用模型。

查询函数接收原有五个原语，以及 graph 和 graphStatus。graphStatus.status 为 ready、lagging 或 fallback。图不可用时 graph 为 null，graphStatus.reason 说明缺图、格式不兼容、绑定不符或前缀分叉等原因。滞后时查看 processed、extracted 和 head，通过 fts 找候选，再用 sessionWindow 和 resolve 查原文。冻结原库的回退仍受同一份物理快照约束。原有查询命令不申请图文件权限。

| 原语 | 用法 |
| --- | --- |
| graph.searchGraph(query, options) | 使用 graph_fts 检索 topic、subject、statement、实体名和结晶结论。默认返回相关性最高的 5 个节点，最多 20 个，可按 kind、after、before 筛选。旧版冻结快照使用文本匹配。 |
| graph.graphOverview(options) | topics 列出主题 ID 和计数，confirmed 和 unreviewed 分别列出当前已确认和待审阅的结晶，staleCount 统计已过期的结晶版本，disputes 列出挑战和冲突。概览还报告覆盖缺口、空扫描和水位。指定 after 或 before 时，excludedUnknownTime.evidence 和 excludedUnknownTime.claims 分别统计因时间未知而排除的证据和主张数量。 |
| graph.claimHistory(id, options) | 输入版本 ID、主题 ID 或主题文字，得到按事件时间排列的 versions 和带理由、证据指针的 relations。replaces、challenges 从旧版本指向新版本。 |
| graph.linkedMemories(id, options) | type 过滤关系；direction 可取 out、in、both。depends_on 从依赖项指向先决项，所以查下游用 in。hops 默认为 1，最多 6。指定 target 时返回有界子图内的一条最短路径和中间节点；查看 truncated、boundaries 和 edges.nextCursor 判断是否读全。一次搜索最多检查并返回 256 条不同的边。 |
| graph.drillDown(id, options) | 支持版本、边、实体或结晶 ID。evidence 给出支持、反驳、佐证或测量来源。stable_ref 用 resolve 读取；ref_type 为 record 时可接 sessionWindow，为 workflow 时直接 resolve 精确版本。path 为解码后的 JSON 路径，start/end 是返回摘录在该字段中的 UTF-16 半开区间，field.slice(start, end) 可逐字还原 excerpt。摘录最多 160 个代码单元，并保留完整 Unicode 码点；发生截断时，fullEnd 给出完整证据的右端点。来源调用可以仅指向整条记录。missing 给出缺口。 |
| graph.graphSql(statement, ...bindings) | 在同一图快照执行参数化只读 SQL，例如 graph.graphSql('SELECT id,subject FROM claim_version WHERE topic=?', topic)。原库 sql 使用另一只读连接。两者均拒绝写入和 ATTACH。 |

时间筛选使用 UTC 半开区间 after、before。恢复某阶段当时的审阅状态使用 --snapshot。概览和搜索仅返回 Top-N。历史、关系和下钻查询默认 10 项，范围 1–100。历史查询按分栏传回游标，例如 {limit: 10, cursors: {versions: nextCursor}}；关系和下钻使用 cursor。翻页时保留其余查询条件。工作区、阶段、水位或审阅已变化时应重新取第一页。图 SQL 面向整个已绑定快照，时间过滤由 SQL 指定。
