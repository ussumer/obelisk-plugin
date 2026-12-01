---
theme: default
title: Agent 如何用历史做 research
info: 为什么 agent history 应该成为 memory infra
aspectRatio: 16/9
canvasWidth: 980
colorSchema: light
layout: stage
scene: cover
transition: fade
fonts:
  sans: Host Grotesk, Noto Sans SC
  serif: Newsreader
  mono: DM Mono
  weights: '400,500,600'
  provider: google
defaults:
  layout: stage
  transition: fade
htmlAttrs:
  lang: zh-CN
drawings:
  persist: false
---

# Agent 如何用历史做 research

<p class="lead">为什么 agent history 应该成为 memory infra</p>
<p class="by">Yuu</p>

<!--
画面：中间那条线就是全部历史。先不解释它是什么。
-->

---
scene: open
clicks: 2
---

<div class="act">00 · 开场</div>

# 今天，我们会让 agent 去找需要的历史

::beats::

<Beat at="1">agent 不再只是被注入记忆，它会自己主动去查</Beat>
<Beat at="2">问题变成，建立什么样的结构，是最有利于 agent 查询的</Beat>

<!--
画面：写下来的历史散开，成了一桌纸。
[click] agent 拿着镜片看其中一张，镜片里是真实的对话。
它不再只是被动接收注入的记忆，它会主动去查过去发生了什么。

[click] 所以问题变了：不是“给 agent 记什么”，而是“给它一个什么样的地方去查”。
先看最朴素的答案能走多远。
-->

---
scene: tangle
clicks: 3
---

<div class="act">01 · 历史检索层</div>

# 此前，我们给 agent 做「memory」，只是一种类比

::beats::

<Beat at="1">想到什么好，就加什么结构</Beat>
<Beat at="2">没有人从第一性原理推过一遍</Beat>
<Beat at="3">原文被这个结构忽视，我们叫它「memory」</Beat>

<!--
画面：还是那一桌纸。
[click] 抽取、摘要、画像、向量库……每一个单看都有道理。纸上的字被一行行抽走。

[click] 它们之间怎么连，是人想出来的，不是推出来的。
没有人从“agent 到底需要什么”出发，把整个 memory 架构推一遍。

[click] 最后剩下的是加工过的东西。纸是白的，原话已经找不到了。
memory 在这里作为一个类比，有一段时间大家都认为 memory 不需要记录原始事实，因为人的 memory 就是这么工作的。
-->

---
scene: strip
clicks: 3
---

# 如果简单一点呢？

::beats::

<Beat at="1">在原始历史上建立检索层，时间是自然标度</Beat>
<Beat at="2">agent 在检索层上进行检索</Beat>
<Beat at="3">「上次为什么这么写」，agentic research 可以直接得到答案</Beat>

<!--
[click] 一个个划掉，字回到纸上。然后纸按写下来的顺序排成一条线：原生 log 原样不动，这就是一阶段的全部。

[click] Obelisk：跨 harness 的 session 检索层，只建索引。agent 自己去搜。

[click] “上次为什么这么改”从一个修辞问题，变成一条查询。
镜片里是 Codex 审查 PR 83 时的那句实测。
-->

---
scene: obelisk
clicks: 1
---

::mid::

<div class="full">
  <Notes :at="0" :zoom="1" :until="99" />
  <Beat at="0" class="caption">让 Codex 用 Obelisk 回顾整个开发过程</Beat>
  <Beat at="1" class="caption">结论都带着出处</Beat>
</div>

<!--
这一层我们做出来了，叫 Obelisk：跨 harness 的 session 检索层，原生 log 原样不动，只建索引。
我让 Codex 用 Obelisk skill，回顾 Obelisk 自己一个月的开发轨迹。这是它交出来的 notes.md 的第一条。

[click] 每一个可复盘的点，它都给了依据：哪个 session、哪条 message、哪次 workflow。
prompt 里完全没有要求出处。它只是用了历史本来就有的结构。

下一页：它到底是什么。
-->

---
scene: repo
clicks: 5
---

::mid::

<div class="full">
  <Repo :at="0" />
  <Beat at="5" class="caption">这就是 Obelisk</Beat>
</div>

<!--
时间线退下去，五张纸摊开：地址和 star、它读哪些 harness、人怎么问、agent 怎么查、这个做法的出处。

[click] 拿起第一张：它读哪些 harness 的历史。十一个，全在这。

[click] 拿起第二张：人怎么用。在任何一个 harness 里打 /obelisk，后面跟一句人话。五个问题一行行打出来。

[click] 拿起第三张：agent 怎么查。它自己写一段 JS，跑完读结果。没有固定的查询接口。

[click] 拿起第四张：这个做法的出处，CodeAct。用可执行的代码把 agent 的动作统一成一个动作空间。

[click] 最后拿起来的是地址、名字和 star。这就是 Obelisk。开源，AGPL-3.0。（这一帧留给大家拍照。）
-->

---
scene: wins
clicks: 3
---

# 在召回率方面，The bitter lesson 的胜利

::mid::

<div class="papers">

<Paper at="1" stamp="arXiv:2610.30755v1  [cs.AI]  22 Oct 2026" title="Is Complex Agentic Memory Always Needed? Naive RAG Is Stronger Than We Thought" authors="Zhengye Bao, Shengtao Zhang, … Minnan Luo" note="7 组 bench，有 6 组取得第一">
<p><b>Abstract.</b> … <span v-mark="{ at: 1, type: 'underline', color: '#2a4bd0', multiline: true, strokeWidth: 1.2 }">Raw-RAG ranks first among the compared memory systems in six of seven benchmark–model settings</span> …</p>
<table>
<caption>Tables 3–4 (excerpt). Overall accuracy, %.</caption>
<thead><tr><th>Benchmark</th><th class="num">Raw-RAG</th><th class="num">best memory</th></tr></thead>
<tbody>
<tr><td>LoCoMo</td><td class="num"><span v-mark="{ at: 1, type: 'circle', color: '#2a4bd0', strokeWidth: 1.2, padding: 3 }">89.07</span></td><td class="num">86.76</td></tr>
<tr><td>LongMemEval</td><td class="num">87.53</td><td class="num">87.40</td></tr>
<tr><td>MEME</td><td class="num">39.30</td><td class="num">37.06</td></tr>
<tr><td>MemoryAgentBench</td><td class="num">48.32</td><td class="num">43.84</td></tr>
</tbody>
</table>
</Paper>

<Paper at="2" stamp="arXiv:2610.34073v1  [cs.CL]  25 Oct 2026" title="Memory Tax: Dissecting the Net Value of Agent Memory" authors="Xuan He, Sining Zhoubian, … ChengXiang Zhai" note="最好的 memory 系统，表现不如朴素 RAG 追加一轮">
<p><b>Abstract.</b> … we find <span v-mark="{ at: 2, type: 'underline', color: '#2a4bd0', multiline: true, strokeWidth: 1.2 }">many dedicated memory systems underperform naive RAG in many cases, indicating a negative net value.</span> …</p>
<table>
<caption>Table 1 (excerpt). LongMemEval-s, GPT-5.6 Luna.</caption>
<thead><tr><th>System</th><th class="num">Acc.</th></tr></thead>
<tbody>
<tr><td>RAG (2rd)</td><td class="num"><span v-mark="{ at: 2, type: 'circle', color: '#2a4bd0', strokeWidth: 1.2, padding: 3 }">90.0</span></td></tr>
<tr><td>A-Mem</td><td class="num">84.0</td></tr>
<tr><td>SimpleMem</td><td class="num">84.0</td></tr>
<tr><td>RAG (1rd)</td><td class="num">82.0</td></tr>
<tr><td>PlugMem</td><td class="num">70.0</td></tr>
</tbody>
</table>
</Paper>

<Paper at="3" stamp="arXiv:2610.41172v1  [cs.IR]  30 Oct 2026" title="Context as Infrastructure: Knowledge Compilation for Retrieval in Agentic Systems with Harnesses" authors="Zhichang Yu, Baining Cao, … Yingfeng Zhang" note="只用 BM25 和 grep，和经典 memory 结构无明显差异">
<p><b>Abstract.</b> … <span v-mark="{ at: 3, type: 'underline', color: '#2a4bd0', multiline: true, strokeWidth: 1.2 }">answers 85% of BrowseComp-Plus and reaches 91% on the multi-hop FRAMES benchmark</span> … The harness solves accuracy. …</p>
<table>
<caption>Table 1 (excerpt). Compiled artifacts on FRAMES.</caption>
<thead><tr><th>Artifact</th><th>Measured effect</th></tr></thead>
<tbody>
<tr><td>PageIndex outline</td><td>acc. neutral to negative</td></tr>
<tr><td>Entity-relation graph</td><td><span v-mark="{ at: 3, type: 'circle', color: '#2a4bd0', strokeWidth: 1.2, padding: 3 }">acc. neutral</span></td></tr>
<tr><td>LLM wiki</td><td>acc. neutral</td></tr>
<tr><td>Claim-leaf tree</td><td>acc. neutral; tokens −38%</td></tr>
</tbody>
</table>
</Paper>

</div>

<!--
这一步现在已经不是我们一家的判断。

[click] Is Complex Agentic Memory Always Needed? 原始历史上的朴素检索，7 组设置里 6 组第一。
把原文抽成原子事实，准确率掉 19.62 个点。

[click] Memory Tax：在最强的被测模型上，所有 memory 系统都低于“允许多搜一轮的朴素 RAG”。
维护是最贵的部分。

[click] Context as Infrastructure：只用 BM25 和 grep 的 harness，已经把准确率问题基本解决。
-->

---
scene: foundation
clicks: 1
---

::mid::

<Clip :marks="{ s1: 1 }">把对话原文的检索当作 Claude 记忆的地基，也是合理的。</Clip>

<!--
Anthropic 上周的文章也是这么说的。

[click] 画线。地基这件事，行业已经达成共识。（这句只说，不上屏。）
-->

---
scene: scale
clicks: 3
---

<div class="act">02 · Scale</div>

# 对朴素检索继续 Scale 呢？我们的观点

::beats::

<Beat at="1">对大规模数据而言，full text search 命中的范围有限</Beat>
<Beat at="2">一次检索的结果无法被之后复用，下次需要重新再做一遍</Beat>
<Beat at="3">第一轮检索命中会影响之后检索的倾向</Beat>

<!--
时间线重新散开，又落下来更多的纸。历史变多了，agent 的那个圆没有变大。
agentic search 确实能靠推理补全一切。问题不是它做不到，而是它怎么付费。

[click] 每次只看到命中的那一小块，全貌要靠窗口里的推理拼出来。

[click] 理解只活在这一个 session 的窗口里。下一个 agent、下一次提问，要重付一遍。

[click] 只能从已知的锚点出发。黄圈是它没想到要查、所以永远不会看到的地方。
历史越多，花在“搞清楚有什么”上的窗口越多。
-->

---
scene: fork
clicks: 2
---

<div class="act">03 · 两条道路</div>

# 两种技术路线

::beats::

<Beat at="1">搜索引擎：提升召回率，仍然把 research 放在推理阶段</Beat>
<Beat at="2">基于检索层的 view：提前做一部分 research，并且持续维护</Beat>

<!--
[click] 更好的排序、更强的模型、多查几轮。这是一阶段的自然延续，所有人的第一反应，我们自己也在做。
这条路有数据支持。它省不掉的是每次重新付出的窗口。

[click] 另一条路：在原文上面，预先建一层东西，并且一直维护它。
-->

---
scene: hinge
clicks: 2
---

::mid::

<Clip :marks="{ s1: 0, s2: 1, s3: 2 }" :hero="false">
<Beat at="0" as="span"><span class="tag">一阶段</span>把对话原文的检索当作 Claude 记忆的地基，也是合理的。</Beat>
<Beat at="1" as="span"><span class="tag">二阶段</span>把整理出来的表示（比如 wiki）和检索结合，有时会有效。</Beat>
<Beat at="2" as="span"><span class="tag">真正的工作</span>但 Claude 得花算力维护这些表示，不让它们累积错误和幻觉。</Beat>
</Clip>

<!--
还是那段话。第一句刚才读过，是我们的一阶段。
[click] 第二句是我们的二阶段。
[click] 第三句是二阶段真正的工作。

我们的判断：这笔算力值得花。（这句只说，不上屏。）
检索层做出来之后，历史一多，所有人的第一反应都是把搜索做得更好。这是对的。
但再好的搜索引擎，回答的也是“它在哪”，而 agent 做 research 时先要知道的是“有什么”。
-->

---
scene: rise
view: rise
clicks: 4
---

<div class="act">04 · 一张地图</div>

# Super Graph

<!--
这一页不解释，让它长出来。内容是 Obelisk 自己这一个月的开发历史。

[click] 读过的句子这次留下来：一张卡片是一条结论，带着出处和类型，一根线落回它出处的那次会话。上面那张带框的是从几张卡片合成的 Crystal。
[click] 相邻的话题。有一条 Crystal 同时站在两个话题的卡片上。
[click] 再一个话题：新的卡片压住被它取代的旧卡片，旧的还在。
[click] 退远。七个话题，八条 Crystal，有的话题两条，有的还没有。
-->

---
scene: heights
view: heights
clicks: 3
---

# 同一张图的不同高度

::beats::

<Beat at="1">先看到分布，再花推理预算</Beat>
<Beat at="2">知道有哪些 session 相关，信息是否完全</Beat>
<Beat at="3">如果没有这张图，research 可能会因为没找到相关必要依据而失败</Beat>

<!--
[click] agent 站到上面。有哪些主题、哪里密集、最近什么在变。它可以规划去哪里深挖。

[click] 这个主题下有多少次讨论，我读了几次。在原始历史上搜索的 agent 不知道自己看够了没有。

[click] research 的价值是把两件事连起来，前提是两端同时在视野里。
推理能力再强，也没法对不在窗口里的东西做推理。
-->

---
scene: down
view: down
clicks: 2
---

# 往下，拿到原始历史

::beats::

<Beat at="1">一个 raw session 在 view 上的一条链</Beat>
<Beat at="2">让我们放大看看</Beat>

<!--
[click] Trace 是这张图的最底层。view 加 raw 是同一张图的不同高度。

[click] 沿着线一路下去，落在那句原话上：实测，FSEvents 对持续 append 的文件零事件。
-->

---
scene: evidence
view: evidence
clicks: 4
---

# view 的优势不是更准确的召回

::mid::

<div class="full">
<div class="chart" :class="{ quoting: $clicks >= 4 }">
  <div class="group" :class="{ shown: $clicks >= 1 }">
    <div class="cap"><span>准确率 %</span><span>Anthropic</span></div>
    <div class="row" :class="{ shown: $clicks >= 1, hot: $clicks >= 1 && $clicks < 2 }"><span class="lab">只用 view</span><span class="track"><i style="--w: 68.57142857142857%"></i><b>48</b></span></div>
    <div class="row" :class="{ shown: $clicks >= 1 }"><span class="lab">只搜索原始历史</span><span class="track"><i style="--w: 75.71428571428571%"></i><b>53</b></span></div>
    <div class="row" :class="{ shown: $clicks >= 2, hot: $clicks >= 2 && $clicks < 3 }"><span class="lab">view + 搜索</span><span class="track"><i style="--w: 87.14285714285714%"></i><b>61</b></span></div>
  </div>
  <div class="group" :class="{ shown: $clicks >= 3 }">
    <div class="cap"><span>每次查询要读的 token，准确率持平</span><span>arXiv 2610.41172</span></div>
    <div class="row" :class="{ shown: $clicks >= 3 }"><span class="lab">只用搜索</span><span class="track"><i style="--w: 100%"></i><b>100</b></span></div>
    <div class="row" :class="{ shown: $clicks >= 3, hot: $clicks >= 3 && $clicks < 4 }"><span class="lab">先看 view</span><span class="track"><i style="--w: 62%"></i><b>62</b><em>−38%</em></span></div>
  </div>
  <div class="clipped">
  <Paper at="4" stamp="arXiv:2610.34073v1  [cs.CL]  25 Oct 2026" title="Memory Tax: Dissecting the Net Value of Agent Memory" authors="Xuan He, Sining Zhoubian, … ChengXiang Zhai">
  <p><b>Abstract.</b> … we find many dedicated memory systems underperform naive RAG in many cases, indicating a negative net value. …</p>
  <p>… <span v-mark="{ at: 4, type: 'underline', color: '#2a4bd0', multiline: true, strokeWidth: 1.4 }">make such deviations recoverable</span> …</p>
  </Paper>
  </div>
</div>
</div>

::beats::

<Beat at="1">只用 view，输给只进行搜索</Beat>
<Beat at="2">两个结合起来，才能够有所提升</Beat>
<Beat at="3">赢在读得少，而不在更高的准确率</Beat>
<Beat at="4">所以 view 里要保留可以追溯回原文的途径</Beat>

<!--
一张图，四句话。句子在上面换，图在中间长。

[click] Anthropic：只用 wiki 48%，只用搜索 53%。view 单独拿出来，输。
[click] 两个一起 61%。每个问题还少用约 2 万 token。
[click] Context as Infrastructure：“Compilation is not a better retriever, and it does not need to be.” 准确率持平，token 少 38%。（图上把只用搜索记作 100。）
[click] 图退下去，换成 Memory Tax 的剪报，蓝笔划出那半句：“make such deviations recoverable”，检索时同时回到原始历史。

我们把准确率这个战场让掉。准确率交给地基，view 让 agent 读得更少，看得更宽。
-->

---
scene: upkeep
view: upkeep
clicks: 3
---

<div class="act">05 · 那真正困难的呢？</div>

# 如果 Memory 会过期，不如没有 Memory

::beats::

<Beat at="1">提取会丢信息，维护很贵</Beat>
<Beat at="2">但被测过的都是一次性构建</Beat>
<Beat at="3">没有人测过长期的 memory 维护下，会怎样</Beat>

<!--
view 的价值取决于它是不是当前的。

[click] 行业已经证明了这两件事。Memory Tax 里有的系统光维护就花了上亿 token。

[click] 那些研究测的都是一次性构建。

[click] 历史持续增长、view 持续更新，这是我们站的位置。
Anthropic 给的答案是 dreaming：离线、批量。他们也承认持续检查全部 memory 不现实，建议集中在容易变化的信息上。
我们把这个建议做成了结构。
-->

---
scene: live
view: live
clicks: 4
---

# live-update

::beats::

<Beat at="1">对 view 的更新按时间频率分层</Beat>
<Beat at="2">新结论进来，不直接覆盖旧的</Beat>
<Beat at="3">不让一条新消息轻易推翻旧结论</Beat>
<Beat at="4">更新被控制范围，不需要重写大量内容</Beat>

<!--
[click] 变化快的在下层实时更新，变化慢的在上层慢慢重算。
一个决定是否已被推翻，要立刻知道；有哪些主题，可以隔几天再看。

[click] 新的会话进来，长出一条新的 Unit。先判断它和旧结论的关系：取代、补充、印证、质疑。
旧结论被取代后仍然留在图上，只是不再是“最新”。

[click] 有争议的取代会被降级成质疑。这里只测了一台机器，所以它是 challenges，不是 replaces。
我们在哪里对抗毒化记忆。
live-update 难在更新得稳，快反而容易。

[click] 加一条边、翻一个标志位，用不着重写一页。
wiki 式的页面会膨胀、会互相覆盖、会断链。
-->

---
scene: rot
view: rot
clicks: 2
---

# 我们如何解决 research 过程中的 context rot

::beats::

<Beat at="1">会状态过期，那就及时更新</Beat>
<Beat at="2">上下文窗口有限，让一部分理解活在窗口之外</Beat>

<!--
[click] 长时间 research 中世界在变。agent 每一步读到的都是当前状态，而不是它开工时的快照。

[click] 理解活在窗口之外并且一直是新的，agent 就不用背着它走。
画面：另外三个 agent 出现在画面边上，各自看着图上不同的一条结论。已经形成的记忆不属于哪一个窗口，谁来都能用，不用像第二幕那样每次重新拼一遍。
随时可以放下旧上下文，再从 view 拿起。
-->

---
scene: close
view: close
clicks: 3
---

<div class="act">06 · 尾声</div>

::beats::

<Beat at="1">保留追溯回原始历史的路径，原文不能被丢掉</Beat>
<Beat at="2">值得花算力维护一层 graph view</Beat>
<Beat at="3">Memory 应当更好有利于 agent 进行 research，no negative effect</Beat>

<!--
[click] 这是地基。
[click] 让 agent 看得更宽、背得更少。
[click] 地基要保真，地形要有人维护。
-->

---
scene: end
view: end
clicks: 1
---

::mid::

<div class="full credits">
  <div class="credits-title">谢谢</div>
  <div class="credits-window">
    <div class="credits-roll" :class="{ rolling: $clicks >= 1 }">
      <div class="role">agent</div><div class="who">魔法使<small>感谢她的付出，让我们看到 agentic search 可以做什么</small></div>
      <div class="role">群众演员</div><div class="who">58 段原始对话<small>直接来自真实环境</small></div>
      <div class="role">历史检索层</div><div class="who"><Logo of="obelisk" />Obelisk<small>github.com/tommy0103/obelisk<br/>obelisk.antinomie.org/blog</small></div>
      <div class="role">新记忆结构</div><div class="who"><Logo of="mem" />Nowledge Mem<small>mem.nowledge.co</small></div>
      <div class="role">讲者</div><div class="who"><Logo of="people/yuu" round />Yuu</div>
      <div class="gap"></div>
      <div class="role">致谢</div><div class="who"><Logo of="people/mio" round />木之本澪<small>partner，Antinomie Lab cofounder</small></div>
      <div class="role"></div><div class="who"><Logo of="people/neko" round />魔法小猫<small>帮助我更好完善了想要的表达</small></div>
      <div class="role"></div><div class="who"><Logo of="people/nickel" round />Nickel Angel<small>「散乱桌面」的呈现是她的主意</small></div>
      <div class="gap"></div>
      <div class="role">引用论文</div><div class="who ref">Is Complex Agentic Memory Always Needed? Naive RAG Is Stronger Than We Thought<small class="parts"><span>Zhengye Bao, Shengtao Zhang, … Minnan Luo</span><span>arXiv 2610.30755</span></small></div>
      <div class="role"></div><div class="who ref">Memory Tax: Dissecting the Net Value of Agent Memory<small class="parts"><span>Xuan He, Sining Zhoubian, … ChengXiang Zhai</span><span>arXiv 2610.34073</span></small></div>
      <div class="role"></div><div class="who ref">Context as Infrastructure: Knowledge Compilation for Retrieval in Agentic Systems with Harnesses<small class="parts"><span>Zhichang Yu, Baining Cao, … Yingfeng Zhang</span><span>arXiv 2610.41172</span></small></div>
      <div class="role">引用文章</div><div class="who ref">The components of agent memory<small class="parts"><span>Anthropic</span><span>2026-11-06</span><span>anthropic.com/research/components-of-agent-memory</span></small></div>
      <div class="role"></div><div class="who ref">Execution Memory，而不是 Semantic Recall<small class="parts"><span>Yuu</span><span>obelisk.antinomie.org/blog</span></small></div>
      <div class="gap"></div>
      <div class="role">设计风格参考</div><div class="who ref">When we can do anything, AIE Shanghai<small class="parts"><span>Ryo Lu</span><span>ryo.lu/journal/when-we-can-do-anything</span></small></div>
      <div class="role"></div><div class="who ref">injeca<small class="parts"><span>moeru-ai</span><span>injeca.moeru.ai</span></small></div>
      <div class="role"></div><div class="who ref">Agentic Game AI, GOSIM 2026<small class="parts"><span>Neko</span><span>github.com/nekomeowww/talks</span></small></div>
      <div class="last"></div>
    </div>
  </div>
</div>

<!--
演职人员表。背景是整张图，退得很淡。

翻到这一页时名单是静止的，停在出演者那里。

[click] 再按一次“下一页”（方向键、空格或翻页笔都行），名单开始向上滚动：出演者，致谢，引用的三篇论文和两篇文章，设计上参考过的三处，最后一行滚出去之后，背后那张图也退掉，右下角的魔法使走到画面正中，变大，抬头看着台下，头上冒出一个对话框，一个字一个字打出：Trust your agent to just do research.
最后一帧只有她、这句话和“谢谢”。

这句话要说的是：memory 不该替 agent 包办判断，而是帮它把 research 做得更好。一阶段和二阶段讲的都是这件事。
按“上一页”会回到静止的出演者名单。
-->
