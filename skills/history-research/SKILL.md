---
name: history-research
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
