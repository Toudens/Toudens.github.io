---
title: Lec-2 PyTorch 资源核算
date: 2026-12-06
type: docs
weight: 2
cover: roofline-h100-light.svg
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第二讲建立大模型训练的资源核算框架，将算力（FLOPs）、显存带宽（Arithmetic Intensity）与显存容量落到具体公式和数值上。正文依次介绍浮点精度与 AMP、einops / einsum、H100 上的 Roofline 算例、单层反向传播与 6ND 公式、主流优化器演进，以及显存组成与两类激活显存压缩方法。（由 Gemini 4 总结）

**关键公式**

$$
\begin{aligned}
\text{FLOPs}_{\text{matmul}} &= 2BDK, \qquad \text{AI} = \frac{\text{FLOPs}}{\text{Bytes}}, \\
\text{AI}_{\text{linear}} &= \frac{BDK}{BD+DK+BK}, \qquad \text{Ridge} = \frac{\text{Peak FLOP/s}}{\text{HBM Bytes/s}}.
\end{aligned}
$$

$$
h_2 = h_1 w_2, \qquad \nabla_{h_1} = \nabla_{h_2} w_2^\top, \qquad \nabla_{w_2} = h_1^\top \nabla_{h_2}.
$$

$$
\text{FLOPs}_{\text{train}} = 2ND + 4ND = 6ND, \qquad \text{FLOPs}_{\text{ckpt}} = 8ND.
$$

$$
\begin{aligned}
m_t &= \beta_1 m_{t-1} + (1 - \beta_1) g_t, & \hat{m}_t &= \frac{m_t}{1 - \beta_1^t}, \\
v_t &= \beta_2 v_{t-1} + (1 - \beta_2) g_t^2, & \hat{v}_t &= \frac{v_t}{1 - \beta_2^t}, \\
w_t &= w_{t-1} - \frac{\eta}{\sqrt{\hat{v}_t} + \epsilon} \hat{m}_t.
\end{aligned}
$$

$$
\begin{aligned}
M_{\text{static}} &= 2N + 2N + 12N = 16N, \\
M_{\text{act}} &= 2BLD \xrightarrow{\text{ckpt}} O(BD\sqrt{L}).
\end{aligned}
$$
{{< /article-summary >}}

### 1. 浮点精度与 AMP

#### 1.1 fp32 / fp16 / bf16

大模型训练常用 16 位浮点数将显存和带宽减半。PyTorch 三种常用格式——float32（fp32，4B）、float16（fp16，2B）与 bfloat16（bf16，2B）——区别在于**指数位决定动态范围，尾数位决定精度 eps**：

| 格式 | 符/指/尾 | 最大值 | eps | 常见用途 |
| --- | :--: | :--: | :--: | --- |
| fp32 | 1/8/23 | $3.4\times10^{38}$ | $1.2\times10^{-7}$ | 优化器状态与数值敏感算子 |
| fp16 | 1/5/10 | $65504$ | $9.8\times10^{-4}$ | 易溢出，通常需配 Loss Scaling |
| bf16 | 1/8/7 | $3.4\times10^{38}$ | $7.8\times10^{-3}$ | 与 fp32 同范围，训练主力格式 |

**bf16 降低了小数精度**（在 1.0 附近最小步长约 0.0078），**但保留了与 fp32 相同的动态范围**。像 $10^{-8}$ 这样的极小正数在 bf16 中依然可以正常表示，而 fp16 的最小正常数约 $6.1\times10^{-5}$，遇到更小的梯度容易下溢归零。

<figure class="ddpm-figure">
  <a href="bf16.png"><img src="bf16.png" alt="bfloat16 的 16 位二进制布局：1 位符号、8 位指数与 7 位尾数" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:8px;" /></a>
  <figcaption>CS336 第二讲原图：bfloat16 位宽布局。</figcaption>
</figure>

#### 1.2 AMP 与 GPU 显存

**AMP（Automatic Mixed Precision，torch.autocast）** 按算子类型自动选择精度：**矩阵乘法等大算力算子使用 bf16，数值敏感算子保留 fp32**。Linear、Conv 等算子在 bf16 下可以充分利用 Tensor Core，且硬件内部以更高精度累加，单个元素的舍入误差在大规模求和里基本抵消；而 exp、Softmax、LayerNorm / RMSNorm 与损失函数对微小差值或指数放大较为敏感，保留 fp32 能避免数值溢出或 NaN。

在 PyTorch 中排查显存时，常用 torch.cuda.get_device_properties(i) 查看显卡硬件参数，用 torch.cuda.memory_allocated() 查看当前张量占用的显存字节数。需要 GPU 张量时，直接指定 device="cuda:0" 原地创建，可以省去先在 CPU 分配再 .to("cuda:0") 拷贝的额外开销。

<figure class="ddpm-figure">
  <a href="cpu-gpu.png"><img src="cpu-gpu.png" alt="CPU 内存经由 PCI 总线连接 GPU 流多处理器与显存的硬件示意" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:8px;" /></a>
  <figcaption>CS336 第二讲原图：CPU 与 GPU 内存架构。</figcaption>
</figure>

### 2. einops 与 einsum

传统的 x @ y.transpose(-2, -1) 或 x.sum(dim=-1) 需要靠上下文推断 -1、-2 对应哪个维度，在多头注意力中很容易把轴序写错。einops 将维度名称直接写进表达式，下面用一组“拆分 $\to$ 变换 $\to$ 合并”的流程演示多头投影：

```python
import torch
from einops import einsum, rearrange, reduce

# seq=3, total_hidden=8（2 个 head × 每 head 4 维拼接而成）
x = torch.ones(3, 8)
w = torch.ones(4, 4)  # 单 head 内部变换 (h1, h2)

# 1. 拆维度：(3, 8) -> (3, 2, 4)
x = rearrange(x, "seq (heads h1) -> seq heads h1", heads=2)

# 2. 对每 head 内部的 h1 维做矩阵乘：(3, 2, 4) -> (3, 2, 4)
x = einsum(x, w, "... h1, h1 h2 -> ... h2")

# 3. 合回总隐藏维：(3, 2, 4) -> (3, 8)
x = rearrange(x, "seq heads h2 -> seq (heads h2)")

# 4. 归约求和：消掉 hidden 维，等价于 x.sum(dim=-1)
s = reduce(x, "... hidden -> ...", "sum")
```

einsum 的规则很直接：**只在箭头左侧出现、右侧未出现的维度**（如上例的 h1）会做对应相乘并求和收缩；**两侧都出现的维度**保持保留，并按右侧顺序自动完成转置与重排。

### 3. FLOPs 与 Roofline

#### 3.1 矩阵乘法 FLOPs

单层线性变换将 $B$ 个 $D$ 维向量经权重 $W \in \mathbb{R}^{D\times K}$ 映射为 $B$ 个 $K$ 维输出，即 $(B, D) \times (D, K) \to (B, K)$。输出矩阵有 $BK$ 个元素，每个元素由两个长度 $D$ 的向量做点积（$D$ 次乘法和 $D$ 次加法，共 $2D$ FLOPs），因此**一次矩阵乘法的计算量为 $2BDK$ FLOPs**。

相比之下，同尺寸矩阵的逐元素激活（ReLU / GELU）或矩阵加法只需 $O(BD)$ FLOPs，少了一个数千维的因子 $K$。当矩阵维度较大时，**估算大模型算力只需统计矩阵乘法**。

#### 3.2 Arithmetic Intensity

GPU 执行算子的耗时主要由两部分决定，总时间近似取两者的较大值：一是数据在 HBM 显存与片上 SRAM / 寄存器之间读写的时间（课程代码记为 communication_time，指片内外访存而非多卡通信），二是计算单元执行浮点运算的时间（computation_time）。定义 **Arithmetic Intensity（算术强度，AI）** 与 **Hardware Ridge（硬件拐点）**，即可直接判断瓶颈：

$$
\text{AI} = \frac{\text{FLOPs}}{\text{Bytes}}, \qquad \text{Hardware Ridge} = \frac{\text{Peak FLOP/s}}{\text{HBM Bytes/s}}.
$$

以 NVIDIA H100 SXM 为例，bf16 稠密算力 $989.5\text{ TFLOP/s}$、HBM 带宽 $3.35\text{ TB/s}$，硬件拐点为：

$$
\text{H100 Ridge} = \frac{989.5 \times 10^{12}}{3.35 \times 10^{12}} \approx 295.4\text{ FLOPs/Byte}.
$$

也就是说，每从 HBM 读取或写入 1 字节数据，至少要伴随约 295 次浮点运算才能发挥 H100 的峰值算力。算术强度低于这一阈值的算子属于 **Memory-bound**，高于此阈值则属于 **Compute-bound**。

#### 3.3 ReLU 与线性层算例

先看逐元素算子。在 H100 上对 $n = 1024^2 = 1{,}048{,}576$ 个 bf16 元素执行 ReLU，需要读一次输入、写一次输出，总访存量为 $4n = 4{,}194{,}304\text{ Bytes}$，计算量仅为 $n$ 次比较。代入 H100 规格，访存耗时约 $1.252\,\mu\text{s}$，计算耗时仅 $1.060\,\text{ns}$，算术强度为 $0.25\text{ FLOPs/Byte}$。**访存耗时是计算耗时的 1181 倍，逐元素算子严重 Memory-bound**，这也是后续通过 Kernel Fusion 减少中间结果反复读写显存的根本原因。

对 bf16 线性层 $(B, D) \times (D, K)$，计算量 $2BDK$，读写 $X, W, Y$ 占 $2(BD + DK + BK)$ 字节，AI 为：

$$
\text{AI} = \frac{BDK}{BD + DK + BK}.
$$

取模型宽度 $D = K = 4096$，训练与自回归解码推理呈现出完全相反的瓶颈：

| 阶段 | $B$ | AI（FLOPs/Byte） | 瓶颈 |
| --- | :--: | :--: | --- |
| 批量训练 | 4096 | $\approx 1365$ | Compute-bound（算力受限） |
| 单条解码 | 1 | $\approx 1.0$ | Memory-bound（带宽受限） |

训练时权重 $W$ 读入片上一次，可以被 4096 个 token 反复复用，计算单元得以充分利用；而单条自回归解码每生成一个 token 都要把整份权重从 HBM 完整读取一遍，大部分时间花在数据搬运上。

<figure class="ddpm-figure paper-diagram" style="--diagram-width:540px;">
  <a class="paper-diagram-light" href="roofline-h100-light.svg"><img src="roofline-h100-light.svg" alt="NVIDIA H100 SXM bf16 的双对数 Roofline 曲线，标出 ReLU、单条解码与批量训练三个算例的位置" /></a>
  <a class="paper-diagram-dark" href="roofline-h100-dark.svg"><img src="roofline-h100-dark.svg" alt="NVIDIA H100 SXM bf16 的双对数 Roofline 曲线，标出 ReLU、单条解码与批量训练三个算例的位置" /></a>
  <figcaption>本文自绘（亦作封面）：H100 SXM Roofline 模型。</figcaption>
</figure>

### 4. 反向传播与 6ND

#### 4.1 单层反向维度展开

批量训练中，中间激活 $h_1$ 不是单个 $D$ 维向量，而是 **$(B, D_{\text{in}})$ 矩阵**，每行对应一个 token 的特征向量。考虑单层线性变换 $h_1 \xrightarrow{w_2} h_2$（$w_2 \in \mathbb{R}^{D_{\text{in}} \times D_{\text{out}}}$、$h_2 \in \mathbb{R}^{B \times D_{\text{out}}}$），前向与反向共三次矩阵乘法：

```python
# 前向：(B, in) @ (in, out) -> (B, out)
h2 = einsum(h1, w2, "batch in, in out -> batch out")

# 反向 1（传给上游激活）：等价于 h2_grad @ w2.T
# (B, out) @ (out, in) -> (B, in)
h1_grad = einsum(h2_grad, w2, "batch out, in out -> batch in")

# 反向 2（计算本层权重梯度）：等价于 h1.T @ h2_grad
# (in, B) @ (B, out) -> (in, out)
w2_grad = einsum(h2_grad, h1, "batch out, batch in -> in out")
```

反向两句 einsum 看似没有首尾对齐，实际在内部完成了转置：h1_grad 收缩 out 维，等价于 $h_2.\text{grad} \cdot w_2^\top$；w2_grad 收缩 batch 维，将 $B$ 个 token 的梯度累加为 $(D_{\text{in}}, D_{\text{out}})$，即 $h_1^\top \cdot h_2.\text{grad}$。

#### 4.2 6ND 与 Attention 边界

上述三次矩阵乘法涉及相同的维度 $(B, D_{\text{in}}, D_{\text{out}})$，每次计算量均为 $2 B D_{\text{in}} D_{\text{out}}$。对全网线性层求和，记参数量为 $N$、训练 token 数为 $D$，前向 $2ND$、反向 $4ND$，**完整一步训练的算力约为 $6ND$**：

$$
\text{FLOPs}_{\text{train}} = 2ND + 4ND = 6ND.
$$

6ND 只计入带权重参数的矩阵乘法（MLP 与 Q/K/V/O 投影）。不含参数的注意力点积（$QK^\top$ 与 $\text{Attn}\cdot V$）在序列长为 $S$ 时，单层每 token 训练开销约 $12 S d$，同层参数部分约 $72 d^2$。**常规短序列（$S \ll 6d$）下 6ND 足够准确；超长上下文（$S$ 接近或超过 $6d$）时注意力的 $O(S^2)$ 项会反超**，估算需单独补上。

### 5. 优化器演进

反向传播算出参数梯度 $g_t = w.\text{grad}$ 后，优化器根据梯度更新权重 $w_t$。设学习率为 $\eta$、防除零常数为 $\epsilon$（常取 $10^{-8}$），以下平方、除法和开方均按元素执行。

| 优化器 | 状态更新 | 权重更新 |
| --- | --- | --- |
| SGD | — | $w_t = w_{t-1} - \eta g_t$ |
| Momentum | $m_t = \beta m_{t-1} + (1-\beta)g_t$ | $w_t = w_{t-1} - \eta m_t$ |
| AdaGrad | $G_t = G_{t-1} + g_t^2$ | $w_t = w_{t-1} - \eta g_t / (\sqrt{G_t}+\epsilon)$ |
| RMSProp | $v_t = \beta_2 v_{t-1} + (1-\beta_2)g_t^2$ | $w_t = w_{t-1} - \eta g_t / (\sqrt{v_t}+\epsilon)$ |

Momentum 对梯度做指数滑动平均 $m_t$（常取 $\beta=0.9$），用于平滑单步采样带来的波动；AdaGrad 累加历史梯度平方 $G_t$ 以自适应缩放步长，但 $G_t$ 单调递增会导致后期更新步长趋近于零；RMSProp 将累加改为滑动平均 $v_t$（常取 $\beta_2=0.99$），只反映近期的梯度幅度。

**Adam** 结合了 Momentum 的方向平滑与 RMSProp 的自适应步长，并加入 Bias Correction 抵消 $m_0=v_0=0$ 在训练初期带来的偏零估计（大模型常用 $\beta_1=0.9, \beta_2=0.95$）：

$$
\begin{aligned}
m_t &= \beta_1 m_{t-1} + (1 - \beta_1) g_t, & \hat{m}_t &= \frac{m_t}{1 - \beta_1^t}, \\
v_t &= \beta_2 v_{t-1} + (1 - \beta_2) g_t^2, & \hat{v}_t &= \frac{v_t}{1 - \beta_2^t}, \\
w_t &= w_{t-1} - \frac{\eta}{\sqrt{\hat{v}_t} + \epsilon} \hat{m}_t.
\end{aligned}
$$

由于 $(1 - \beta_2)$ 很小，如果用 bf16 在数万步中持续累加微小增量，舍入误差会导致滑动平均失效，因此 **Adam 的状态 $m_t, v_t$ 通常必须用 fp32（每数 4B）保存**。

### 6. 显存核算与优化

#### 6.1 显存组成与 70B 算例

设模型共 $L$ 层、宽 $D$、每层权重 $D\times D$（总参数 $N = LD^2$），单步处理 $B$ 个 token，训练显存分为四部分：

| 组成部分 | 精度 | 显存 | 生命周期 |
| --- | :--: | :--: | --- |
| 模型参数 | bf16 | $2N$ | 全程常驻 |
| 参数梯度 | bf16 | $2N$ | 反向累加至 step() |
| 优化器状态 | fp32 | $12N$ | 全程常驻 |
| 中间激活值 | bf16 | $2BLD$ | 前向暂存，反向释放 |

表中的优化器状态按混合精度 Adam 计算：一阶矩 $m_t$（$4N$）、二阶矩 $v_t$（$4N$）再加一份 fp32 Master Weights 副本（$4N$）共占 $12N$；加上模型参数与梯度，静态常驻显存合计 **16B / 参数**（若不保留 Master Weights 则为 12B / 参数）。

以 70B 模型为例，这一量级差异非常明显：**推理仅加载 bf16 权重约需 140 GB；进入训练后，单是静态常驻显存就会升至 1120 GB**（$70\times10^9 \times 16$），尚未计入激活值就需要 14 张 80GB H100。

#### 6.2 梯度与激活显存辨析

> [!Note] **反向传播同样会算 $h.\text{grad}$，显存核算为何只计参数梯度？**
> 关键在于变量的生命周期。**参数梯度 $w.\text{grad}$ 需要全程保留**，等整趟反向传播完成后由 optimizer.step() 统一更新权重；而**激活梯度 $h.\text{grad}$ 是临时变量**——第 $\ell$ 层用 $h_\ell.\text{grad}$ 算出 $w_\ell.\text{grad}$ 和 $h_{\ell-1}.\text{grad}$ 后，$h_\ell.\text{grad}$ 即可释放。任意时刻显存中最多保留 1～2 层的激活梯度，相对全网常驻部分可以忽略。

> [!Note] **为什么激活值显存要乘 $B$，参数和梯度不乘？**
> 权重 $W$ 由批内全部 $B$ 个 token 共享；参数梯度在 $w.\text{grad} = h_1^\top \cdot h_2.\text{grad}$ 中已沿 batch 维求和折叠回 $(D, D)$。但计算这一步时，反向走到第 $\ell$ 层必须读取前向阶段为这 $B$ 个 token 各自算出的特征矩阵 $h_{\ell-1} \in \mathbb{R}^{B \times D}$，无法提前合并，因此**激活值显存严格正比于 $B$**。

#### 6.3 梯度累积

模型规模确定后，静态显存基本固定，单卡降低峰值显存的直接办法是压缩激活显存 $2BLD$ 中的 $B$ 或 $L$。

较大的 Batch Size（如 $B=1024$）有助于稳定梯度方向，但激活显存可能超出显卡容量。**梯度累积（Gradient Accumulation）** 利用总梯度等于样本梯度之和的性质：将 $B=1024$ 拆为 4 个 micro_batch = 256 依次执行前向和反向，期间不清空梯度让 PyTorch 自动累加，凑满 4 步后再更新权重。**数学上与单次大 batch 完全等价，峰值激活显存降为原来的 $1/4$**：

```python
accum_steps = 4  # batch_size=1024 / micro_batch=256

for i, micro_batch in enumerate(micro_batches):
    loss = model(micro_batch) / accum_steps
    loss.backward()  # 梯度自动累加进 .grad
    if (i + 1) % accum_steps == 0:
        optimizer.step()
        optimizer.zero_grad()
```

#### 6.4 激活重算

**激活重算（Activation Checkpointing）** 通过减少常驻显存的层数 $L$，用额外计算换取显存空间。前向阶段不再保存每一层的输出，而是每隔若干层保留一个 checkpoint；反向需要缺失层的激活时，再从最近的 checkpoint 重新计算一小段前向，用完立即释放：

```text
全存激活（9层）：| h1  h2  h3  h4  h5  h6  h7  h8  h9 |
间隔存档（√L）： |         h3          h6          h9 |
```

以 $L=64$ 层为例，每隔 $\sqrt{64}=8$ 层保留一个 checkpoint：常驻 8 份加上局部重算临时最多 8 份，**激活显存从 $O(L)$ 降至 $O(\sqrt{L})$**（64 份降为 16 份，节省 75%）。代价是反向时多执行一遍前向计算，**总算力从 $6ND$ 增至 $8ND$**（约增加 33%）。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 2: PyTorch, Resource Accounting* (lecture_02.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲浮点特性、Roofline、反向传播与显存核算主线来源。
2. NVIDIA. *NVIDIA H100 Tensor Core GPU Architecture*. Whitepaper, 2022. H100 SXM bf16 算力与 HBM3 带宽参数依据。
3. Diederik P. Kingma, Jimmy Ba. *Adam: A Method for Stochastic Optimization*. ICLR 2015. [arXiv:1412.6980](https://arxiv.org/abs/1412.6980)。Adam 一二阶矩与 Bias Correction 公式。
4. Tianqi Chen et al. *Training Deep Nets with Sublinear Memory Cost*. 2016. [arXiv:1604.06174](https://arxiv.org/abs/1604.06174)。Activation Checkpointing 将激活显存降至 $O(\sqrt{L})$。
5. Samyam Rajbhandari et al. *ZeRO: Memory Optimizations Toward Training Trillion Parameter Models*. SC 2020. [arXiv:1910.02054](https://arxiv.org/abs/1910.02054)。混合精度 Adam 16B / 参数显存拆解与优化器分片。
