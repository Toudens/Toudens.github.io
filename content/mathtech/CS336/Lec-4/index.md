---
title: Lec-4 混合专家模型 MoE
date: 2026-12-06
type: docs
weight: 4
cover: moe-finegrained-shared.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第四讲围绕混合专家模型（MoE）展开，阐明如何借助条件计算将总参数量与单步计算量解耦。正文依次拆解 Top-k 路由范式、细粒度与共享专家拆分、Switch 辅助均衡损失与 DeepSeek-V3 无损偏置均衡、路由数值稳定与多卡系统开销，最后串联 DeepSeek MoE 演进与 MLA 潜在注意力机制。（由 Gemini 4 总结）

**关键公式**

$$
h_t = u_t + \sum_{i=1}^{N} g_{i,t}\,\operatorname{FFN}_i(u_t), \qquad
g_{i,t} = \begin{cases}
s_{i,t}, & s_{i,t} \in \operatorname{Topk}(\{s_{j,t}\}, K), \\
0, & \text{otherwise}.
\end{cases}
$$

$$
\mathcal{L}_{\text{aux}} = \alpha N \sum_{i=1}^{N} f_i P_i, \qquad
f_i = \frac{1}{T}\sum_{x\in\mathcal{B}} \mathbf{1}\{\arg\max p(x)=i\}, \qquad
P_i = \frac{1}{T}\sum_{x\in\mathcal{B}} p_i(x).
$$

$$
\langle h_q W^Q,\, W^{UK} c_t^{KV}\rangle = \langle h_q W^Q W^{UK},\, c_t^{KV}\rangle.
$$
{{< /article-summary >}}

### 1. MoE 核心思想

稠密 Transformer 每次前向都要激活全部参数，模型容量与单 token 算力严格绑定。**MoE（Mixture of Experts）** 将每个 Transformer 块中的单个大前馈网络（FFN）替换为 $N$ 个并行子网络（专家）与一个轻量路由层（Router），每个 token 只激活其中 $K$ 个专家（$K \ll N$），从而**在不增加单步 FLOPs 的前提下成倍扩展总参数量**。

这一解耦带来了三项核心收益：在相同计算预算下，参数量更大的稀疏模型验证 Loss 显著低于稠密基线；达到同等下游精度时，稀疏架构所需训练算力可缩减数倍（Switch Transformer 与 OLMoE 均有实证）；各专家相互独立，天然适合按专家切分到多卡并行。代价则集中在系统与优化两侧——**全部专家权重仍须常驻显存**，跨卡路由引入 All-to-All 通信，且离散选通难以直接求导，训练目标更具启发式且易失稳。

### 2. 路由机制与专家拆分

#### 2.1 Top-k 路由范式

路由决定了 token 与专家之间的映射关系，文献中主要探索过三类思路：一是**Token 选择专家**（Token-choice Top-k），每个 token 按门控打分挑出最高的 $K$ 个专家；二是**专家选择 Token**（Expert-choice），每个专家固定挑出得分最高的若干 token，天然负载均衡但破坏了自回归推理的因果性；三是通过强化学习（REINFORCE）或线性指派做全局优化，因梯度方差大或在线求解开销高而较少用于现代大模型。

工业界几乎统一采用 **Token-choice Top-k**。对输入表示 $u_t$，路由器经线性投影计算与各专家质心 $e_i$ 的亲和度 $s_{i,t}$ 并保留前 $K$ 项加权求和：

$$
h_t = u_t + \sum_{i=1}^{N} g_{i,t}\,\operatorname{FFN}_i(u_t), \qquad
g_{i,t} = \begin{cases}
s_{i,t}, & s_{i,t} \in \operatorname{Topk}(\{s_{j,t}\}, K), \\
0, & \text{otherwise}.
\end{cases}
$$

不同模型在归一化位置上略有分歧：早期路由（如 DeepSeekMoE V1/V2）先对全部 $N$ 个专家做 Softmax 再取 Top-k；Mixtral、DBRX 与 DeepSeek-V3 则**先取 Top-k 再对选中的 $K$ 个权重做归一化**（DeepSeek-V3 使用 Sigmoid 打分后在 Top-k 内按和归一化），避免未入选专家的 logit 分布干扰激活专家的相对权重。

<figure class="ddpm-figure">
  <a href="moe-top2-routing.png"><img src="moe-top2-routing.png" alt="Token-choice Top-2 路由机制示意图：每个 token 经路由器分配给两个并行前馈专家" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第四讲原图（Fedus et al., 2022）：Top-2 路由机制。</figcaption>
</figure>

#### 2.2 细粒度与共享专家

早期 MoE（如 Mixtral 8×7B）沿用粗粒度拆分：每个专家与标准 FFN 等宽，每次激活 $K=2$。现代架构在此基础上引入两项关键改进，代表设计源自 DeepSpeed-MoE 与 DeepSeekMoE：

第一是 **Fine-grained Experts（细粒度专家）**。在总参数量与单步激活参数量不变的前提下，将每个粗粒度专家按隐藏维切小为 $m$ 份，同时把总专家数 $N$ 与激活数 $K$ 同步放大 $m$ 倍。组合数由 $\binom{N}{K}$ 骤增至 $\binom{mN}{mK}$，显著提升专家特化灵活度。

第二是 **Shared Experts（共享专家）**。划出少量始终激活的常驻专家承接跨语境通用知识，让其余路由专家专注细领域特征，减少不同路由专家之间重复学习基础语法的冗余。DeepSeek 消融表明细粒度与共享专家均有增益，而 OLMoE 消融显示**细粒度拆分带来的收益最为稳健**，共享专家则视架构配比而定。

<figure class="ddpm-figure">
  <a href="moe-finegrained-shared.png"><img src="moe-finegrained-shared.png" alt="传统 Top-2 MoE、细粒度专家拆分与加入共享专家三种架构并排对比" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第四讲原图（Dai et al., 2024，亦作封面）：细粒度与共享专家拆分。</figcaption>
</figure>

下表对比了几代代表性 MoE 模型的路由配置（细粒度比例指单个路由专家宽度相对标准 FFN 的缩减倍数）：

| 模型 | 路由专家数 $N$ | 激活数 $K$ | 共享专家 | 细粒度比例 |
| --- | :--: | :--: | :--: | :--: |
| Switch Transformer | 64 | 1 | 0 | 1 |
| Mixtral 8×7B | 8 | 2 | 0 | 1 |
| DeepSeekMoE V1 | 64 | 6 | 2 | 1/4 |
| Qwen1.5-MoE | 60 | 4 | 4 | 1/8 |
| OLMoE | 64 | 8 | 0 | 1/8 |
| DeepSeek-V3 | 256 | 8 | 1 | 1/14 |
| Llama 4 Maverick | 128 | 1 | 1 | 1/2 |

### 3. 负载均衡与训练稳定

#### 3.1 负载均衡损失与偏置

离散选通会触发严重的**马太效应（Routing Collapse）**：初始化阶段略占优势的专家收到更多 token，得到更充分梯度更新后进一步拉大优势，最终所有流量塌缩到极少数专家上，既浪费容量又拖垮多卡并行效率。早期工作尝试在路由打分中加入高斯噪声或乘性抖动（Jitter）以鼓励探索，但仅靠随机扰动不足以维持均匀负载。

Switch Transformer 给出的标准解法是附加可微的**辅助负载均衡损失（Auxiliary Load-Balancing Loss）**。对批内 $T$ 个 token，记 $f_i$ 为实际路由到专家 $i$ 的 token 比例，$P_i$ 为路由器分配给专家 $i$ 的平均概率：

$$
\mathcal{L}_{\text{aux}} = \alpha N \sum_{i=1}^{N} f_i P_i.
$$

尽管 $f_i$ 来自不可微的指示函数，将其视作常数系数后，$\mathcal{L}_{\text{aux}}$ 对路由概率 $p_i(x)$ 的梯度正比于 $f_i$：**被高频选中的专家会受到更强的概率压制**，当 $f_i = P_i = 1/N$ 时损失达到最小值 $\alpha$。在多卡场景下，DeepSeek V1/V2 还扩展出设备级均衡损失（Device-level Balance）与通信均衡损失，防止某一节点成为带宽热点。

<figure class="ddpm-figure">
  <a href="moe-load-balancing.png"><img src="moe-load-balancing.png" alt="有无负载均衡损失时的训练曲线与各专家 token 分配比例对比：去掉均衡损失后流量迅速塌缩至少数专家" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第四讲原图（OLMoE）：辅助负载均衡损失对路由塌缩的抑制作用。</figcaption>
</figure>

辅助损失过小无法阻止塌缩，过大又会干扰语言建模主目标。**DeepSeek-V3 提出 Auxiliary-Loss-Free Balancing（无辅助损失均衡）**：为每个专家维护一个不参与反向传播的动态偏置 $b_i$，仅在 Top-k 选通判断时使用 $s_{i,t} + b_i$，实际加权仍用原始 $s_{i,t}$。每步统计各专家负载，过载时将 $b_i$ 减小一个固定步长 $\gamma$，欠载时增大 $\gamma$；同时仅保留极小权重的序列级辅助损失，防止单条序列内部过度失衡。

#### 3.2 稳定性、系统与微调

工程落地中，MoE 还面临四类特有问题：

- **路由数值稳定**：ST-MoE（Zoph et al., 2022）发现稀疏路由比稠密模型更易发散，源头常在路由器的低精度指数运算。标准对策是将**路由器独立保持 fp32 精度**，并对路由 logits 施加 **Router Z-loss**（$\lambda \frac{1}{T}\sum_t (\log \sum_i e^{z_{t,i}})^2$）抑制指数爆炸。
- **Token Dropping 与批次随机性**：早期静态张量实现为每个专家预设固定容量上限（Capacity Factor），超额 token 会被直接丢弃并走残差直连。由于容量按整个推理 batch 共享，同一请求的输出可能受同批次其他用户请求影响而出现细微非确定性；现代库（如 **MegaBlocks**）改用块稀疏矩阵乘法（Block-sparse GEMM）动态打包变长专家负载，在避免丢弃 token 的同时保持 GPU 高利用率。
- **专家并行（Expert Parallelism）**：将不同专家分摊到不同 GPU 上，前向与反向通过 All-to-All 通信把 token 发往对应设备，适合在大规模集群上与数据并行、流水线并行协同使用。
- **微调过拟合与 Upcycling**：总参数量极大导致 MoE 在小规模微调集上容易过拟合，缓解手段包括只微调非 MoE 层或扩大指令微调数据量（如 DeepSeek 使用 140 万条 SFT 样本）。此外，**Sparse Upcycling** 将已训练好的稠密模型 FFN 权重复制多份初始化为专家，配合新路由器继续预训练（如 MiniCPM 与 Qwen1.5-MoE），能以远低于从零训练的成本获得 MoE 增益。

### 4. DeepSeek MoE 与 MLA

以 DeepSeek 三代架构演进可以清晰串联现代 MoE 的完整系统设计：

| 版本 | 参数规模（总 / 激活） | 核心演进 |
| --- | :--: | --- |
| DeepSeekMoE V1 | 16B / 2.8B | 2 共享 + 64 细粒度路由（激活 6），专家级与设备级均衡损失 |
| DeepSeek-V2 | 236B / 21B | 2 共享 + 160 路由（激活 6），Top-M 设备限流路由、通信均衡损失、引入 **MLA** |
| DeepSeek-V3 | 671B / 37B | 1 共享 + 256 路由（激活 8），Sigmoid 门控、**无损偏置均衡**、**MTP** 多步预测 |

当模型参数通过 MoE 大幅扩展后，推理阶段的显存瓶颈迅速转向 **KV Cache**。DeepSeek V2/V3 为此引入 **MLA（Multi-Head Latent Attention，多头潜在注意力）**：不再为每个注意力头单独缓存完整的 Key 与 Value，而是先将隐状态 $h_t$ 降维压缩为一个低维共享潜在向量 $c_t^{KV} = W^{DKV} h_t$，需要时再经升维矩阵还原为 $k_t = W^{UK} c_t^{KV}$、$v_t = W^{UV} c_t^{KV}$。

<figure class="ddpm-figure">
  <a href="deepseek-mla.png"><img src="deepseek-mla.png" alt="MHA、GQA、MQA 与 DeepSeek MLA 架构对比：MLA 通过低维潜在向量联合压缩 Key 和 Value 缓存" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第四讲原图（DeepSeek-V2）：MHA、GQA、MQA 与 MLA 对比。</figcaption>
</figure>

MLA 的精妙之处在于**矩阵吸收（Matrix Absorption）**：不考虑位置编码时，注意力点积满足：

$$
\langle h_q W^Q,\, W^{UK} c_t^{KV}\rangle = \langle h_q (W^Q W^{UK}),\, c_t^{KV}\rangle.
$$

推理时可将 $W^{UK}$ 直接吸收进 Query 投影矩阵，$W^{UV}$ 吸收进输出投影矩阵，从而**无需在解码时还原高维 K、V，仅缓存紧凑的 $c_t^{KV}$**，使单 token 缓存量低于 GQA 同时保留接近 MHA 的表达力。但加入 RoPE 后，位置相关的旋转矩阵夹在 $W^Q$ 与 $W^{UK}$ 之间（$h_q W^Q R_q^\top R_k W^{UK} c_t^{KV}$），破坏了静态矩阵合并。DeepSeek 的解法是 **Decoupled RoPE（解耦旋转位置编码）**：为 Query 和 Key 额外划出极少维度专门施加 RoPE 并单独缓存共享旋转键 $k_t^R$，其余主干维度保持无旋转的潜在压缩，兼顾位置感知与低显存占用。

此外，DeepSeek-V3 在训练阶段引入了轻量级的 **MTP（Multi-Token Prediction）** 模块，额外预测紧邻的未来 token，既在预训练期提供更稠密的监督信号，也可在推理时直接复用为草稿头以支持投机解码。

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 4: Mixture of Experts* (2025 Lecture 4 - MoEs.pdf). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲主线与配图来源。
2. William Fedus, Barret Zoph, Noam Shazeer. *Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity*. JMLR 2022. [arXiv:2101.03961](https://arxiv.org/abs/2101.03961)。Top-1 路由与辅助负载均衡损失。
3. Barret Zoph et al. *ST-MoE: Designing Stable and Transferable Sparse Expert Models*. 2022. [arXiv:2202.08906](https://arxiv.org/abs/2202.08906)。Router FP32、Z-loss 与微调稳定性分析。
4. Damai Dai et al. *DeepSeekMoE: Towards Ultimate Expert Specialization in Mixture-of-Experts Language Models*. ACL 2024. [arXiv:2401.06066](https://arxiv.org/abs/2401.06066)。细粒度专家拆分与共享专家架构。
5. DeepSeek-AI. *DeepSeek-V2 & DeepSeek-V3 Technical Reports*. 2024. [arXiv:2405.04434](https://arxiv.org/abs/2405.04434), [arXiv:2412.19437](https://arxiv.org/abs/2412.19437)。MLA、Decoupled RoPE、无损偏置均衡与 MTP。
6. Niklas Muennighoff et al. *OLMoE: Open Mixture-of-Experts Language Models*. 2024. [arXiv:2409.02060](https://arxiv.org/abs/2409.02060)。开源 MoE 路由与均衡消融实验。
