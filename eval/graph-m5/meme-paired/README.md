# MEME 软件项目的配对实验

使用三个发布变体共有的 20 个软件项目（sw_001 至 sw_020），比较同一批 145 道变更后问题在无填充和 32K 干扰两种条件下的表现。主实验共 290 对、580 次独立 reader 作答。Obelisk 1964613，安装产物 Node 26.13.1。读者和模型裁判均为 deepseek-v4.1-flash，采用上游各任务的 after 判定。ER 使用上游确定性匹配。没有运行 before 阶段，不计算官方 real/trivial pass 拆分。

## 主实验

|条件|A 答对|B 答对|仅 A|仅 B|上下文逐字相同|完整图库|有回执的建图 tokens|
|---|---:|---:|---:|---:|---:|---:|---:|
|nofiller|59/145|57/145|4|2|145|0/20|1,569,937|
|filler32k|54/145|50/145|6|2|145|0/20|975,232|

两组均按实际检索状态答题。独立 reader 和 judge 即使在相同输入下也可能给出不同结果。逐题状态、命中路径、最终原文引用、判定和用量见 results.json。

|条件|题型|题数|A 答对|B 答对|
|---|---|---:|---:|---:|
|nofiller|Abs|28|7|7|
|nofiller|Agg|20|9|8|
|nofiller|Cas|37|3|3|
|nofiller|Del|20|1|0|
|nofiller|ER|20|19|19|
|nofiller|Tr|20|20|20|
|filler32k|Abs|28|9|7|
|filler32k|Agg|20|5|5|
|filler32k|Cas|37|3|2|
|filler32k|Del|20|1|0|
|filler32k|ER|20|20|20|
|filler32k|Tr|20|16|16|

## 仅使用已通过校验的前缀提案

在独立数据库副本中复用真实模型的已验证缓存，缺失的包不生成主张或关系。原始历史仍完整。读回与主实验完全相同的检索程序，证据相同的题复用 A 的答复与判定，证据改变的题重新答题与评分。此诊断仅反映部分图。

|条件|主张|关系|选入图证据的题|上下文改变|A 答对|部分图答对|仅 A|仅部分图|
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|nofiller|420|465|43|5|59|59|0|0|
|filler32k|347|316|12|9|54|54|0|0|

另外在预先举例的 sw_001 上关闭 provider 推理模式、用原生产校验器单独诊断。两档的首包都返回了 edges 数组，缺少协议要求的 relations 和 dependencies；两个请求共 5,970 tokens，未完整发布。

主实验 40 份图库最终中止的原因分别为 26 次输出截断、12 次连接失败或超时、2 次返回结构不符。已知建图用量合计 2,545,169 tokens；另有 54 次尝试无用量回执。部分图只覆盖已通过校验的包：进入过这些包的原始消息分别为 127/1,082 和 34/3,460。同一原文既可由关系找到，也可由全文搜索找到。两档合计有 14 题加入了原本没选到的证据，14 题的答对或答错均未改变。

## 重现与证据

原始 MEME 数据和代码的版本、输入文件的 SHA-256 在证据包的 manifest.json。模型提案和用量保存在每个主实验图的 extraction_attempt 表；已知成本不含没有用量回执的请求。数据适配只发送原始对话、角色和时间。分包离线计数见 plans.json。

从本目录解包 evidence.tar.gz 到空目录，运行以下离线复核。verify.py 需要本地安装 tiktoken 和 openai（仅供加载上游评分模块），并可读取 /mnt/c/dev/penguin/benchmarks/memory/MEME 的冻结数据。

```sh
out=$(mktemp -d)
tar xzf evidence.tar.gz -C "$out"
python summarize.py "$out" "$out/recount.json" >/dev/null
cmp results.json "$out/recount.json"
python verify.py "$out" results.json
```

重新实发时，先指定 MEME_RUNNER（安装包中的 query.mjs 路径）和 OBELISK_EXTRACT_KEY_FILE，使用全新输出目录。先执行 prepare.py，再执行 build.py、trials.py；cache-study.py 和 diagnostic.py 各写入独立目录。完整实验协议见 protocol.md。
