---
title: Lec-3 架构与超参数
date: 2026-12-06
type: docs
weight: 3
cover: gqa-comparison.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第三讲对比 2017 年原始 Transformer 与现代 Decoder-only 架构，拆解工程共识背后的原因。内容涵盖 Pre-Norm 梯度稳定性、RMSNorm 与去 Bias 的访存收益、激活函数与 SwiGLU 宽度换算、RoPE 相对位置编码、GQA 对 KV Cache 的压缩算例，以及超参数与数值稳定策略。（由 Gemini 4 总结）

**关键公式**

$$
u = x + \operatorname{Attn}(\operatorname{RMSNorm}_1(x)), \qquad y = u + \operatorname{FFN}(\operatorname{RMSNorm}_2(u)).
$$

$$
\operatorname{RMSNorm}(x) = \frac{x}{\sqrt{\frac{1}{d}\sum_{i=1}^d x_i^2 + \varepsilon}} \odot g, \qquad \operatorname{SwiGLU}(x) = W_2\!\left(\operatorname{SiLU}(W_1 x) \odot W_3 x\right).
$$

$$
(R_i q_i)^\top (R_j k_j) = q_i^\top R_{j-i} k_j, \qquad M_{\text{KV}} = 4 L \, n_{\text{kv}} \, d_h \, S.
$$

$$
\mathcal{L}_z = \lambda \log^2\!\left(\sum_v e^{z_v}\right), \qquad \operatorname{cap}(s) = c \tanh\!\left(\frac{s}{c}\right).
$$
{{< /article-summary >}}

### 1. 现代 Transformer 共识

相比 2017 年原始 Transformer，现代稠密语言模型在**训练稳定性、访存效率与模型质量**的权衡下形成了明确共识。将两代架构落到前向代码上，改动集中在位置编码、归一化、前馈层与偏置四处：

<div class="toudens-code-compare-wrap">
<div class="toudens-code-compare">
<div class="toudens-code-pane">
<div class="toudens-code-pane-title">2017 原始 Transformer</div>

```python
# 1. 底部词嵌入 + 绝对位置编码
x = emb[ids] + pos_emb[:seq_len]

# 2. Transformer Block（Post-Norm）
for block in blocks:
    x = ln1(x + attn(x))
    x = ln2(x + ffn(x))

# 3. 输出投影（无额外 Final Norm）
logits = x @ lm_head.T

# --- 子模块细节 ---
# Norm: LayerNorm（减均值 + 偏置）
# Attn: Q, K 不旋转，MHA
# FFN:  W2(relu(W1(x)))      # 宽 4d
# Bias: nn.Linear(..., bias=True)
```

</div>
<div class="toudens-code-pane is-modern">
<div class="toudens-code-pane-title">现代版（LLaMA / CS336）</div>

```python
# 1. 底部只做词嵌入，不加位置编码
x = emb[ids]

# 2. Transformer Block（Pre-Norm）
for block in blocks:
    x = x + attn_rope(rms1(x))
    x = x + swiglu(rms2(x))

# 3. 顶部补一层 Final Norm 再投影
logits = final_rms(x) @ lm_head.T

# --- 子模块细节 ---
# Norm: RMSNorm（不减均值、无偏置）
# Attn: 每层对 Q, K 做 RoPE，GQA
# FFN:  W2(silu(W1(x))*W3(x)) # 8/3 d
# Bias: nn.Linear(..., bias=False)
```

</div>
</div>
</div>

整网自下而上经过 Token Embedding、$L$ 层解码块、一层 **Final Norm**、LM Head 与 Softmax。因 Pre-Norm 残差主干一路直接相加，所有层结束后必须补一层 Final Norm 拉齐特征尺度再投影到词表。

<figure class="ddpm-figure">
  <a href="modern-transformer-block.png"><img src="modern-transformer-block.png" alt="单个现代 Transformer Block 内部结构：Pre-Norm、带 RoPE 的因果自注意力、残差连接与前馈网络" style="width:100%;max-width:260px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第三讲原图：现代解码块结构。</figcaption>
</figure>

### 2. 归一化与残差结构

#### 2.1 Pre-Norm 残差结构

设子层（Attention 或 FFN）为 $F(\cdot)$，两种归一化位置决定了残差主干是否被打断：

$$
\text{Post-Norm: } y = \operatorname{Norm}(x + F(x)), \qquad \text{Pre-Norm: } y = x + F(\operatorname{Norm}(x)).
$$

Post-Norm 把归一化放在残差相加之外，反向传播每回退一层都要穿过一次归一化求导（连乘效应）。这在初始化阶段会引发 **Gradient Attenuation（梯度衰减）**——顶层梯度大、浅层梯度逐层缩水——且更易出现梯度尖峰，必须配精细的 Warmup。**Pre-Norm** 沿 $L$ 层展开为纯粹连加 $x_L = x_0 + \sum_{\ell=0}^{L-1} F_\ell(\operatorname{Norm}(x_\ell))$，**为梯度保留了无衰减的恒等直通路径**，深层训练明显更稳。

<figure class="ddpm-figure">
  <a href="prenorm-vs-postnorm.png"><img src="prenorm-vs-postnorm.png" alt="左侧 Post-Norm 与右侧 Pre-Norm 残差主干路径对比：Pre-Norm 的灰色残差通道不被归一化打断" style="width:100%;max-width:340px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第三讲原图（Xiong et al., 2020）：Post-Norm 与 Pre-Norm。</figcaption>
</figure>

#### 2.2 RMSNorm 与去 Bias

LayerNorm 同时减均值并除标准差；**RMSNorm** 去掉减均值与 $\beta$，现代线性层也多关闭偏置 $b$：

$$
\operatorname{LayerNorm}(x) = \frac{x - \mathbb{E}[x]}{\sqrt{\operatorname{Var}[x] + \varepsilon}} \odot \gamma + \beta, \qquad \operatorname{RMSNorm}(x) = \frac{x}{\sqrt{\frac{1}{d}\sum_{i=1}^d x_i^2 + \varepsilon}} \odot g.
$$

均值与偏置的计算量极小，删掉它们却能实打实提速，原因在于三类算子的 **FLOPs 与实际耗时严重错位**：

| 算子类别 | 代表操作（交互方式） | FLOPs 占比 | 实际耗时特征 |
| --- | --- | :--: | --- |
| Tensor contraction | 矩阵乘法（行列深度交互） | 99.80% | Compute-bound，算力主体 |
| Stat. normalization | LayerNorm、Softmax（行内聚合） | 0.17% | 约占 25.5% 运行时间 |
| Element-wise | 激活、残差相加、Dropout（逐元素独立） | 0.03% | 访存密集，带宽受限 |

**Element-wise（逐元素操作）** 对每个元素独立计算。结合第二讲 Roofline 结论，**归一化与逐元素算子 FLOPs 不足 0.2%，却是典型的 Memory-bound 瓶颈**；省去均值归约与 Bias 能直接减少访存，几乎不损精度。

### 3. 激活层与位置编码

#### 3.1 激活函数与 SwiGLU

去偏置后，传统单路前馈层为 $\operatorname{FFN}(x) = \sigma(xW_1)W_2$：依次**升维**（$4d$）、**逐元素激活**与**降维写回**。

<figure class="ddpm-figure paper-diagram" style="--diagram-width:500px;">
  <a class="paper-diagram-light" href="activations-light.svg"><img src="activations-light.svg" alt="ReLU、GELU 与 SiLU 三种激活函数曲线并排对比" /></a>
  <a class="paper-diagram-dark" href="activations-dark.svg"><img src="activations-dark.svg" alt="ReLU、GELU 与 SiLU 三种激活函数曲线并排对比" /></a>
  <figcaption>本文自绘：ReLU、GELU 与 SiLU 曲线对比（虚线为 $y = x$）。</figcaption>
</figure>

> [!Note] **GELU / SiLU 小负数区域的下凸凹谷会影响训练吗？**
> $\operatorname{GELU}(x)=x\Phi(x)$ 在 $x\approx -0.75$ 处有约 $-0.17$ 的微负谷底，总体**利大于弊**：$x=0$ 附近处处光滑可导，使损失曲面比 ReLU 更平滑；$(-0.75, 0)$ 内导数仍为正，可缓解 Dead ReLU 并让激活均值更接近 0；更左侧负斜率（最负约 $-0.13$）会迅速衰减至 0，不影响收敛。

现代架构进一步采用双路门控 **GLU** 家族 $(\sigma(xW_1)\odot xV)W_2$（按 $\sigma$ 分为 ReGLU、GeGLU 与主流 **SwiGLU**）：

$$
\operatorname{SwiGLU}(x) = W_2\!\left(\operatorname{SiLU}(W_1 x) \odot W_3 x\right), \qquad \operatorname{SiLU}(a) = \frac{a}{1 + e^{-a}}.
$$

门控多出一个矩阵，为与传统 $4d$ 前馈层（参数 $8d^2$）保持同等规模，令 $3 d \cdot d_{\text{ff}} = 8d^2$ 得到**标准宽度 $d_{\text{ff}} = \frac{8}{3}d$**。以 LLaMA-7B（$d=4096$）为例，$\frac{8}{3}\times 4096 \approx 10923$，向上对齐 256 的倍数取 11008。

#### 3.2 旋转位置编码 RoPE

注意力本身对词序不敏感，理想的位置编码 $f$ 应让内积只依赖词向量与相对距离：$\langle f(x, i), f(y, j)\rangle = g(x, y, i-j)$。传统加法位置编码做点积时会展开出残留绝对位置的交叉项，而 **RoPE** 将每层 $Q, K$（不旋转 $V$）的维度两两配对，按位置 $i$ 旋转角度 $i\omega_m$（$\omega_m = 10000^{-2m/d_h}$）。记块对角旋转为 $R_i$，正交性 $R_i^\top R_j = R_{j-i}$ 使绝对位置自动抵消：

$$
(R_i q_i)^\top (R_j k_j) = q_i^\top R_{j-i} k_j.
$$

**注意力分数只取决于相对距离 $j - i$**，具备平移不变性，且兼容 FlashAttention、便于长上下文外推扩展。

<figure class="ddpm-figure">
  <a href="rope-mechanism.png"><img src="rope-mechanism.png" alt="RoPE 将 Query 和 Key 的相邻二维分量按位置编号旋转对应角度的示意图" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第三讲原图（Su et al., 2021）：RoPE 旋转机制。</figcaption>
</figure>

### 4. 注意力变体与 KV Cache

#### 4.1 MHA、MQA 与 GQA

多头注意力通常取 $n_q d_h = d_{\text{model}}$：一次大矩阵乘算出完整 $Q, K, V$ 后再按头切分并行计算，总算力与单头相当。**分多头的真正意义在于每个头各自独立算一遍 Softmax**，让同一词能用多套权重同时关注指代、语义与句法关系，避免单头 Softmax 赢家通吃。

自回归解码受显存带宽限制，历史每层的 K、V 需存为 **KV Cache**。标准 **MHA**（$n_{\text{kv}}=n_q$）缓存最大；**MQA**（$n_{\text{kv}}=1$）最省显存但易掉点；**GQA**（$1 < n_{\text{kv}} < n_q$）按组共享 KV，在几乎不损质量下成倍压缩缓存。

以 70B 模型为例（$L=80, n_q=64, d_h=128, S=4096$，bf16 占 2B），单请求 KV Cache 为 $M_{\text{KV}} = 4 L \, n_{\text{kv}} \, d_h \, S$ 字节：

| 方案 | KV 头数 $n_{\text{kv}}$ | 单请求 KV Cache | 相对显存与带宽 |
| --- | :--: | :--: | :--: |
| MHA | 64 | 约 10.7 GB | $1\times$ |
| GQA（8 组） | 8 | 约 1.34 GB | $1/8$ |
| MQA | 1 | 约 0.17 GB | $1/64$ |

<figure class="ddpm-figure">
  <a href="gqa-comparison.png"><img src="gqa-comparison.png" alt="MHA、GQA 与 MQA 三种注意力头共享机制对比：GQA 让多个 Query 头分组共享同一组 Key 和 Value" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:8px;" /></a>
  <figcaption>CS336 第三讲原图（Ainslie et al., 2023，亦作封面）：MHA、GQA 与 MQA。</figcaption>
</figure>

#### 4.2 并行层与局部注意力

**Parallel Layers** 并行算 Attention 与 FFN（$y = x + \operatorname{Attn}(\operatorname{Norm}(x)) + \operatorname{FFN}(\operatorname{Norm}(x))$），可合并输入投影使大模型提速约 15%。但 FFN 无法立刻消化本层刚算出的注意力结果，相当于削弱有效深度、中小模型容易掉点，且转向 MoE 后路由专家也无法再与 Attention 合并投影，因此主流仍采用串行结构。

另一类变体是 **Sliding Window Attention**：限制局部层只关注窗口 $W$ 内历史，将局部 KV Cache 封顶在 $O(W)$，多层堆叠后仍能线性扩大有效感受野。

<figure class="ddpm-figure">
  <a href="sliding-window-attention.png"><img src="sliding-window-attention.png" alt="标准因果注意力掩码、滑动窗口注意力掩码以及多层堆叠后的有效感受野扩展" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第三讲原图：Sliding Window Attention 掩码与感受野。</figcaption>
</figure>

### 5. 超参数与训练稳定性

#### 5.1 模型几何与正则化

模型几何上，宽网络易于多卡切分，过深则拉长串行依赖、推高推理延迟；但预训练 Loss 在宽高比（**Aspect Ratio**，$d_{\text{model}} / L$）10–300 间差异极小，下游评测仍偏向更深，工程上常折中取 64–128。

正则化方面，万亿级单轮预训练下数据远大于参数量，训练与验证 Loss 几乎重合在 $y=x$ 线上，模型基本不过拟合。因此 **Dropout 通常直接设为 0**；保留 **Weight Decay（常取 0.1）** 也不是为了防过拟合，而是配合 Cosine 学习率衰减直接压低训练 Loss、稳定优化轨迹。

#### 5.2 数值稳定性策略

高学习率训练中，Loss Spike 多源于 **Softmax 数值爆炸**（注意力分数或 logits 漂移），常用三招封顶：

| 策略 | 做法 | 核心作用 |
| --- | --- | --- |
| QK-Norm | 点积 $QK^\top$ 前对 $Q, K$ 分别做归一化 | 限制注意力分数尺度，防止 Softmax 坍缩 |
| Z-loss | 损失附加 $\lambda \log^2 Z$（$\lambda \approx 10^{-4}$） | 抑制词表 logits 整体漂移，避免 bf16 溢出 |
| Soft-capping | 用 $c \tanh(s / c)$ 平滑截断分数或 logits | 保留梯度连续性并硬性封住数值上界 |

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 3: Architectures, Hyperparameters* (lecture_03.pdf). Stanford University, 2025. [stanford-cs336/lectures](https://github.com/stanford-cs336/lectures)。本讲主线与配图来源。
2. Ashish Vaswani et al. *Attention Is All You Need*. NeurIPS 2017. [arXiv:1706.03762](https://arxiv.org/abs/1706.03762)。原始 Post-Norm Transformer。
3. Ruibin Xiong et al. *On Layer Normalization in the Transformer Architecture*. ICML 2020. [arXiv:2002.04745](https://arxiv.org/abs/2002.04745)。Pre-Norm 与梯度衰减分析。
4. Biao Zhang, Rico Sennrich. *Root Mean Square Layer Normalization*. NeurIPS 2019. [arXiv:1910.07467](https://arxiv.org/abs/1910.07467)。RMSNorm。
5. Noam Shazeer. *GLU Variants Improve Transformer*. 2020. [arXiv:2002.05202](https://arxiv.org/abs/2002.05202)。SwiGLU 与 $\frac{8}{3}d$ 宽度换算。
6. Jianlin Su et al. *RoFormer: Enhanced Transformer with Rotary Position Embedding*. 2021. [arXiv:2104.09864](https://arxiv.org/abs/2104.09864)。RoPE。
7. Joshua Ainslie et al. *GQA: Training Generalized Multi-Query Transformer Models from Multi-Head Checkpoints*. EMNLP 2023. [arXiv:2305.13245](https://arxiv.org/abs/2305.13245)。Grouped-Query Attention。
