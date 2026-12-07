---
title: Lec-11 缩放实践与 muP
date: 2026-12-06
type: docs
weight: 11
cover: mup-lr-transfer.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十一讲深入现代开源大模型落地缩放律的工程细节与理论基础。正文先对比 Cerebras-GPT、MiniCPM、DeepSeek、Llama 3 等公开缩放方案，说明 WSD 学习率调度如何把 Chinchilla 扫描成本从平方级降至线性级；随后从两条谱条件出发一步步推导最大更新参数化（muP）的初始化与学习率缩放律；最后总结大规模实证下 muP 的有效边界与失效条件。（由 Gemini 4 总结）

**关键公式**

$$
\text{A1: } \|h_\ell\|_2 = \Theta(\sqrt{n_\ell}), \qquad
\text{A2: } \|\Delta h_\ell\|_2 = \Theta(\sqrt{n_\ell}).
$$

$$
\|W_\ell\|_* = \Theta\!\left(\sqrt{\frac{n_\ell}{n_{\ell-1}}}\right)
\implies
\sigma_\ell = \Theta\!\left(\frac{1}{\sqrt{n_{\ell-1}}}\min\!\left(1,\, \sqrt{\frac{n_\ell}{n_{\ell-1}}}\right)\right).
$$

$$
\eta_\ell^{\text{SGD}} = \Theta\!\left(\frac{n_\ell}{n_{\ell-1}}\right), \qquad
\eta_\ell^{\text{Adam}} = \Theta\!\left(\frac{1}{n_{\ell-1}}\right).
$$
{{< /article-summary >}}

### 1. 主流缩放工程方案

#### 1.1 三大开源缩放方案

第九讲介绍了 Chinchilla 的理想框架，但真正操盘百亿级训练时还面临三个现实问题：如何确定随宽度变化的超参数（尤其是学习率与批大小）、如何避免 Chinchilla 扫描本身烧掉过多算力，以及不同架构与数据质量下最优数据参数比是否仍是 20:1。2023–2025 年间几份详尽公开的工业缩放报告给出了两条代表性工程路线——**引入 muP 保持超参尺度不变**，或者**在小规模直接拟合批大小与学习率的缩放曲线**：

| 模型 | 超参数缩放策略 | 退火调度 | 缩放拟合与核心发现 |
| --- | --- | --- | --- |
| Cerebras-GPT | **muP**（固定学习率跨宽度迁移） | Cosine | 沿用 Chinchilla 20:1，验证 muP 曲线更平滑稳定 |
| MiniCPM | **muP** + 固定宽高比扫描批大小 | **WSD** | Method 1 & 3 测得高数据比（可达 192:1） |
| DeepSeek LLM | 不用 muP，直接拟合最优 LR 与 Batch | **WSD**（多阶衰减） | IsoFLOPs 精准预测 7B / 67B 最终验证损失 |
| Llama 3 / 混元 | 固定主干超参，专注 IsoFLOPs 扫描 | 分段衰减 | Llama 3 约 39:1；混元 MoE 约 96:1（相对激活参数） |

<figure class="ddpm-figure">
  <a href="deepseek-isoflops.png"><img src="deepseek-isoflops.png" alt="DeepSeek LLM 的 IsoFLOPs 曲线以及由此外推的最优模型规模与数据量幂律" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十一讲原图（DeepSeek LLM）：IsoFLOPs 与最优模型/数据外推。</figcaption>
</figure>

对比可见，**20 tokens/param 绝非放之四海而皆准的常数**——随着语料清洗质量提升、分词器改进以及架构转向 SwiGLU/MoE，现代模型的最优数据-参数比普遍显著上移，因此每个新体系都值得重做一遍小规模 IsoFLOPs 校准。

#### 1.2 WSD 学习率调度

按 Chinchilla 原做法使用 **Cosine 调度**时，每测一个不同的训练长度 $D$ 都必须从零重训一条独立曲线（因为中途截断的 Cosine 尚未退火，损失虚高），扫描 $k$ 个长度的总成本随采样点呈平方级膨胀。

**WSD（Warmup–Stable–Decay，MiniCPM 与 DeepSeek 采用）** 把学习率拆成三段：短暂升温（Warmup）、漫长的**恒定高学习率平台期（Stable）**，以及占总步数约 10% 的快速退火期（Decay）。在稳定期损失下降较缓，但一旦进入退火期损失会迅速跳水并追平同长度的 Cosine 终点。最大的工程红利在于：**只需从头跑一条主干稳定期轨迹，在任意检查点分叉出一条短短 10% 的退火分支即可测得该长度下的精确最终损失**，把缩放实验总算力从 $O(k^2)$ 压到近线性 $O(k)$，同时赋予正式大模型训练“随时继续加训或提前收尾”的灵活性。

<figure class="ddpm-figure">
  <a href="wsd-schedule.png"><img src="wsd-schedule.png" alt="Cosine 与 WSD 学习率调度对比：WSD 允许多个不同总长度的实验共享同一段恒定学习率主干，仅在末尾各自退火" style="width:100%;max-width:420px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十一讲原图（MiniCPM）：Cosine 与 WSD 学习率调度对比。</figcaption>
</figure>

### 2. muP 理论推导

在标准参数化（Standard Parametrization, SP）下，把模型宽度从 256 扩到 4096 时，最优学习率会剧烈左移，小模型上调好的超参直接搬到大模型上极易发散。**muP（Maximal Update Parametrization，Yang et al., 2022）** 通过尺度感知的初始化与分层的学习率缩放，让**不同宽度的模型共享同一个最优基础学习率**，实现零成本的 $\mu$-Transfer 超参迁移。

<figure class="ddpm-figure">
  <a href="mup-lr-transfer.png"><img src="mup-lr-transfer.png" alt="标准参数化与 muP 下不同宽度模型的损失-学习率曲线对比：SP 最优学习率随宽度剧烈漂移，而 muP 基本重合" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十一讲原图（Yang et al., 2022，亦作封面）：SP 与 muP 的学习率跨宽度迁移对比。</figcaption>
</figure>

#### 2.1 两大谱条件

借助 Yang、Simon 与 Bernstein（2023）的谱视角（*A Spectral Condition for Feature Learning*），muP 可以用极简的线性代数推演出来。考虑深度线性网络 $h_\ell = W_\ell h_{\ell-1}$，第 $\ell$ 层宽度为 $n_\ell$（输入宽 $n_{\ell-1}$、输出宽 $n_\ell$）。要让特征学习在任意宽度下保持尺度不变，须同时满足两条条件：

- **条件 A1（初始化激活尺度）**：初始化时每个神经元激活分量保持 $\Theta(1)$，即向量二范数 $\|h_\ell\|_2 = \Theta(\sqrt{n_\ell})$，既不随深度爆炸也不坍缩为零。
- **条件 A2（单步特征更新尺度）**：执行一步梯度更新 $\Delta W_\ell$ 后，激活变化量同样保持分量级 $\Theta(1)$，即 $\|\Delta h_\ell\|_2 = \Theta(\sqrt{n_\ell})$（太小退化为懒惰核机制，太大则训练发散）。

#### 2.2 初始化与学习率缩放律

**推导初始化方差（由 A1）**：设权重矩阵按独立高斯初始化 $W_\ell \sim \mathcal{N}(0, \sigma_\ell^2)$。由随机矩阵集中定理，其谱范数（最大奇异值）满足 $\|W_\ell\|_* \approx \sigma_\ell(\sqrt{n_{\ell-1}} + \sqrt{n_\ell})$。由归纳假设 $\|h_{\ell-1}\|_2 = \Theta(\sqrt{n_{\ell-1}})$，要让 $\|h_\ell\|_2 \approx \|W_\ell\|_* \|h_{\ell-1}\|_2 = \Theta(\sqrt{n_\ell})$，必须要求 $\|W_\ell\|_* = \Theta(\sqrt{n_\ell / n_{\ell-1}})$，从而解出：

$$
\sigma_\ell = \Theta\!\left(\frac{\sqrt{n_\ell / n_{\ell-1}}}{\sqrt{n_{\ell-1}} + \sqrt{n_\ell}}\right)
= \Theta\!\left(\frac{1}{\sqrt{n_{\ell-1}}}\min\!\left(1,\, \sqrt{\frac{n_\ell}{n_{\ell-1}}}\right)\right).
$$

对中间方阵层（$n_\ell = n_{\ell-1}$），该式退化为熟悉的 $1/\sqrt{n_{\ell-1}}$；但对**输出层（Unembedding，$n_\ell = |V|$ 固定而 $n_{\ell-1} \to \infty$）**，后一项 $\sqrt{n_\ell / n_{\ell-1}}$ 主导，初始化标准差缩为 $\Theta(1/n_{\ell-1})$（方差 $1/n_{\ell-1}^2$），而非标准参数化的 $1/\sqrt{n_{\ell-1}}$。

**推导学习率缩放（由 A2）**：单步更新引起下一层激活变化为 $\Delta h_\ell = W_\ell \Delta h_{\ell-1} + \Delta W_\ell(h_{\ell-1} + \Delta h_{\ell-1})$。要使三项同为 $\Theta(\sqrt{n_\ell})$，核心约束是权重更新谱范数满足 $\|\Delta W_\ell\|_* = \Theta(\sqrt{n_\ell / n_{\ell-1}})$。进一步要求单步损失变化 $\Delta \mathcal{L} = \Theta(\langle \Delta W_\ell, \nabla_{W_\ell}\mathcal{L}\rangle) = O(1)$，对秩一 SGD 更新 $\Delta W_\ell = -\eta_\ell \nabla_{h_\ell}\mathcal{L}\, h_{\ell-1}^\top$ 即可反推出梯度谱范数 $\|\nabla_{W_\ell}\mathcal{L}\|_* = \Theta(\sqrt{n_{\ell-1}/n_\ell})$，进而得到两类优化器的学习率缩放律：

- **SGD**：$\eta_\ell = \Theta(n_\ell / n_{\ell-1})$（隐藏层 $\Theta(1)$，输入层放大，输出层缩为 $1/n_{\ell-1}$）。
- **Adam / AdamW**：由于二阶矩归一化把逐元素更新幅值拉齐到 $\Theta(\eta_\ell)$，矩阵 $\Delta W_\ell$ 的谱范数约为 $\eta_\ell\sqrt{n_\ell n_{\ell-1}}$，令其等于 $\Theta(\sqrt{n_\ell / n_{\ell-1}})$ 立得 **$\eta_\ell^{\text{Adam}} = \Theta(1 / n_{\ell-1})$**——隐藏矩阵与输出层学习率随输入宽度按 $1/d_{\text{model}}$ 衰减，而嵌入层保持 $\Theta(1)$。

<figure class="ddpm-figure">
  <a href="mup-scaling-table.png"><img src="mup-scaling-table.png" alt="muP 下输入层、隐藏层与输出层的初始化方差及 Adam、SGD 学习率完整缩放对照表" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十一讲原图（Lingle, 2024）：Transformer 各层 muP 初始化与学习率缩放表。</figcaption>
</figure>

### 3. muP 实证鲁棒性边界

真实 Transformer 包含 SwiGLU、RMSNorm、Weight Decay 与注意力缩放等偏离纯线性理论的组件。Lingle（2024）的大规模 $\mu$-Transfer 消融系统检验了哪些现代改动兼容 muP、哪些会破坏学习率迁移（注意原版 muP 仅严格覆盖**宽度缩放**，深度缩放需额外配残差分支 $1/\sqrt{L}$ 缩放因子）：

| 现代架构 / 优化改动 | 是否保持 $\mu$-Transfer | 工程结论与处理建议 |
| --- | :--: | --- |
| SwiGLU / Squared ReLU 激活 | 保持 | 最优基础学习率不变且略有增益 |
| 批大小变化（更大或更小） | 保持 | 虽未写入原理论推导，实测跨宽度依然稳定 |
| Zero-Query 初始化 / 调整输出头 | 保持 | 将 $W_Q$ 零初始化使初始注意力均匀不影响迁移 |
| **可学习 RMSNorm Gain** | **破坏** | 缩放参数引入额外自由度导致偏移；去掉增益几乎不损性能 |
| **符号类优化器（如 Lion）** | **破坏** | 纯梯度符号更新破坏 Adam 谱假设，难以直接迁移 |
| **强 Weight Decay（如 0.1）** | **破坏** | 最显著的实证失效点，需独立解耦或随尺度调整衰减系数 |

总体而言，即便在存在偏差的现代 LLM 架构里，**muP 仍比标准参数化显著更稳健、更易调参**；而工业界最务实的做法，往往是把 muP（或小规模 LR/Batch 缩放拟合）与 **WSD 调度 + IsoFLOPs** 组合使用，以可控的实验预算锁定大规模训练的完整配方。

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 11: Scaling - Case Study and Details* (2025 Lecture 11 - Scaling details.pdf). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲主线、推导与配图来源。
2. Greg Yang et al. *Tensor Programs V: Tuning Large Neural Networks via Zero-Shot Hyperparameter Transfer* (muP). 2022. [arXiv:2203.03466](https://arxiv.org/abs/2203.03466)。最大更新参数化与 $\mu$-Transfer。
3. Greg Yang, James B. Simon, Jeremy Bernstein. *A Spectral Condition for Feature Learning*. 2023. [arXiv:2310.17813](https://arxiv.org/abs/2310.17813)。基于谱范数的简化版 muP 推导。
4. Lucas Dax Lingle. *A Large-Scale Exploration of $\mu$-Transfer*. 2024. [arXiv:2404.05728](https://arxiv.org/abs/2404.05728)。现代 Transformer 组件下的 muP 鲁棒性系统消融。
5. Shengding Hu et al. *MiniCPM: Unveiling the Potential of Small Language Models with Scalable Training Strategies*. 2024. [arXiv:2404.06395](https://arxiv.org/abs/2404.06395)。WSD 学习率调度与 muP 缩放实践。
6. DeepSeek-AI. *DeepSeek LLM: Scaling Open-Source Language Models with Longtermism*. 2024. [arXiv:2401.02954](https://arxiv.org/abs/2401.02954)。多阶段退火与 IsoFLOPs 工业缩放案例。
