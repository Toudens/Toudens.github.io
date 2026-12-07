---
title: Lec-14 数据过滤与去重
date: 2026-12-06
type: docs
weight: 14
cover: raw-target-schema.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十四讲深入万亿级语料清洗背后的核心算法机制。正文先将质量过滤统一到“给定目标集 $T$ 从原始池 $R$ 筛选子集”的框架下，对比 KenLM、fastText 与重要性重采样（DSIR）三种算法及其在语言识别、质量与毒性过滤中的实践；再剖析精确去重与布隆过滤器的误报率推导；最后系统推导 MinHash 与局部敏感哈希（LSH）分带相变的数学原理。（由 Gemini 4 总结）

**关键公式**

$$
\text{KenLM: } p_T(x), \qquad
\text{fastText: } p(T \mid x), \qquad
\text{DSIR: } w(x) \propto \frac{p_T(x)}{p_R(x)}.
$$

$$
f_{\text{Bloom}} \approx \left(1 - \left(1 - \frac{1}{m}\right)^{kn}\right)^k, \qquad
k^* = \frac{m}{n}\ln 2 \implies f^* \approx 2^{-k^*}.
$$

$$
\Pr[h_{\min}(A) = h_{\min}(B)] = J(A, B) = \frac{|A \cap B|}{|A \cup B|}, \qquad
P_{\text{LSH}}(\text{collide}) = 1 - (1 - s^r)^b, \qquad
t \approx \left(\frac{1}{b}\right)^{1/r}.
$$
{{< /article-summary >}}

### 1. 三类大规模数据过滤算法

#### 1.1 三大过滤算法

无论任务是筛选英文、剔除垃圾广告还是捞取数学教育文本，大规模语料过滤都共享同一个数学抽象：**给定少量高质量目标样本 $T$ 和海量原始语料 $R$，在线性时间内从 $R$ 中挑出分布贴近 $T$ 且具多样性的子集 $T'$**。算法必须同时满足两个硬条件：能泛化到 $T$ 之外的新文本，且吞吐极快以扫完数百 TB 网页。

<figure class="ddpm-figure">
  <a href="raw-target-schema.png"><img src="raw-target-schema.png" alt="数据过滤统一框架：以小规模目标集 T 为参照，从海量原始数据 R 中筛选相似子集 T'" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十四讲原图（亦作封面）：面向目标分布的大规模数据过滤抽象。</figcaption>
</figure>

工程上最常用的三类高速算法，恰好对应生成式、判别式与重要性采样三条经典统计路径：

| 算法 | 建模范式与打分函数 | 核心机制与优缺点 |
| --- | :--: | --- |
| **KenLM** | 生成式：$p_T(x)$（或困惑度） | Kneser-Ney 平滑 n-gram 语言模型，回退到低阶计数防零概率；极快但建模粗糙（CCNet 保留困惑度前 1/3） |
| **fastText** | 判别式：$p(T \mid x)$ | 词/n-gram 嵌入取均值接线性头，参数仅 $H(V+K)$，配合哈希技巧（如 1000 万桶）装下无界 n-gram；速度极快、工业主流 |
| **DSIR** | 重要性重采样：$p_T(x)/p_R(x)$ | 在哈希 n-gram 空间分别拟合目标分布 $p_T$ 与原始分布 $p_R$，按似然比加权随机重采样；显式刻画分布多样性 |

**DSIR（Data Selection via Importance Resampling，Xie et al., 2023）** 针对的正是判别式硬阈值可能压扁数据多样性的问题：对原始池中的样本计算权重 $w_i \propto p_T(x_i) / p_R(x_i)$ 并按权重重采样，理论上使抽取样本的分布逼近 $p_T$。在 GLUE 等下游测试中，同算力开销下 DSIR 略优于纯 fastText 分类选择。

<figure class="ddpm-figure">
  <a href="dsir-results.png"><img src="dsir-results.png" alt="DSIR 重要性重采样与启发式过滤、fastText 分类器在下游基准上的精度对比" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十四讲原图（Xie et al., 2023）：DSIR 与其他数据筛选方法对比。</figcaption>
</figure>

#### 1.2 语言、质量与去毒

同一套打分工具链可直接复用到三类核心过滤场景，但每类都暗藏需要人工检查的边界坑：

- **语言识别（Language ID）**：算力受限时，过多低配比语种会稀释主语种表现（如 BLOOM 英文仅占 30% 导致英文偏弱）。主流使用支持 176 种语言的 **fastText lid.176**（如 Dolma 保留 $p(\text{en}) \ge 0.5$），但它在极短文本、网络俚语、非主流英语方言、近亲语言（马来语与印尼语）以及中英夹杂的代码切换场景下极易误杀，且纯 LaTeX 公式或代码片段常被判成非英文。垂域语料（如 **OpenMathText**）常采取“规则初筛 + ProofPile KenLM 困惑度 + 数学 fastText 分类器”多级联筛。
- **质量过滤（Quality Filtering）**：GPT-3 曾用线性分类器打分后配合 **Pareto 分布随机保留**（np.random.pareto(9) > 1 - score），既偏爱高分文档又给中等文档留出多样性入口；LLaMA 则将维基百科引用的外链页面作为正例；**phi-1** 进一步用 GPT-4 给 10 万份代码打“教科书教育价值”标签并训练轻量随机森林扩筛全集，使 1.3B 模型在更少步数下于 HumanEval 上大幅反超未筛基线。
- **毒性过滤（Toxicity Filtering）**：相比脆弱的脏话黑名单，Dolma 基于维基讨论页人工标注的 **Jigsaw** 数据集训练了两套 bigram fastText 分类器（分别检测仇恨言论与 NSFW 粗俗内容），在亿级文档上实现高效去毒。

### 2. 精确去重与布隆过滤器

互联网语料充斥着镜像站点、GitHub 分叉、开源协议模板与批量采集的电商垃圾文案（C4 中一条婚礼商品描述竟重复了 61,036 次）。Lee 等人（2022）证明，**去重不仅直接提升单位 token 训练效率，还能显著压低模型逐字背诵训练集的概率**，缓解隐私泄露与版权隐患。任何去重管线都须明确三个设计决策：去重粒度（文档、段落还是句子片段）、匹配标准（精确还是近似），以及保留策略（仅留一份还是全删）。

#### 2.1 哈希精确去重

面对海量文档，两两比对的 $O(N^2)$ 复杂度不可行，必须依靠线性时间哈希。数据清洗不需要抗碰撞攻击但缓慢的加密哈希（SHA-256），而是选用极速的非加密哈希（如 **MurmurHash / CityHash**）。最简 MapReduce 精确去重只需按每个文档的哈希值分组并每组保留首条。需要注意粒度选择带来的副作用——例如 C4 对任意 3 句连续跨度做精确去重，从文章中间挖走重复段落有时会破坏上下文连贯性。

#### 2.2 布隆过滤器误报率推导

当去重粒度细化到数十亿段落时，内存中存下全部原始字符串或完整哈希表开销过大。**Bloom Filter（布隆过滤器）** 用一块紧凑的 $m$ 位比特数组配合 $k$ 个独立哈希函数实现近似集合成员查询：插入元素时将其 $k$ 个哈希位置置 1；查询时若 $k$ 位全为 1 则判“存在”，只要有一位为 0 则**百分之百确定“不存在”（零漏报 / False Negative = 0）**。

设已插入 $n$ 个元素，任一特定比特位仍为 0 的概率为 $(1 - 1/m)^{kn}$；因此一个全新未见元素的 $k$ 次查询全部撞上 1 而触发**误报**（False Positive）的概率为：

$$
f \approx \left(1 - \left(1 - \frac{1}{m}\right)^{kn}\right)^k \approx \left(1 - e^{-kn/m}\right)^k.
$$

对 $k$ 求极值可得给定比特/元素比 $m/n$ 时的最优哈希个数 **$k^* = \frac{m}{n}\ln 2$**，此时位数组恰好半满（单比特为 1 的概率为 $0.5$），误报率随 $k^*$ 呈**指数级衰减**：

$$
f^* \approx 2^{-k^*} = (0.5)^{(m/n)\ln 2}.
$$

相比单纯加大单哈希桶数只能换来 $O(1/m)$ 的多项式级降错，布隆过滤器实现了存储、算力与精度之间的指数级权衡（如 Dolma 对段落级去重将误报率压至 $10^{-15}$）。

### 3. MinHash 与 LSH 去重

网页搬运常伴随微小排版变动或页脚时间戳差异，精确哈希完全无能为力，需要在线性时间内找出**近似重复（Near Duplicates）**。

#### 3.1 Jaccard 与 MinHash

先将每篇文档切分为 $n$-gram（Shingles）集合 $A, B$（例如 5-gram），以 **Jaccard 相似度**度量重叠程度：

$$
J(A, B) = \frac{|A \cap B|}{|A \cup B|}.
$$

普通哈希刻意压低碰撞率，而 **MinHash** 反其道而行之——希望**越相似的文档碰撞概率越高**。对随机哈希函数 $h$ 定义文档签名为其所有元素哈希值的最小值 $h_{\min}(A) = \min_{x \in A} h(x)$。由于随机哈希等价于对并集 $A \cup B$ 中所有元素做一次均匀随机排列，排在最前面的元素落在交集 $A \cap B$（此时 $h_{\min}(A) = h_{\min}(B)$）的概率恰好等于交并比：

$$
\Pr\!\left[h_{\min}(A) = h_{\min}(B)\right] = J(A, B).
$$

#### 3.2 LSH 分带与相变阈值

单次 MinHash 的碰撞概率线性等于 $s = J(A, B)$，随机性太强，无法直接实现“只让相似度高于阈值 $t$ 的文档碰撞”。**LSH（Locality-Sensitive Hashing，局部敏感哈希）** 用一组 **AND-OR 逻辑组合**将线性概率锐化成近似阶跃的 S 形曲线：

为每篇文档独立计算 $n = b \times r$ 个 MinHash 签名，切分为 **$b$ 个条带（Bands）**，每带包含 **$r$ 个哈希值**。只要两篇文档在**至少 1 个条带中全部 $r$ 个签名完全一致**（带内 AND、带间 OR），就将它们投入同一候选桶判定为近似重复。已知单次匹配概率为 $s$，则单带全匹配的并发概率为 $s^r$，跨 $b$ 带至少命中一带的总碰撞概率为：

$$
P_{\text{LSH}}(\text{collide}) = 1 - \left(1 - s^r\right)^b.
$$

<figure class="ddpm-figure paper-diagram" style="--diagram-width:520px;">
  <a class="paper-diagram-light" href="lsh-scurve-light.svg"><img src="lsh-scurve-light.svg" alt="LSH 分带碰撞概率随文档 Jaccard 相似度变化的 S 形相变曲线，展示不同 b 与 r 对阈值和陡峭度的影响" /></a>
  <a class="paper-diagram-dark" href="lsh-scurve-dark.svg"><img src="lsh-scurve-dark.svg" alt="LSH 分带碰撞概率随文档 Jaccard 相似度变化的 S 形相变曲线，展示不同 b 与 r 对阈值和陡峭度的影响" /></a>
  <figcaption>本文自绘：MinHash + LSH 分带碰撞概率与相变阈值曲线。</figcaption>
</figure>

令 $s^r = 1/b$ 可直接读出 S 形曲线急剧跃升的**相变阈值（Phase Transition Threshold）**：

$$
t \approx \left(\frac{1}{b}\right)^{1/r}, \qquad P_{\text{collide}}(t) = 1 - \left(1 - \frac{1}{b}\right)^b \approx 1 - \frac{1}{e} \approx 0.632.
$$

调参直觉非常清晰：**增大 $r$（每带更严）使曲线右移且变陡，增大 $b$（给更多次命中机会）使曲线左移**。例如 Lee 等人（2022）在大规模去重中取 $b=20, r=450$（共 9000 个签名），将精确相变阈值精准锁定在 $t = 20^{-1/450} \approx 0.993$，从而以 $O(N)$ 扫表复杂度从万亿级网页中高效剥离高相似近似副本。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 14: Data II* (lecture_14.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲过滤算法、布隆过滤器与 MinHash/LSH 主线来源。
2. Armand Joulin et al. *Bag of Tricks for Efficient Text Classification* (fastText). EACL 2017. [arXiv:1607.01759](https://arxiv.org/abs/1607.01759)。低秩词袋分类器与 n-gram 哈希技巧。
3. Sang Michael Xie et al. *Data Selection for Language Models via Importance Resampling* (DSIR). NeurIPS 2023. [arXiv:2302.03169](https://arxiv.org/abs/2302.03169)。哈希 n-gram 重要性重采样数据选择。
4. Katherine Lee et al. *Deduplicating Training Data Makes Language Models Better*. ACL 2022. [arXiv:2107.06499](https://arxiv.org/abs/2107.06499)。大规模精确与 MinHash+LSH 去重实证。
5. Jure Leskovec, Anand Rajaraman, Jeffrey D. Ullman. *Mining of Massive Datasets* (Chapter 3: Finding Similar Items). Cambridge University Press. MinHash 与 LSH 分带相变理论标准教材。
