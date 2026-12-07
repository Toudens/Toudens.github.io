---
title: Lec-7 分布式并行基础
date: 2026-12-06
type: docs
weight: 7
cover: zero-stages.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第七讲系统梳理多卡与多节点大规模训练的并行范式与显存、通信定量分析。正文先介绍集群互联拓扑与集合通信分解，再依次拆解 DDP 与 ZeRO 1–3（FSDP）、流水线并行（PP）的气泡与零气泡调度、张量并行（TP）与序列并行（SP）对激活显存的线性压缩，最后给出 3D 并行的经典配比法则与主流大模型集群方案。（由 Gemini 4 总结）

**关键公式**

$$
\text{All-Reduce}(2N) = \text{Reduce-Scatter}(N) + \text{All-Gather}(N).
$$

$$
\text{Comm}_{\text{DDP / ZeRO-1 / ZeRO-2}} = 2N, \qquad \text{Comm}_{\text{ZeRO-3 / FSDP}} = 3N.
$$

$$
\text{Bubble Ratio}_{\text{PP}} = \frac{n_{\text{stages}} - 1}{n_{\text{micro}}}, \qquad
\text{Comm}_{\text{TP}} = 8\,bsh\,\frac{t - 1}{t}\text{ / layer}.
$$

$$
M_{\text{act}} = sbh\!\left(34 + \frac{5as}{h}\right)
\xrightarrow{\text{FA + TP + SP}}
\frac{34\,sbh}{t}.
$$
{{< /article-summary >}}

### 1. 互联拓扑与集合通信

单颗 GPU 的算力与 80 GB 级显存远远装不下百亿乃至千亿参数模型的训练状态，数据中心成为新的基本计算单元。大规模并行的理想目标是随设备数 $M$ 实现**显存容量线性扩展**与**有效算力线性扩展**，而真实瓶颈卡在分层互联带宽上：节点内多卡通过高带宽低延迟的 **NVLink** 直连，跨节点则须经由带宽低得多的 **InfiniBand / NVSwitch 网络**。架构差异上，GPU 集群偏向支持至多 256 卡级全互联（All-to-All），而 Google TPU 采用二维或三维环面网格（Toroidal Mesh）近邻直连。

多卡同步依赖标准**集合通信原语（Collective Operations）**——包括 Broadcast、Reduce、All-Gather、Reduce-Scatter 与 All-Reduce。贯穿整套分布式优化的一条核心等式是：

$$
\text{All-Reduce} = \text{Reduce-Scatter} + \text{All-Gather}.
$$

在带宽受限的大张量传输下，一次完整 All-Reduce 恰好拆成一轮 Reduce-Scatter（每卡归约并仅保留自己那 $1/M$ 分片，通信量约 $N$）加一轮 All-Gather（每卡广播自己的分片拼回完整张量，通信量约 $N$），总通信量约 $2N$，这也是带宽受限区的理论下界。

<figure class="ddpm-figure">
  <a href="allreduce-decompose.png"><img src="allreduce-decompose.png" alt="All-Reduce 分解为 Reduce-Scatter 与 All-Gather 两步集合通信的示意图" style="width:100%;max-width:500px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第七讲原图：All-Reduce 等价于 Reduce-Scatter 加 All-Gather。</figcaption>
</figure>

### 2. 数据并行与 ZeRO

#### 2.1 DDP 与静态显存瓶颈

**Naive DDP（朴素数据并行）** 将全局批大小 $B$ 均匀切分到 $M$ 张卡上（每卡 $B/M$ 样本），每张卡各自保留完整模型副本、独立前向反向，随后对梯度执行一次 All-Reduce（通信量 $2N$）并各自更新权重。DDP 在大 batch 下通信占比很低、极易扩展算力，但**静态显存完全没有缩减**——每张卡仍须独自承担全部 16 字节/参数（bf16 参数 $2N$ + bf16 梯度 $2N$ + fp32 主权重与 Adam 一二阶矩 $12N$）。

#### 2.2 ZeRO 1–3 与 FSDP

**ZeRO（Zero Redundancy Optimizer，Rajbhandari et al., 2020）** 抓住 All-Reduce 可拆解的性质，分三级消除数据并行中的冗余存储：

- **ZeRO Stage 1（分片优化器状态）**：每张卡仍存完整参数与梯度，但只维护 $1/M$ 的优化器状态。反向算出完整梯度后，用 **Reduce-Scatter** 把各自负责的分片梯度汇总到对应卡（通信量 $N$），本地更新完 $1/M$ 参数后，再用 **All-Gather** 拼回完整权重（通信量 $N$）。总通信量仍为 $2N$，**在带宽受限区几乎零额外通信代价白赚优化器显存缩减**，工程上应当默认开启。
- **ZeRO Stage 2（分片梯度 + 优化器）**：反向逐层回传时，某层梯度一算完就立刻 Reduce-Scatter 发往归属卡并释放本地副本，不再保留完整梯度向量，通信总量仍维持 $2N$。
- **ZeRO Stage 3 / FSDP（全分片）**：连模型参数也按 $1/M$ 切分，前向与反向逐块按需 All-Gather 临时拼出当前层权重、算完即刻释放，反向再 Reduce-Scatter 回收梯度。总通信量为 2 次 All-Gather 加 1 次 Reduce-Scatter（合计 **$3N$，仅比 DDP 多 50%**），且下一层的 All-Gather 可与当前层计算高度重叠以隐藏通信延迟。

<figure class="ddpm-figure">
  <a href="zero-stages.png"><img src="zero-stages.png" alt="Baseline 与 ZeRO Stage 1、2、3 分别切分优化器状态、梯度和参数的显存占用对比" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第七讲原图（Rajbhandari et al., 2020，亦作封面）：ZeRO 三阶段显存切分。</figcaption>
</figure>

以 8×A100 80GB 节点、纯 bf16 配合主权重（总静态 12 字节/参数，其中参数 2B、梯度 2B、优化器状态 8B）为例，不计激活显存时的最大可训模型规模如下：

| 策略 | 单卡显存公式（B / 参数） | 8×80GB 最大模型规模 | 通信总量 |
| --- | :--: | :--: | :--: |
| 朴素 DDP | $12$ | 约 6.7B | $2N$ |
| ZeRO Stage 1 | $2 + 2 + 8/8 = 5$ | 约 16.0B | $2N$ |
| ZeRO Stage 2 | $2 + (2+8)/8 = 3.25$ | 约 24.6B | $2N$ |
| ZeRO Stage 3（FSDP） | $12/8 = 1.5$ | 约 53.3B | $3N$ |

然而数据并行存在双重天花板：一是卡数不能无限超过有效全局批大小（超过临界批大小后收敛收益急剧衰减）；二是即便用 ZeRO-3 切空了参数，**每张卡仍须独自承受单样本的中间激活显存**。突破这两道墙需要模型并行。

### 3. 模型与序列并行

模型并行与 ZeRO-3 一样切分权重，区别在于 **ZeRO-3 跨卡搬运权重，而模型并行固定权重不动、跨卡传递激活值**。按切分维度分为沿深度切分的流水线并行与沿宽度切分的张量并行。

#### 3.1 流水线并行 PP

最朴素的逐层切分把模型按层段分到 $n_{\text{stages}}$ 张卡上，前向与反向串行接力，任一时刻只有 1 张卡在工作，利用率低至 $1/n_{\text{stages}}$。**Pipeline Parallelism（PP）** 将一个 batch 拆成 $n_{\text{micro}}$ 个微批次（Micro-batches）错峰流水推进，前向与反向交替排程（如 1F1B），使空闲气泡占有效计算的比例降为：

$$
\text{Bubble Ratio} = \frac{n_{\text{stages}} - 1}{n_{\text{micro}}}.
$$

<figure class="ddpm-figure">
  <a href="pipeline-bubble.png"><img src="pipeline-bubble.png" alt="4 阶段流水线并行的微批次排程图，显示首尾启动与排空阶段的灰色空闲气泡" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第七讲原图：流水线并行的微批次排程与气泡。</figcaption>
</figure>

PP 最大的工程优势是**通信量极低且仅为点对点传输**：相邻阶段之间每个微批次只需发送一次边界激活张量（尺寸 $bsh$），因此**非常适合部署在带宽较慢的跨节点链路上**。为了压低气泡比例，PP 要求 $n_{\text{micro}} \gg n_{\text{stages}}$（依赖较大全局 batch）；更前沿的 **Zero-Bubble Pipelining** 则把反向传播拆成“激活梯度 $B$”（关键路径，须立即传给上一阶段）与“权重梯度 $W$”（非关键路径，可灵活填空），从而把空闲气泡几乎彻底填平。

#### 3.2 张量与序列并行

**Tensor Parallelism（TP，Megatron-LM）** 沿隐藏宽度切分每层矩阵乘。在两层 MLP 中，第一个权重按列切为 $A=[A_1, A_2]$，各卡各自算完局部线性变换与逐元素 GeLU（完全无需通信）；第二个权重按行切为 $B=[B_1; B_2]$，各卡算完局部乘积后通过一次 **All-Reduce** 累加出完整输出：

<figure class="ddpm-figure">
  <a href="tensor-parallel-mlp.png"><img src="tensor-parallel-mlp.png" alt="Megatron-LM 张量并行 MLP：前层按列切分、后层按行切分，前向仅在出口做一次 All-Reduce" style="width:100%;max-width:500px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第七讲原图（Shoeybi et al., 2019）：Megatron-LM 张量并行 MLP。</figcaption>
</figure>

多头注意力同理按注意力头切分。前向中每个 Transformer 块（Attention + MLP）共需 2 次 All-Reduce，反向对称再做 2 次，总通信量约 **$8\,bsh\,\frac{t-1}{t}$ / 层**。TP 没有任何流水气泡也不依赖大 batch，但通信极度频繁且处于关键计算路径上，因此**几乎只用于节点内高带宽 NVLink 互联（通常 $t \le 8$）**，一旦跨出单机 8 卡，吞吐会急剧下跌。

即便启用了 TP，每层激活显存仍有一块顽固的残留项。根据 Korthikanti 等人（2022）的精确核算，每层总激活显存（bf16）为：

$$
M_{\text{act}} = sbh\!\left(34 + \frac{5as}{h}\right).
$$

其中 $\frac{5as}{h}$ 来自 $O(s^2)$ 的注意力分数矩阵（用 FlashAttention 或选择性重算即可消除）；余下 $34sbh$ 中，TP 可以将位于矩阵乘内部的 $24sbh$ 按并行度 $t$ 均分，却留不下 **LayerNorm（$4sbh$）、Dropout（$2sbh$）与子层输入（$4sbh$）这 $10sbh$ 的逐词元操作**，它们在每张 TP 卡上仍然完整复制。**Sequence Parallelism（SP）** 观察到这些操作沿序列维完全独立，于是顺手把原本的 All-Reduce 拆成 Reduce-Scatter 与 All-Gather，在这些非矩阵层上沿序列维做 $1/t$ 切分——**零额外通信开销，顺带把全部 $34sbh$ 激活显存都线性压缩为 $1/t$**。处理超长上下文时，还会进一步叠加 **Context Parallelism / Ring Attention** 沿序列维切分注意力计算。

### 4. 3D 并行与工程配比

综合比较四类主流并行策略的资源权衡：

| 并行方式 | 显存缩放 | 通信模式与开销 | 对 Batch 要求 | 实现复杂度 |
| --- | :--: | --- | :--: | :--: |
| DDP / ZeRO-1 | 仅缩优化器 | 每步一次 $2N$ 集合通信 | 随卡数线性增大 | 低 |
| FSDP（ZeRO-3） | 权重线性 | 每块按需通信，总计 $3N$ | 随卡数线性增大 | 低 |
| Pipeline（PP） | 权重与激活线性 | 相邻阶段点对点传激活 $bsh$ | 需较多微批次消气泡 | 高 |
| TP + SP | 权重与激活线性 | 每层多次 All-Reduce（$8bsh$ 级） | 无额外要求 | 中高 |

千亿级模型训练普遍组合使用 **3D Parallelism（TP + PP + DP）**，遵循一套简洁的工程配比法则：

1. **先把模型装进显存**：节点内优先拉满 **TP + SP**（通常到单机 8 卡 NVLink 上限）；单机仍放不下时，跨节点增加 **PP**（或带宽充足时用 FSDP）直至权重与激活刚好容纳。
2. **再用数据并行吃满集群**：把上述一组完整模型副本视作一个“模型并行单元”，沿剩余全部 GPU 扩展 **DP（配 ZeRO-1）** 提升总吞吐；若受显存所限微批次偏小，配合梯度累积或激活重算（反而常因换出更大 batch 而净赚吞吐）。

<figure class="ddpm-figure">
  <a href="3d-parallelism.png"><img src="3d-parallelism.png" alt="3D 并行拓扑示意：节点内做张量并行，跨节点排布流水线阶段，并沿数据并行维度复制多套副本" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第七讲原图：3D 并行（TP + PP + DP）组合拓扑。</figcaption>
</figure>

真实前沿训练完全印证了这套原则：Llama 3 405B 在万卡集群上叠加了 TP、CP、PP 与 DP 四维并行（同时需自动化处理高频 GPU 硬件故障）；DeepSeek-V3（MoE 671B）则用 16 路流水线并行、跨 8 节点的 64 路专家并行配 ZeRO-1，直接省去了跨卡通信昂贵的张量并行。

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 7: Parallelism Basics* (2025 Lecture 7 - Parallelism basics.pdf). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲主线与配图来源。
2. Samyam Rajbhandari et al. *ZeRO: Memory Optimizations Toward Training Trillion Parameter Models*. SC 2020. [arXiv:1910.02054](https://arxiv.org/abs/1910.02054)。ZeRO 1–3 分片策略与显存核算。
3. Mohammad Shoeybi et al. *Megatron-LM: Training Multi-Billion Parameter Language Models Using Model Parallelism*. 2019. [arXiv:1909.08053](https://arxiv.org/abs/1909.08053)。列切分与行切分张量并行。
4. Deepak Narayanan et al. *Efficient Large-Scale Language Model Training on GPU Clusters Using Megatron-LM*. SC 2021. [arXiv:2104.04473](https://arxiv.org/abs/2104.04473)。3D 并行配比法则与交错 1F1B 流水线。
5. Vijay Korthikanti et al. *Reducing Activation Recomputation in Large Transformer Models*. MLSys 2023. [arXiv:2205.05198](https://arxiv.org/abs/2205.05198)。每层激活显存公式与序列并行（SP）。
6. Penghui Qi et al. *Zero Bubble Pipeline Parallelism*. ICLR 2024. [arXiv:2401.10241](https://arxiv.org/abs/2401.10241)。将反向拆分为激活梯度与权重梯度的零气泡调度。
