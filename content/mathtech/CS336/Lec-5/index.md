---
title: Lec-5 GPU 架构与性能
date: 2026-12-06
type: docs
weight: 5
cover: flashattention-memory.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第五讲自底向上拆解 GPU 硬件架构与高性能算子设计原理。正文先对比 CPU 与 GPU 的设计目标，梳理 SM、Warp 与多级存储体系及“内存墙”矛盾；随后围绕 Roofline 模型总结低精度、算子融合、重算、合并访存、分块（Tiling）与波量化（Wave Quantization）六大手段；最后以 FlashAttention 为综合案例，推导分块矩阵乘与在线 Softmax 的核心机制。（由 Gemini 4 总结）

**关键公式**

$$
\text{Global Reads}_{\text{tiled}} = \frac{1}{T}\,\text{Global Reads}_{\text{naive}}, \qquad
\text{Waves} = \left\lceil \frac{\lceil M / B_M \rceil \cdot \lceil N / B_N \rceil}{N_{\text{SM}}} \right\rceil.
$$

$$
m^{(j)} = \max\!\left(m^{(j-1)},\, \tilde{m}^{(j)}\right), \qquad
\ell^{(j)} = e^{m^{(j-1)}-m^{(j)}}\ell^{(j-1)} + e^{\tilde{m}^{(j)}-m^{(j)}}\tilde{\ell}^{(j)}.
$$

$$
O^{(j)} = \frac{1}{\ell^{(j)}}\!\left(e^{m^{(j-1)}-m^{(j)}}\ell^{(j-1)}O^{(j-1)} + e^{\tilde{m}^{(j)}-m^{(j)}}\tilde{P}^{(j)}V^{(j)}\right).
$$
{{< /article-summary >}}

### 1. GPU 硬件与执行模型

#### 1.1 计算单元与存储层级

传统单核频率缩放（Dennard Scaling）在 2000 年代见顶后，大模型算力扩张完全依赖大规模并行硬件。**CPU 与 GPU 的根本分歧在于优化目标**：CPU 将大部分芯片面积投入复杂分支预测、乱序执行与大容量多级缓存，力求压低单条线程的**延迟（Latency）**；GPU 则大幅削减控制逻辑，把面积留给海量轻量算术单元与专用矩阵引擎，追求整体**吞吐（Throughput）**。

<figure class="ddpm-figure">
  <a href="cpu-vs-gpu.png"><img src="cpu-vs-gpu.png" alt="CPU 与 GPU 芯片面积分配对比：CPU 侧重控制逻辑与缓存，GPU 排布海量并行 ALU" style="width:100%;max-width:480px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第五讲原图（NVIDIA）：CPU 与 GPU 架构对比。</figcaption>
</figure>

在物理结构上，一颗 GPU 由数十至上百个 **SM（Streaming Multiprocessor，流多处理器）** 组成（如 A100 为 108 个 SM、H100 为 132 个 SM）。每个 SM 内部包含大量标量执行单元（SP）以及专攻低精度矩阵乘加的 **Tensor Core**——自 Volta 架构引入以来，Tensor Core 的矩阵乘吞吐已高出普通浮点算子一个数量级以上。

与此同时，过去十年硬件算力的增速远超显存带宽增速，形成了尖锐的 **Memory Wall（内存墙）**。写出高效 GPU 代码的关键，在于顺应片上到片外逐级变大却逐级变慢的存储层级：

| 存储层级 | 物理位置与作用域 | 典型容量（A100 级） | 典型延迟 | 带宽与定位 |
| --- | --- | :--: | :--: | --- |
| 寄存器（Registers） | SM 内，单线程私有 | 256 KB / SM | ~1 周期 | 最快，存放活跃操作数 |
| Shared Memory / L1 | SM 内，Thread Block 共享 | 192 KB / SM（SRAM） | ~23–33 周期 | 极高带宽，软件可控缓存 |
| L2 Cache | 芯片片上，全 SM 共享 | 40 MB（SRAM） | ~200 周期 | 跨 Block 复用热数据 |
| Global Memory（HBM） | 片外堆叠 DRAM，全局共享 | 80 GB | ~290 周期 | 容量最大但带宽最紧缺 |

片上 SRAM 的单位字节造价约是片外 HBM 的百倍，但带宽高出近一个数量级。所有高级算子优化的本质，都是**尽量把反复读取的数据留在 SRAM / 寄存器里消化，减少往返 HBM 的次数**。

#### 1.2 SIMT、Warp 与线程块

CUDA 用三层抽象把软件任务映射到硬件上，运行模式称为 **SIMT（Single Instruction, Multiple Threads）**：

- **Thread（线程）**：最细粒度的执行单元，拥有独立寄存器，执行同一份核函数代码但处理不同数据下标。
- **Warp（线程束）**：硬件调度的最小单位，固定由 32 个编号连续的线程组成，在同一时钟周期步调一致地执行同一条指令。若一个 Warp 内部遇到 if/else 分支导致不同线程走向不同路径，就会发生 **Control Divergence（控制分化）**——硬件不得不串行执行两条分支并掩码屏蔽非活跃线程，吞吐直接折半。
- **Thread Block（线程块）与 Grid（网格）**：多个 Warp 组成一个 Block，调度到同一个 SM 上执行，块内线程可通过 Shared Memory 交换数据并同步，而跨 Block 通信只能绕道慢速的全局显存；全部 Block 共同构成一次核函数启动的 Grid。

<figure class="ddpm-figure">
  <a href="gpu-memory-hierarchy.png"><img src="gpu-memory-hierarchy.png" alt="CUDA 线程、线程块、Shared Memory 与全局显存之间的映射关系" style="width:100%;max-width:500px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第五讲原图：GPU 线程块与多级存储作用域。</figcaption>
</figure>

作为对照，Google **TPU** 与 GPU 共享“轻控制 + 超大矩阵引擎 + 高速片上缓存”的核心哲学，但 TPU 采用更少、更大的脉动阵列核心（TensorCore），面向块级向量操作而非 32 线程 Warp，在规则大矩阵上效率极高，但在不规则非矩阵算子上灵活性弱于 GPU。

### 2. GPU 性能优化核心手段

#### 2.1 低精度、融合与重算

结合第二讲的 Roofline 模型，算子变慢几乎总归因于访存受限（Memory-bound）。绕开内存墙的第一组手段直接压缩访存总量：

- **低精度计算（Low Precision）**：数据位宽减半（如 fp32 降至 bf16 / fp16）不仅让 HBM 搬运量直接减半、算术强度翻倍，还能解锁 Tensor Core 硬件加速（乘法采用 16 位输入，内部累加器保持 fp32 防止精度坍塌）。
- **算子融合（Operator Fusion）**：把 HBM 比作仓库、SM 比作工厂，计算逐元素组合 $\sin^2 x + \cos^2 x$ 若不融合，需要依次启动 5 个独立核函数，中间结果反复写回 HBM 再读出；融合成单个核函数后，数据只需**一次读入寄存器、片上算完、一次写回**。现代编译器（如 torch.compile）已能自动完成这类逐元素融合。
- **激活重算（Recomputation）**：即使牺牲少量算力也能换取更少的 HBM 访存。例如三层串联 Sigmoid 的反向传播，若前向保存全部中间激活供反向读取，需执行 8 次全局显存读写；若前向只存原始输入、反向时在片上即时重算中间值，总读写可降至 5 次，在带宽受限场景下反而更快。

#### 2.2 访存合并与分块 Tiling

第二组手段从硬件访存粒度与数据复用结构入手，是手写高性能核函数的核心。

**Memory Coalescing（合并访存）** 源于 DRAM 的突发传输（Burst Mode）机制：由于激活存储行并搬入感应放大器延迟很高，HBM 每次读取都会一次性吐出一整段连续地址（如 128 字节突发段）。当一个 Warp 内 32 个连续线程访问**落入同一连续突发段的相邻地址**时，硬件将其合并为极少数 DRAM 事务；反之，若线程按大步幅跨行跳跃访问，大量随突发段读上来的字节会被丢弃，有效带宽骤降数倍。

**Tiling（分块）** 则解决矩阵乘法中的数据重复读取。朴素实现计算 $N\times N$ 矩阵乘 $P = M \cdot N$ 时，每个输出元素独立扫描一整行 $M$ 和一整列 $N$，导致输入矩阵的每个元素被从全局显存重复读取 $N$ 次。分块算法将 $M, N, P$ 切分为 $T\times T$ 的子块（Tile），分阶段把所需的 $M, N$ 子块以合并方式载入 Shared Memory，在片上完成所有子块乘累加后再加载下一组：

$$
\text{Global Reads}_{\text{tiled}} = \frac{1}{T}\,\text{Global Reads}_{\text{naive}}.
$$

每个输入元素从全局显存的读取次数由 $N$ 降至 $N/T$，**全局访存量直接压缩为原来的 $1/T$**。

<figure class="ddpm-figure">
  <a href="tiled-matmul.png"><img src="tiled-matmul.png" alt="矩阵乘法分块示意图：按子块载入 Shared Memory 复用并累加至输出子块" style="width:100%;max-width:480px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第五讲原图：分块矩阵乘法（Tiled Matmul）。</figcaption>
</figure>

分块尺寸与矩阵维度之间的几何配合，直接解释了 GPU 上经典的**方阵性能锯齿之谜**：维度越大整体越快（算术强度抬升），但在特定维度附近性能会出现周期性陡降，主因是两类量化效应：

- **Tile Alignment（块对齐）**：矩阵维度最好是 2 的幂或 64/128 的倍数，既能对齐 DRAM 突发边界，也避免边缘残余 Tile 浪费算力（这也是 Karpathy 将 GPT-2 词表从 50257 补齐到 50304 即提速约 25% 的原因）。
- **Wave Quantization（波量化）**：GPU 以“波（Wave）”为单位把所有输出 Tile 派发给 SM。以 108 个 SM 的 A100、$256\times128$ 分块为例：维度 $1792\times1792$ 恰好切成 $7\times14=98$ 个 Tile，**1 波即可跑完**；维度仅增加 1 变为 $1793\times1793$ 时，Tile 数暴增至 $8\times15=120$ 个，超出 108 个 SM 的上限，被迫拆成 **2 波**，第二波只有 12 个 SM 在干活、其余 96 个空转，实测吞吐几乎腰斩。

<figure class="ddpm-figure">
  <a href="matmul-wave-quantization.png"><img src="matmul-wave-quantization.png" alt="方阵矩阵乘法实测 FLOPs 随维度变化曲线：体现算术强度爬坡、块对齐与波量化周期锯齿" style="width:100%;max-width:480px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第五讲原图（Horace He）：方阵乘法的波量化与对齐锯齿。</figcaption>
</figure>

### 3. 案例拆解：FlashAttention

#### 3.1 分块与在线 Softmax

标准自注意力依次计算 $S = QK^\top/\sqrt{d}$、$P = \operatorname{Softmax}(S)$ 与 $O = PV$。虽然矩阵乘本身算力密集，但中间矩阵 $S, P \in \mathbb{R}^{N\times N}$ 会被完整写回 HBM 又重新读出，在长序列下带来严重的 $O(N^2)$ 访存与显存瓶颈，导致 Softmax、Mask、Dropout 等环节占据了大量墙钟时间。

**FlashAttention（Dao et al., 2022）** 综合运用了上述全部底层原则——**分块、算子融合与激活重算**——让 $S$ 和 $P$ 从始至终只存在于片上 SRAM 中，从不落地 HBM。

<figure class="ddpm-figure">
  <a href="flashattention-memory.png"><img src="flashattention-memory.png" alt="FlashAttention 的 GPU 存储层级与外层/内层分块融合流程示意" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第五讲原图（Dao et al., 2022，亦作封面）：FlashAttention 存储层级与分块融合。</figcaption>
</figure>

真正的数学难点在于 **Softmax 具有整行全局依赖**：常规数值稳定 Softmax 需要先扫完整行算出最大值 $m = \max_j s_j$，再扫一遍求归一化分母 $\ell = \sum_j e^{s_j - m}$，似乎必须把整行 $S$ 全部算完才能继续。FlashAttention 引入 **Online Softmax（Milakov & Gimelshein, 2018）** 打破这一限制：按列块逐块扫描 $K^{(j)}, V^{(j)}$ 时，只维护当前已见分块的滚动最大值 $m^{(j)}$ 与归一化因子 $\ell^{(j)}$，一旦遇到更大的局部最大值 $\tilde{m}^{(j)}$，只需用伸缩因子 $e^{m^{(j-1)} - m^{(j)}}$ 在线修正此前累积的分母与输出：

$$
\begin{aligned}
m^{(j)} &= \max\!\left(m^{(j-1)},\, \tilde{m}^{(j)}\right), \\
\ell^{(j)} &= e^{m^{(j-1)} - m^{(j)}}\ell^{(j-1)} + e^{\tilde{m}^{(j)} - m^{(j)}}\tilde{\ell}^{(j)}, \\
O^{(j)} &= \frac{1}{\ell^{(j)}}\!\left(e^{m^{(j-1)} - m^{(j)}}\ell^{(j-1)}O^{(j-1)} + e^{\tilde{m}^{(j)} - m^{(j)}}\tilde{P}^{(j)}V^{(j)}\right).
\end{aligned}
$$

通过这种伸缩求和（Telescoping Sum），最终结果与先算完完整 $N\times N$ 矩阵的数学输出**严格等价**，却完全不需要全局同步整行分数。

#### 3.2 前向融合与反向重算

在前向核函数中，外层遍历 $Q$ 的行块、内层遍历 $K, V$ 的列块：每载入一对子块进 SRAM，立刻在片上连续完成点积、局部指数、在线重缩放以及与 $V^{(j)}$ 的累加，全部列块扫完后只把最终输出块 $O_i$ 写回 HBM 一次，**HBM 访存复杂度由 $O(N^2)$ 降至 $O(N^2 d^2 / M)$**（$M$ 为 SRAM 容量）。

进入反向传播时，FlashAttention 并不保存前向的 $N\times N$ 注意力矩阵 $P$，仅额外存下每行一个标量的对数归一化统计量 $L_i = m_i + \log \ell_i$（总开销 $O(N)$），反向核函数再次按块载入 $Q, K, V, O, dO$，在 SRAM 内即时重算局部 $S$ 与 $P$ 并求出梯度。尽管多付出了一部分重算 FLOPs，但因彻底消除了 $O(N^2)$ 的 HBM 读写，整体训练速度反而快出数倍，同时将注意力激活显存压至线性 $O(N)$。

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 5: GPUs* (2025 Lecture 5 - GPUs.pdf). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲主线与配图来源。
2. Tri Dao et al. *FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness*. NeurIPS 2022. [arXiv:2205.14135](https://arxiv.org/abs/2205.14135)。IO 感知分块注意力与反向重算。
3. Maxim Milakov, Natalia Gimelshein. *Online normalizer calculation for softmax*. 2018. [arXiv:1805.02867](https://arxiv.org/abs/1805.02867)。在线 Softmax 伸缩递推算法。
4. Horace He. *Making Deep Learning Go Brrrr From First Principles* & *What Shapes Do Matrix Multiplications Like?*. 2022–2024. 工厂-仓库类比、算子融合、块对齐与波量化分析。
5. NVIDIA. *Deep Learning Performance Guide: Matrix Multiplication Background*. 2023. Tile Quantization、Wave Quantization 与 Tensor Core 精度规范。
