---
title: Lec-10 大模型推理优化
date: 2026-12-06
type: docs
weight: 10
cover: paged-attention-logical.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十讲全面拆解大模型推理（Inference）的性能瓶颈与系统加速手段。正文先严格核算 Prefill 与 Decode 两阶段在 MLP 与 Attention 上的算术强度，通过 Llama 2 13B 算例量化延迟与吞吐权衡；再依次剖析三类加速路线——压缩 KV Cache、非 Transformer 架构、量化与剪枝蒸馏（有损），投机解码的精确拒绝采样（无损），以及 Continuous Batching 与 PagedAttention（动态服务系统）。（由 Gemini 4 总结）

**关键公式**

$$
\text{AI}_{\text{MLP}} \approx BT, \qquad
\text{AI}_{\text{Attn}} = \frac{ST}{S + T}
\implies
\begin{cases}
\text{Prefill } (T=S): & S/2, \\
\text{Decode } (T=1): & \frac{S}{S+1} < 1.
\end{cases}
$$

$$
M_{\text{total}} = 2N + B \cdot 4 L K H S, \qquad
\text{Latency} = \frac{M_{\text{total}}}{\text{BW}}, \qquad
\text{Throughput} = \frac{B}{\text{Latency}}.
$$

$$
P_{\text{accept}}(x) = \min\!\left(1,\, \frac{q(x)}{p(x)}\right), \qquad
r(x) = \frac{\max(q(x) - p(x),\, 0)}{\sum_{x'} \max(q(x') - p(x'),\, 0)}.
$$
{{< /article-summary >}}

### 1. 推理工作负载与算术强度

#### 1.1 Prefill 与 Decode 拆解

预训练是一次性投入，推理却贯穿线上对话、代码补全、评测、测试时推理（Test-time Compute）与强化学习采样全生命周期。衡量推理服务的核心指标有三项：**TTFT（Time-to-First-Token，首字延迟）** 决定交互响应感，**单步延迟（Latency，s/token）** 决定单用户吐字速度，**总吞吐（Throughput，tokens/s）** 决定单位算力成本。

若不缓存历史状态，每生成一个新 token 都把整段前缀重送一遍网络，生成 $T$ 个 token 的总复杂度高达 $O(T^3)$。引入 **KV Cache** 后，推理分为特性截然相反的两个阶段：

- **Prefill（预填充）**：对长度为 $S$ 的整段输入 prompt 一次性并行前向并写入 KV Cache，类似训练前向（$T=S$），主要决定 TTFT。
- **Decode（自回归解码）**：逐个串行生成新 token（$T=1$），每步读取全部权重与已有 KV Cache，并追加当前步的新 KV 向量。

<figure class="ddpm-figure">
  <a href="kv-cache-inference.png"><img src="kv-cache-inference.png" alt="带 KV Cache 的自回归推理流程：历史 Key 和 Value 常驻显存，每步仅计算新 token 的投影并追加缓存" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十讲原图（JAX Scaling Book）：带 KV Cache 的自回归推理。</figcaption>
</figure>

沿用 H100 硬件拐点（约 295 FLOPs/Byte），分别对 SwiGLU MLP 与 FlashAttention 核算算术强度（均以 bf16 2 字节计，假设 $BT \ll D, F$）：

- **MLP 层**：读入 $X$ 与三块权重 $W_{\text{up}}, W_{\text{gate}}, W_{\text{down}}$ 并写回结果，FLOPs 为 $6BTDF$，访存主导项为 $6DF$，故 $\text{AI}_{\text{MLP}} \approx BT$。Prefill 阶段 $BT$ 轻松超 295 处于 **Compute-bound**；Decode 阶段 $T=1$，需凑足 $B > 295$ 个并发请求才能吃满算力，因为全部请求共享同一份权重。
- **Attention 层**：每步需从 HBM 读入 $Q(B,T,D)$ 与各自独立的 $K,V(B,S,D)$，FLOPs 为 $4BSTD$，访存为 $4BD(S+T)$，分子分母的 $B$ 直接约掉，得到 $\text{AI}_{\text{Attn}} = \frac{ST}{S+T}$。Prefill（$T=S$）算术强度为 $S/2$ 属算力受限；**Decode（$T=1$）算术强度恒小于 1，且增大批大小 $B$ 毫无帮助**，因为每条请求都有自己专属的 KV Cache，无法跨样本复用。

#### 1.2 吞吐与延迟权衡算例

在解码期完全受显存带宽限制的理想假设下，单步延迟等于总读取字节数除以 HBM 带宽，总吞吐等于并发数除以单步延迟。以 **Llama 2 13B**（$L=40, D=5120, F=13824, N_q=40, d_h=128, S=1024$，bf16 权重 26.0 GB，单请求 MHA KV Cache 0.84 GB）跑在单张 80GB H100（3.35 TB/s）上为例：

| 配置（KV 头数 $K$，批大小 $B$） | 总显存占用 | 单步延迟 | 总吞吐 | 瓶颈特征 |
| --- | :--: | :--: | :--: | --- |
| MHA（$K=40$），$B=1$ | 26.9 GB | 8.0 ms | 125 tok/s | 延迟最低，算力严重闲置 |
| MHA（$K=40$），$B=64$ | 79.7 GB | 23.8 ms | 2,689 tok/s | 逼近 80GB 显存上限 |
| MHA（$K=40$），$B=256$ | 240.8 GB | 71.9 ms | 3,562 tok/s | 显存溢出，且吞吐增速钝化 |
| GQA（$K=8$），$B=64$ | 33.4 GB | 10.0 ms | 6,419 tok/s | KV 缩至 1/5，延迟与吞吐双赢 |
| GQA（$K=8$），$B=256$ | 65.6 GB | 19.6 ms | 13,067 tok/s | 顺利装入单卡，吞吐暴涨 |

这一算例直白地揭示了推理服务的**核心权衡**：增大批大小能摊薄权重读取、抬高吞吐，却会拉长单请求延迟并迅速被 KV Cache 撑爆显存；因此一切推理优化的核心杠杆都围绕**缩小 KV Cache 与权重字节数**展开。

### 2. 架构、量化与剪枝

第一大类加速路线通过改动架构或降低数值精度换取访存缩减，允许极轻微的分布变化（常配合短程蒸馏修复精度）。

#### 2.1 KV 压缩与新架构

在 Transformer 内部，压缩 KV Cache 有四条互补路径：**GQA** 跨头共享 KV（如 5:1 或 8:1 压缩）；**MLA（DeepSeek-V2/V3）** 通过低秩潜在投影将 16384 维 KV 压至 512 维再配 64 维解耦 RoPE（详见第四讲）；**CLA（Cross-Layer Attention）** 进一步在相邻层之间复用同一份 KV；**局部滑动窗口混合全局层**（如 Character.AI 每 6 层仅留 1 层全局注意力）把其余层的缓存封顶在常数窗口。

若跳出标准自回归 Transformer，前沿探索集中在两个方向：一是以 **SSM / Mamba / 线性注意力** 为代表的亚二次架构，用固定大小的隐状态 $O(1)$ 取代随长度线性膨胀的 $O(T)$ KV Cache；但由于纯状态压缩在精确键值检索（Associative Recall）上偏弱，主流强模型（如 Jamba、BASED、MiniMax-01）普遍采用**线性/SSM 层与少量全注意力层交替混合**。二是 **文本扩散模型（Diffusion LM）**，从全序列噪声出发多步并行去噪生成所有 token，打破逐词串行瓶颈，在代码补全等场景已展现出数倍吞吐潜力。

#### 2.2 量化与剪枝蒸馏

**Quantization（量化）** 直接削减单参数位宽以成倍压缩访存：bf16 为 2 字节，H100 原生支持的 **fp8（E4M3，范围 $[-240, 240]$）** 与 **int8** 为 1 字节，**int4** 仅 0.5 字节。相比开销高昂的量化感知训练（QAT），工业界多采用校准集驱动的**训练后量化（PTQ）**。

大模型 PTQ 的最大障碍是**激活离群值（Outliers）**——随着模型变大，极少数特征通道会出现极大数值，直接拉伸整个张量的量化步长并毁掉其余通道精度。两种经典解法针对性破解了这一难题：

- **LLM.int8()**：动态检测激活中的离群维度，仅将这部分通道拆出用 fp16 做混合精度矩阵乘，其余 99% 以上走 int8，精度几乎无损（但因拆解开销比纯 fp16 略慢）。
- **AWQ（Activation-aware Weight Quantization）**：观察到只有与高幅值激活相乘的那 **0.1%–1% 显著权重**对输出误差最敏感；通过按通道缩放激活与权重保护显著通道，实现纯权重低比特量化（如 int4/int3），显存直降约 4 倍、推理实测提速超 3 倍。

<figure class="ddpm-figure">
  <a href="awq-schema.png"><img src="awq-schema.png" alt="AWQ 激活感知权重量化示意：依据激活幅度识别显著权重通道并施加尺度保护以维持低比特精度" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十讲原图（Lin et al., 2023）：AWQ 激活感知权重量化。</figcaption>
</figure>

另一条压缩路径是 **结构化剪枝与蒸馏（Pruning + KD）**：NVIDIA Minitron 的标准三步法先在小校准集（如 1024 条样本）上评估各层、注意力头与隐藏维的重要性，直接裁去冗余结构得到更小模型，再用原大模型做知识蒸馏修复，比从零训练同等小模型省下数倍算力。

### 3. 无损加速：投机解码

**Speculative Decoding（投机解码 / 投机采样）** 利用了一个绝妙的硬件不对称性：**自回归生成 $k$ 个 token 需要把大模型权重读 $k$ 遍（Memory-bound），而把已有 $k$ 个候选 token 并行送进大模型校验其概率只需读一遍权重（类似 Prefill，几乎免费）**。

具体流程是：先用一个极小的**草稿模型（Draft Model）** $p$（如 8B 辅助 70B，或 1B 辅助 8B）快速自回归草拟 $\gamma$ 个候选 token（如 $\gamma=4$）；随后让**目标大模型（Target Model）** $q$ 一次前向并行算出全部 $\gamma+1$ 个位置的真实概率分布，并按**修正拒绝采样**（Modified Rejection Sampling）依次验真：

- 对每个位置上的候选词 $x \sim p$，以概率 $\min(1,\, q(x)/p(x))$ 接受；
- 一旦在某位置拒绝，立刻丢弃其后所有草稿，并从残差分布 $r(x) \propto \max(q(x) - p(x),\, 0)$ 中补采一个合法 token；若全部接受，还可顺带用目标模型末位分布多白赚 1 个 token，因此**单轮至少推进 1 个、最多推进 $\gamma+1$ 个 token**。

<figure class="ddpm-figure">
  <a href="speculative-sampling.png"><img src="speculative-sampling.png" alt="投机采样算法流程：草稿模型串行提议、目标模型并行校验并按修正拒绝采样规则无损接受或重采" style="width:100%;max-width:480px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十讲原图（Chen et al., 2023）：投机采样算法流程。</figcaption>
</figure>

可以轻松验证其**数学严格无损性**：设词表仅有 $\{A, B\}$ 且草稿高估了 $A$（$p(A) > q(A),\, p(B) < q(B)$），则残差分布把全部质量集中在 $B$（$r(A)=0, r(B)=1$）。最终采到 $A$ 的概率为 $p(A)\cdot\frac{q(A)}{p(A)} + 0 = q(A)$，采到 $B$ 的概率为 $p(B)\cdot 1 + p(A)(1-\frac{q(A)}{p(A)})\cdot 1 = p(B)+p(A)-q(A)=q(B)$——**输出分布与直接从目标大模型采样完全一致**。为进一步压低草稿开销并提升接受率，衍生出了 **Medusa**（在目标模型顶部挂载多个轻量并行预测头）与 **EAGLE**（利用目标模型高层隐特征驱动轻量草稿头）等免独立小模型方案。

### 4. 动态服务系统优化

线上真实推理流量与训练截然不同：请求随机到达且生成长度高度不齐，若按静态 batch 等待最慢请求结束再统一清空，GPU 会浪费在大量空转与 padding 上。现代推理引擎（vLLM、TensorRT-LLM、TGI）借鉴操作系统经典思想，靠两项系统革新把显存与吞吐推到极限：

- **Continuous Batching（连续批处理，Orca）**：把调度粒度从“整条请求”细化为**单步迭代（Iteration-level Scheduling）**——任一请求吐出结束符立刻腾出槽位，新到达的请求在下一个解码步马上插入。针对变长张量采用**选择性批处理（Selective Batching）**：仅 Attention 按单序列独立读取各自 KV Cache，其余所有 Linear / Norm / MLP 直接把不同长度请求的当前 token 拼接为紧凑二维张量统一执行大矩阵乘，彻底消灭 padding。
- **PagedAttention（vLLM）**：传统框架必须按最大允许长度（如 4096）为每个请求预先划出一整块连续显存，导致严重的**内部碎片**（实际只生成几百字）与**外部碎片**（空闲显存不连续无法分配），实测显存浪费常超 60%。PagedAttention 借鉴操作系统虚拟内存分页，将 KV Cache 切分为固定大小（如 16 token）的物理块（KV Block），通过逻辑块表按需动态分配、物理上不必连续，把显存浪费压至 4% 以下；同时天然支持跨请求**前缀共享与写时复制（Copy-on-Write）**——共享同一段 System Prompt 或同题并行采样多条回答时，公共前缀块只需存一份，大幅节省显存。配合 **CUDA Graphs** 固化静态计算图，还可进一步消除频繁启动小核函数的 CPU 调度延迟。

<figure class="ddpm-figure">
  <a href="paged-attention-logical.png"><img src="paged-attention-logical.png" alt="vLLM PagedAttention 逻辑块到物理块映射示意：多个请求通过块表非连续存放并共享公共前缀物理块" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十讲原图（Kwon et al., 2023，亦作封面）：PagedAttention 逻辑-物理块映射与前缀共享。</figcaption>
</figure>

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 10: Inference* (lecture_10.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲推理算术强度推导、Llama 2 13B 核算与系统优化主线来源。
2. Austin et al. *How to Scale Your Model: Inference Chapter*. Google DeepMind (JAX Scaling Book), 2025. Prefill / Decode Roofline 核算与配图来源。
3. Tim Dettmers et al. *LLM.int8(): 8-bit Matrix Multiplication for Transformers at Scale*. NeurIPS 2022. [arXiv:2208.07339](https://arxiv.org/abs/2208.07339)。离群值拆解混合精度量化。
4. Ji Lin et al. *AWQ: Activation-aware Weight Quantization for LLM Compression and Acceleration*. MLSys 2024. [arXiv:2306.00978](https://arxiv.org/abs/2306.00978)。激活感知权重量化。
5. Yaniv Leviathan et al. & Charlie Chen et al. *Fast Inference from Transformers via Speculative Decoding / Accelerating Large Language Model Decoding with Speculative Sampling*. 2022–2023. [arXiv:2211.17192](https://arxiv.org/abs/2211.17192), [arXiv:2302.01318](https://arxiv.org/abs/2302.01318)。无损投机采样算法与分布等价性证明。
6. Gyeong-In Yu et al. *Orca: A Distributed Serving System for Transformer-Based Generative Models*. OSDI 2022. Iteration-level Continuous Batching。
7. Woosuk Kwon et al. *Efficient Memory Management for Large Language Model Serving with PagedAttention* (vLLM). SOSP 2023. [arXiv:2309.06180](https://arxiv.org/abs/2309.06180)。分页 KV Cache 与前缀写时复制共享。
