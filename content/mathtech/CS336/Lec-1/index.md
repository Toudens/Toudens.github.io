---
title: Lec-1 Tokenization
date: 2026-12-06
type: docs
weight: 1
cover: tokenized-example.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
CS336 第一讲先概览全课五个模块，随后介绍语言模型的输入接口 Tokenizer。正文围绕压缩率与词表大小的权衡展开：先分析字节、字符、整词三类基本切分方式的不足，再用完整手算演示 Byte-level BPE 的训练、编码与 Pre-tokenization，最后说明端到端字节模型中 Chunk 抽象与按熵动态分块的思路。（由 Gemini 4 总结）
{{< /article-summary >}}

### 1. 课程概览

Stanford CS336（*Language Modeling from Scratch*）的核心问题是：**在固定的算力和显存预算下，如何从零训练出能力最强的语言模型**。整门课按训练流程分为五个部分：

| 模块 | 主要内容 |
| --- | --- |
| Basics | Tokenizer、Transformer 架构、优化器与训练循环 |
| Systems | GPU 硬件特性、显存与 FLOPs 核算、Triton 算子融合、多卡并行 |
| Scaling Laws | 用小模型实验推算大模型最优参数量与数据量配比 |
| Data | 网页清洗、去重、质量过滤与数据配比 |
| Alignment | 指令微调（SFT）与强化学习后训练（RLHF / GRPO） |

<figure class="ddpm-figure">
  <a href="design-decisions.png"><img src="design-decisions.png" alt="CS336 课程五大模块全景：Basics、Systems、Scaling laws、Data 与 Alignment" style="width:100%;max-width:580px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第一讲原图：课程五大模块。</figcaption>
</figure>

Tokenizer 位于流程最前端：神经网络只处理整数 ID 序列，模型看到文本的方式取决于切分规则。

### 2. Tokenization 与压缩率

#### 2.1 压缩率与词表权衡

Tokenizer 在字符串与 token ID 序列之间做双向映射。衡量切分紧凑程度的常用指标是 **Compression Ratio（压缩率）**，即平均每个 token 对应的原始字节数：

$$
\text{Compression Ratio} = \frac{\text{bytes}}{\text{tokens}}.
$$

一段 100 字节的文本若切出 25 个 token，压缩率就是 $4.0\text{ bytes/token}$；主流 Subword Tokenizer 在英文语料上通常在 $4\text{–}5\text{ bytes/token}$。

<figure class="ddpm-figure">
  <a href="tokenized-example.png"><img src="tokenized-example.png" alt="Tokenizer 在原始字符串与彩色切分后的 token ID 序列之间双向编码与解码" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:8px;" /></a>
  <figcaption>CS336 第一讲原图（亦作封面）：Tokenizer 编解码。</figcaption>
</figure>

压缩率直接影响计算成本。Transformer 自注意力的计算复杂度与序列长度 $N$ 呈平方关系 $O(N^2)$：**压缩率从 1 提到 4，序列长度缩为原来的 $1/4$，注意力计算量便降为 $1/16$**，同样的上下文窗口也能容纳 4 倍长的文本。

提高压缩率需要扩大词表 $|V|$，把更多常见词组收进词表，但词表过大同样有代价。首先是 **Sparsity（稀疏性）**：词表越大，低频 token 在语料中出现越少，对应的词嵌入和输出层权重得不到充分更新。其次，词嵌入表与输出分类头（LM Head）的参数量均为 $|V| \times d_{\text{model}}$，词表过大会同时抬高显存占用和末层 Softmax 的计算开销。

#### 2.2 朴素切分方案

三种最直接的切分方式各自落在压缩率与词表规模的极端位置：

| 方案 | 词表规模 | 压缩率 | 主要问题 |
| --- | --- | :--: | --- |
| Byte-level | 256 | 固定 1.0 | 序列过长，注意力 $O(N^2)$ 开销过大 |
| Character-level | $10^5$ 级（Unicode） | 约 1–3 | 序列仍偏长，生僻字符高度稀疏 |
| Word-level | 随语料增长 | 高 | 词表过大且稀疏，未登录词只能记作 &lt;UNK&gt; |

实际系统采用折中的 **Subword Tokenization**：高频词保留为单个 token，低频词拆成高频词根或子串，最坏情况下回退到单字节，避免因 &lt;UNK&gt; 丢失信息。

### 3. BPE 算法

**BPE（Byte Pair Encoding）** 最初由 Philip Gage（1994）提出，用于通用数据压缩；Sennrich 等人（2015）将其引入 NLP 神经机器翻译；GPT-2（Radford et al., 2019）将其定型为如今通用的 **Byte-level BPE**。

#### 3.1 训练与编码

BPE 分为训练和编码两个阶段，二者依赖的信息不同。

**训练阶段**读取语料，从 256 个 UTF-8 基础字节出发，每轮找出当前相邻出现次数最多的一对 token，将其合并为新 token 加入词表，并按先后顺序记录 **merges 合并表**，直到词表达到设定规模。

**编码阶段**面对新文本时不再统计频次，而是先转成 UTF-8 字节流，再按 merges 表的先后顺序依次执行合并。

#### 3.2 手算示例

以简短语料 "low lower low lowed" 为例。先按空格切成 4 个独立词片段（不跨空格合并），观察不计空格的 16 字节在三轮合并中的变化：

| 轮次 | 合并操作 | 切分状态 | token / 压缩率 |
| :--: | --- | --- | :--: |
| 0 | 初始字节 | [l,o,w]×2、[l,o,w,e,r]、[l,o,w,e,d] | 16 / 1.00 |
| 1 | (l, o) $\to$ lo | [lo,w]×2、[lo,w,e,r]、[lo,w,e,d] | 12 / 1.33 |
| 2 | (lo, w) $\to$ low | [low]×2、[low,e,r]、[low,e,d] | 8 / 2.00 |
| 3 | (low, e) $\to$ lowe | [low]×2、[lowe,r]、[lowe,d] | 6 / 2.67 |

第 1 轮中 (l, o) 与 (o, w) 同为最高频（各 4 次），合并前者得到新单元 lo（ID 256）；第 2 轮 (lo, w) 出现 4 次，合出完整词 low（ID 257）；第 3 轮将出现 2 次的 (low, e) 合为 lowe（ID 258），压缩率由 1.00 升至 2.67。

用这张合并表编码未见过的新词 "lowest" 时，先拆成 6 个初始字节 [l, o, w, e, s, t]，随后按顺序应用三条规则：(l, o) $\to$ lo、(lo, w) $\to$ low、(low, e) $\to$ lowe，得到 3 个 token [258, ord('s'), ord('t')]。**高频词根压成了单个 ID，未见后缀平滑回退到单字节**，不会产生 &lt;UNK&gt;。

<figure class="ddpm-figure paper-diagram" style="--diagram-width:440px;">
  <a class="paper-diagram-light" href="bpe-example-light.svg"><img src="bpe-example-light.svg" alt="新词 lowest 从 6 个初始字节按 3 条 merges 规则逐步合并为 3 个 token 的示意图" /></a>
  <a class="paper-diagram-dark" href="bpe-example-dark.svg"><img src="bpe-example-dark.svg" alt="新词 lowest 从 6 个初始字节按 3 条 merges 规则逐步合并为 3 个 token 的示意图" /></a>
  <figcaption>本文自绘：新词 lowest 的 BPE 合并过程。</figcaption>
</figure>

#### 3.3 Pre-tokenization

上例中先按空格切出词片段的做法称为 **Pre-tokenization**，目的是**避免跨词界合并并降低训练时的统计开销**。若跳过这一步直接对整篇原文跑全局 BPE，像 "dog."、"dog!"、"dog," 会因高频共现被合成彼此独立的 token，既占用词表空间，也妨碍词干与标点的复用；同时在整篇文档上逐字节维护配对计数开销很大，而 Pre-tokenization 先切出短片段再按唯一片段去重计数，相同的词只需在词典里统计一次。

GPT-2 用正则表达式完成 Pre-tokenization，将单词（连同前导空格）、数字和标点分开，使 BPE 合并只发生在片段内部；同时把 &lt;|endoftext|&gt; 等 special tokens 提前隔离，避免被切散或参与合并。

### 4. 去分词器与 Chunk

#### 4.1 BPE 的真正瓶颈

近年有研究尝试取消独立的 Tokenizer，让模型直接从原始字节端到端训练。**寻找 BPE 替代方案并不是因为 BPE 运行慢**：训练好的 BPE 切词速度极快，耗时相对主干网络几乎可以忽略；真正昂贵的是不经压缩直接把原始字节送入 Transformer，导致 $O(N^2)$ 注意力计算量急剧膨胀。

BPE 真正的局限在于**规则离线固定、与下游任务脱节**。切分边界由语料频次一次性确定，词内字节被打包成单个整数 ID 后，模型难以直接感知字符级结构（因此拼写、反转字符串、数词内字母这类任务表现较差），且非英语语种的压缩率往往偏低。

#### 4.2 动态 Chunk 与信息熵

即使取消 BPE，端到端字节模型（如 Meta 的 BLT）仍需在内部完成压缩，设计上通常遵循两条原则。

第一，主干网络在 **Chunk（抽象块）** 上计算。先用轻量的底层网络将连续原始字节聚合成更少的特征向量，再交给较大的 Transformer 主干推理。Chunk 是跨模态的通用抽象：文本 BPE 里是 token，图像 ViT 里是 $16\times16$ 像素的 patch，视频模型里是时空块，作用都是把细粒度信号压缩为更高层的计算单元。

第二，**Chunk 长度动态可变，按信息熵分配算力**。固定字节数切块难以对齐语义边界；更合理的做法是用轻量字节级小模型估计下一个字节的预测熵。对容易预测的低熵片段（如 " of the " 内部），合并为较大的 Chunk 以节省主干计算；遇到难以预测的高熵位置（如词首、罕见专有名词或代码符号），则切分成更细的 Chunk，把计算量集中在信息密度高的位置。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 1: Overview and Tokenization* (lecture_01.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲主线、压缩率权衡与端到端 Chunk 总结来源。
2. Philip Gage. *A New Algorithm for Data Compression*. The C Users Journal, 1994. 原始 BPE 压缩算法。
3. Rico Sennrich, Barry Haddow, Alexandra Birch. *Neural Machine Translation of Rare Words with Subword Units*. ACL 2016. [arXiv:1508.07909](https://arxiv.org/abs/1508.07909)。首次将 BPE 引入 NLP 神经机器翻译。
4. Alec Radford et al. *Language Models are Unsupervised Multitask Learners* (GPT-2). OpenAI, 2019. Byte-level BPE 与正则 Pre-tokenization。
5. Artidoro Pagnoni et al. *Byte Latent Transformer: Patches Scale Better Than Tokens*. Meta, 2024. [arXiv:2412.09871](https://arxiv.org/abs/2412.09871)。基于信息熵动态分块的端到端字节模型。
