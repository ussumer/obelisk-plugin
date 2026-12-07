# 正式建图入口的结构化输出验证

从两个空图库开始，使用 MEME 配对实验中 sw_001 的 nofiller 和 filler32k 变更后历史。两份历史与上一轮默认 CLI 失败时的输入相同。使用 Penguin 0.2.20 安装 npm 包，在安装目录运行 graph build 和 graph extract，没有预加载传输脚本。dsflash 关闭推理，输出上限 32768，单次命令调用预算 128。两次运行均在首次命令内发布，全部 41 个真实响应通过请求所用的 JSON Schema。原先两份缺少 dependencies 的回执在相同结构校验中均被拒绝。

| 历史 | 原文消息 | 证据单元 | 有效包 | 主张 | 关系 | 提案校验缺口 | 逐字核对的支持片段及实体提及 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 无填充 | 55 | 175 | 6 | 164 | 62 | 18 | 292 |
| 32K 干扰 | 268 | 939 | 35 | 976 | 468 | 357 | 2047 |

证据包附两份原库、图库、首次发布结果、零调用重跑回执及请求所用的 schema。完整覆盖按每个证据单元的引用、JSON 路径、UTF-16 起点和文本检查到末尾，查询水位分别为 60 和 291。同一历史再次抽取时，两档均为零调用。宿主继续逐项拒绝无效引文、错误关系端点等提案；验证原文位置不代表判定所有关系的语义正确。此次没有运行 reader 或 judge。

从仓库根目录运行以下命令，可用本地构建离线复核。

```sh
npm run build
dir=$(mktemp -d)
tar xzf eval/graph-m5/schema-sw001/evidence.tar.gz -C "$dir"
for variant in nofiller filler32k; do
  node eval/graph-m5/schema-sw001/verify.mjs "$PWD/skills/history-research/scripts/query.mjs" "$dir/$variant"
done
```
