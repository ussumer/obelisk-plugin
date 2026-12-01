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
- `fts(expression,{limit,projectPath})` 在已索引正文中搜索。控制消息、镜像及继承记录也可命中。用当前 workspace、来源和说话者判断归属。
- `resolve(stable_ref)` 校验并返回整条原始 Buffer，包括行尾。`sessionWindow(ref,before,after)` 返回同会话的相邻记录。`toolChain(source,session,...callIds)` 返回调用、审批和结果的引用。
- `ingest_changes` 提供已提交的增量。用 `WHERE seq > ? ORDER BY seq LIMIT ?` 翻页。作答时分别给出决策与支持它的原文引用。
