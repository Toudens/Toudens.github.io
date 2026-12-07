---
title: Lec-9 缩放定律基础
date: 2026-12-06
type: docs
weight: 9
cover: chinchilla-isoflops.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第九讲建立语言模型的缩放定律（Scaling Laws）框架，回答如何用小规模实验预测大模型表现并合理分配算力。正文先从经典统计估计与非参数学习解释数据幂律的成因，梳理数据重复与分布偏移规律；再说明如何通过小模型外推架构、优化器与临界批大小；最后拆解 Chinchilla 三种算力最优拟合方法，并区分训练最优与推理最优配比。（由 Gemini 4 总结）

**关键公式**

$$
L(D) \propto D^{-\alpha_D}, \qquad
D' = U_D + U_D R_D^*\!\left(1 - e^{-R_D / R_D^*}\right).
$$

$$
L(N, D) = E + \frac{A}{N^\alpha} + \frac{B}{D^\beta}, \qquad
C \approx 6ND.
$$

$$
N_{\text{opt}}(C) \propto C^{a}, \qquad
D_{\text{opt}}(C) \propto C^{b}, \qquad
\text{Chinchilla: } a \approx b \approx 0.5 \;\; (D / N \approx 20).
$$
{{< /article-summary >}}

### 1. 数据缩放律与理论直觉

#### 1.1 幂律形态与三阶段

在拥有数千张 GPU 训练前沿大模型时，直接在大规模上试错架构和超参数成本高昂。**Scaling Laws（缩放定律）** 的核心价值在于用一组简洁的函数关系描述误差随数据量、参数量或算力的变化，从而实现**在小模型上调参并可靠外推至大模型**。

从早期的统计学习曲线到 Hestness 等人（2017）的系统实证，神经网络的泛化误差随训练样本量 $D$ 的变化在双对数坐标下呈现典型的三阶段形态：极小数据区表现接近随机猜测；进入中间的 **Power-law Region（幂律区）** 后，对数误差与对数数据量呈高度规则的直线关系（$L(D) \propto D^{-\alpha}$）；当数据量极大时，曲线渐近触及由任务内在熵决定的 **Irreducible Error（不可约误差）** 下界。

<figure class="ddpm-figure">
  <a href="scaling-regions.png"><img src="scaling-regions.png" alt="双对数坐标下泛化误差随训练数据量变化的三阶段示意图：小数据区、幂律直线区与不可约误差下界" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第九讲原图（Hestness et al., 2017）：数据缩放的三阶段形态。</figcaption>
</figure>

Kaplan 等人（2020）进一步验证，语言模型的交叉熵测试损失不仅对数据量 $D$ 满足幂律，对非嵌入参数量 $N$ 与总训练算力 $C$ 在跨越多个数量级时同样严格落在双对数直线上。

<figure class="ddpm-figure">
  <a href="kaplan-power-laws.png"><img src="kaplan-power-laws.png" alt="语言模型测试损失随算力、数据量和参数量呈双对数线性幂律下降的三组曲线" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第九讲原图（Kaplan et al., 2020）：算力、数据量与参数量的幂律曲线。</figcaption>
</figure>

#### 1.2 统计速率与内在维度

误差单调下降合乎直觉，但为何恰好呈现幂律斜率？可以先从最简单的参数均值估计看起：若 $x_1,\dots,x_n \sim \mathcal{N}(\mu, \sigma^2)$，样本均值 $\hat{\mu}$ 的均方误差为 $\sigma^2/n$，取对数即得 $\log \text{Error} = -\log n + 2\log\sigma$，对应斜率 $-1$。然而真实语言模型、机器翻译与语音任务的经验斜率 $\alpha$ 远小于 1（如语言建模中约 $0.095$）。

这一偏差可由**非参数学习与数据流形的内在维度**（Intrinsic Dimensionality）直观解释。考虑在 $d$ 维单位超立方体上用分箱法逼近任意光滑函数 $f(x)$：边长划为 $n^{-1/(d+2)}$ 时，每个网格内的样本方差与平滑逼近偏差同步衰减，误差收敛速率为 $O(n^{-\Theta(1/d)})$——**数据内在维度 $d$ 越高，双对数直线斜率 $-\alpha \approx -1/d$ 越平缓**。Bahri 等人（2021）将这一直觉推广到神经缩放律，虽然真实语料的内在维度难以精确测量，但该框架清晰说明了高维自然语言为何需要海量数据换取稳定降损。

在真实语料工程中，数据缩放律还延伸出两条重要修正：

- **分布偏移（Distribution Shift）**：当训练语料与测试分布不一致时，幂律曲线的**截距（Offset）会整体上移，但斜率基本保持不变**——这意味着改善数据配比能等效放大有效算力。
- **数据重复（Data Repetition）**：互联网唯一高质量语料有限，Muennighoff 等人（2023）表明，将 $U_D$ 规模的唯一语料重复训练 $R_D$ 轮时，边际收益按指数衰减，等效唯一数据量 $D'$ 满足 $D' = U_D + U_D R_D^*(1 - e^{-R_D/R_D^*})$（经验常数 $R_D^* \approx 15$，约重复 4 轮以内衰减较温和，之后急剧贬值）。

### 2. 超参数与架构缩放预测

缩放律使模型设计从“猜超参数”变为“小规模画线外推”：在较小算力下对比两组方案的缩放曲线，只要斜率相同且一方截距持续占优（或斜率更陡），通常即可安全外推到大模型：

<figure class="ddpm-figure">
  <a href="transformer-vs-lstm.png"><img src="transformer-vs-lstm.png" alt="Transformer 与 LSTM 随参数量扩展的测试损失曲线对比：Transformer 始终保持显著更低的截距优势" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第九讲原图（Kaplan et al., 2020）：用小规模缩放曲线对比架构优劣。</figcaption>
</figure>

这一范式覆盖了预训练的关键工程决策：

- **架构与优化器**：Transformer 在所有规模上以稳定截距领先 LSTM；同样地，Adam 相对 SGD 的优势、不同注意力与前馈变体的取舍均可通过小规模曲线提前判定。
- **深度与参数计数**：层数从 1 增至 2 带来跳变，之后固定非嵌入参数总量时宽高比影响极小；**拟合缩放律时必须剔除词嵌入参数**，因为词表参数不遵循主干层的幂律行为。
- **临界批大小（Critical Batch Size）**：批大小超过临界值 $B_{\text{crit}}$ 后，每步样本数翻倍不再换来同比例步数缩减。$B_{\text{crit}}$ 随目标损失降低呈幂律增长（$B_{\text{crit}}(L) \propto L^{-1/\alpha_B}$），这意味着大模型、低损失阶段天然容许更大的全局 batch，利好大规模数据并行。
- **学习率与下游外推局限**：标准参数化下最优学习率会随模型宽度漂移，需借助尺度感知参数化（如 muP，详见第十一讲）保持稳定。此外，交叉熵损失的平滑外推**并不总能一对一映射到具体下游评测**（Tay et al., 2023），某些架构在同等预训练 Loss 下微调表现迥异，仍需辅以下游验证。

### 3. Chinchilla 与算力最优配比

#### 3.1 联合拟合三大方法

在给定总计算预算 $C \approx 6ND$ 时，应该训练“更大但欠训练的模型”，还是“更小但喂足数据的模型”？Kaplan 等人（2020）最初得出 $N_{\text{opt}} \propto C^{0.73},\, D_{\text{opt}} \propto C^{0.27}$，认为算力增加时应主要扩大参数量，直接催生了参数庞大但仅训练 300B token 的 GPT-3（175B）。

DeepMind 的 **Chinchilla（Hoffmann et al., 2022）** 指出 Kaplan 的核心偏差在于**对所有实验沿用了同一条固定的学习率衰减周期**，导致长训小模型未能充分退火。改为按每次训练总步数独立匹配 Cosine 学习率周期后，Chinchilla 提出了三种互补的拟合方法：

| 拟合方法 | 实验做法 | 核心优缺点 |
| --- | --- | --- |
| Method 1：曲线下包络 | 为每个模型规模跑多条不同长度曲线，取全局下包络最小值 | 直观，但需扫描大量独立完整退火曲线 |
| Method 2：IsoFLOPs | 固定若干算力预算 $C$，扫描不同 $N$ 得到 U 形谷底并拟合幂律 | 最稳健清晰，成为工业界标准做法 |
| Method 3：参数联合拟合 | 直接在 $(N, D)$ 网格上最小二乘拟合 $L(N,D)=E+A/N^\alpha+B/D^\beta$ | 信息利用率高，但对初值与优化器敏感 |

<figure class="ddpm-figure">
  <a href="chinchilla-isoflops.png"><img src="chinchilla-isoflops.png" alt="Chinchilla 方法二的 IsoFLOPs 抛物线谷底曲线及由此推算的最优参数量与最优数据量幂律" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第九讲原图（Hoffmann et al., 2022，亦作封面）：Chinchilla IsoFLOPs 拟合。</figcaption>
</figure>

前两种方法一致给出**参数量与训练数据量应当等比例扩张**（$N_{\text{opt}} \propto C^{0.5},\, D_{\text{opt}} \propto C^{0.5}$），落在著名的经验比例——**每 1 个参数约配 20 个训练 token**（$D \approx 20N$）。据此 70B 参数配 1.4T token 的 Chinchilla 在相同总算力下全面击败 280B 参数配 300B token 的 Gopher。值得一提的是，Besiroglu 等人（2024）事后复核论文数据，发现原论文 Method 3 拟合存在优化误差，重新拟合后三种方法的结果更加吻合。

#### 3.2 训练最优与推理最优

Chinchilla 最小化的是**单次预训练总算力**，但真实生产中一个开源或线上模型会被推理调用数万亿次，**推理总成本往往远超训练成本**。因此现代前沿模型普遍刻意执行 **Over-training（过训练）**——投入更多训练算力把更小尺寸的模型训到极致，以换取部署期更低的延迟与显存开销：

| 代表模型 | 数据 / 参数比（tokens / param） | 定位特征 |
| --- | :--: | --- |
| GPT-3（175B） | 约 2 | 遵循早期 Kaplan 规律，明显欠训练 |
| Chinchilla（70B） | 约 20 | 严格训练算力最优 |
| Llama 2（70B） | 约 29 | 轻度过训练 |
| Mistral（7B） | 约 110 | 面向高性价比推理部署 |
| Llama 3（70B） | 约 215 | 重度过训练（15T tokens），极致压榨单卡推理能力 |

预期调用规模越大，把计算成本前移到训练阶段、压缩最终部署参数量的长期回报就越高。

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 9: Scaling Laws - Basics* (2025 Lecture 9 - Scaling laws basics.pdf). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲主线与配图来源。
2. Joel Hestness et al. *Deep Learning Scaling is Predictable, Empirically*. 2017. [arXiv:1712.00409](https://arxiv.org/abs/1712.00409)。早期跨模态神经缩放律与三阶段形态。
3. Jared Kaplan et al. *Scaling Laws for Neural Language Models*. OpenAI, 2020. [arXiv:2001.08361](https://arxiv.org/abs/2001.08361)。语言模型算力、数据、参数幂律与临界批大小。
4. Jordan Hoffmann et al. *Training Compute-Optimal Large Language Models* (Chinchilla). DeepMind, 2022. [arXiv:2203.15556](https://arxiv.org/abs/2203.15556)。三种缩放拟合方法与 20 tokens/param 法则。
5. Niklas Muennighoff et al. *Scaling Data-Constrained Language Models*. NeurIPS 2023. [arXiv:2305.16264](https://arxiv.org/abs/2305.16264)。数据重复下的等效样本量衰减模型。
6. Yasaman Bahri et al. *Explaining Neural Scaling Laws*. PNAS 2024. [arXiv:2102.06701](https://arxiv.org/abs/2102.06701)。基于数据流形内在维度的幂律斜率理论解释。
