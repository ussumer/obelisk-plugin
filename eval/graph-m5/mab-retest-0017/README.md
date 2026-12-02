# 0017 后的八题配对复测

基线 0603c9a，生产实现 71d68f3。Node 26.13.1，Penguin 0.2.20 安装入口。沿用 0016 的同一公开来源、全部 455 条事实、题 no1 至 no8、固定两轮检索、每题最多 5000 个上下文 tokens。两个 reader 均重新作答。主指标为官方 Conflict Resolution 的 substring_exact_match。

本轮生产抽取使用明确指定的 dsflash 和 16384 输出预算，最多 128 次请求。遇到抽取失败即停止建图，B 按实际可用状态继续。reader 沿用原预算；试跑期间不改提示、问题、检索策略或打分。build.py 复用旧驱动，只向抽取宿主传递新版配置。

## 实测结果

完整历史离线分包需要 152 包；已发出的前缀与真实请求的证据逐项相等。前 11 个响应已缓存，第 12 次请求发出后由宿主中止，未取得该次计费回执。未继续发送其余确定无法在 128 次内完成的请求。建图发布 0 条主张和 0 条边，B 八题实际回退。两组 reader 仍分别独立调用。

|题|金标|A|B|
|---|---|---|---|
|1|Rodez|Rodez|Rodez|
|2|Italy|UNKNOWN|UNKNOWN|
|3|Russellville|UNKNOWN|UNKNOWN|
|4|rugby|American football|American football|
|5|Baldwin Wallace University|University of Bucharest|University of Bucharest|
|6|France|France|France|
|7|Oceania|Europe|Asia|
|8|North America|Europe|Europe|

A 组官方主分 25.0%，F1 29.17%，reader 总用量 5401 tokens。

B 组官方主分 25.0%，F1 29.17%，reader 总用量 5401 tokens。

证据包内含真实请求及回执、两库、逐题轨迹、编号映射及离线分包明细。解包后使用上一轮 mab-pilot/score.py 传入解包目录和本轮 results.json 即可独立复算。

## 计划侧独立复核

从 a9fc718 的证据包重新解包，用原 score.py 和固定版本的官方 scorer 离线复算，455 条原文、两份冻结库及 16 次 reader 输入与结果均通过。已发 12 次请求的证据引用与保存的 152 包计划前缀逐包一致，计划覆盖 455 个不同事实引用。11 份建图回执共 118505 tokens，第 12 次用量未知。八题两臂获得相同证据，B 的八条状态均为 extraction_unavailable。两轮 2/8 都是全回退条件下的得分，尚无成功发布图的配对结果。
