---
title: Lec-6 性能剖析与 Triton
date: 2026-12-06
type: docs
weight: 6
cover: operator-fusion.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第六讲把上一讲的 GPU 性能原理落到实测与核函数编写上。正文先梳理 GPU 基准测试的同步陷阱与 PyTorch Profiler 剖析方法；随后以 GeLU 为切口对比五种实现方式（手写 PyTorch、内置融合、CUDA C++、Triton 与 torch.compile），并结合 PTX 汇编解释线程粗化；最后通过融合 Softmax 的访存核算与分块矩阵乘的 L2 缓存重排，总结何时值得手写算子。（由 Gemini 4 总结）

**关键公式**

$$
\text{Traffic}_{\text{naive}} = (5MN + M)\,\text{reads} + (3MN + 2M)\,\text{writes} \approx 8MN,
$$

$$
\text{Traffic}_{\text{fused}} = MN\,\text{reads} + MN\,\text{writes} = 2MN \quad (\text{约 } 4\times \text{ 访存压缩}).
$$

$$
i = \text{blockIdx.x} \cdot \text{blockDim.x} + \text{threadIdx.x}, \qquad N_{\text{blocks}} = \left\lceil \frac{N}{B_{\text{size}}} \right\rceil.
$$
{{< /article-summary >}}

### 1. 基准测试与性能剖析

#### 1.1 正确计时的关键细节

芯片规格书只给出理论峰值，实际耗时强烈依赖张量形状、库版本与内核调度策略，因此一切优化都必须以实测为依据。在 GPU 上做 **Benchmarking（端到端基准测试）** 有两条最易踩坑的铁律：

第一是 **Warmup（预热）**。首次调用算子往往夹杂上下文初始化、JIT 编译与缓存冷启动，必须在正式计时前空跑若干次，只测稳态耗时并多轮取均值。

第二是 **显式同步**。CPU 发起的 PyTorch GPU 算子全部是**异步入队（Asynchronous Launch）**——Python 代码行返回时，GPU 上的计算往往刚刚排进流队列甚至尚未开始。如果不调用 torch.cuda.synchronize() 等待设备彻底算完，墙钟计时测到的只是 CPU 发指令的微秒级开销：

```python
for _ in range(num_warmups):
    run()
torch.cuda.synchronize()  # 预热后清空异步队列

times = []
for _ in range(num_trials):
    t0 = time.time()
    run()
    torch.cuda.synchronize()  # 必须等 GPU 核函数执行完毕再停表
    times.append((time.time() - t0) * 1000)
```

#### 1.2 Profiler 与 Kernel 透视

基准测试只回答“整体多慢”，**Profiling（性能剖析）** 才回答“时间花在哪些底层核函数上”。使用 torch.profiler.profile 同时采集 CPU 与 CUDA 活动，可以看到同一句矩阵乘在不同维度下会被 PyTorch 分发给完全不同的底层内核，且内核名直接暴露实现细节——例如 cutlass_80_simt_sgemm_256x128_8x4_nn_align1 表明它调用了 NVIDIA CUTLASS 针对 sm_80 架构、$256\times128$ 分块的单精度矩阵乘。配合 with_stack=True 导出火焰图（Flame Graph），可直观定位深层模型里真正的耗时热点。

<figure class="ddpm-figure">
  <a href="grid-with-ctas.png"><img src="grid-with-ctas.png" alt="CUDA 执行网格结构：Grid 由多个 Thread Block（CTA）构成，每个 Block 内含多个线程" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第六讲原图（NVIDIA）：CUDA Grid 与 Thread Block 组织方式。</figcaption>
</figure>

### 2. 算子融合与五种实现

#### 2.1 访存开销对比

承接仓库（DRAM）与工厂（SRAM）的类比，逐元素算子如果拆成多条独立 PyTorch 原语执行，每次乘法、加法、指数与双曲正切都要把整张张量往返 HBM 一次；融合为单个核函数后，所有中间变量留在寄存器中流水算完，HBM 读写骤减。

<figure class="ddpm-figure">
  <a href="multi-operators.png"><img src="multi-operators.png" alt="未融合多算子流程：每个算子独立从显存读入数据并把中间结果写回显存" style="width:100%;max-width:340px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第六讲原图（Horace He）：未融合算子的反复显存搬运。</figcaption>
</figure>

<figure class="ddpm-figure">
  <a href="operator-fusion.png"><img src="operator-fusion.png" alt="算子融合流程：数据仅从显存读入一次，在片上连续完成多步计算后写回一次" style="width:100%;max-width:340px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第六讲原图（Horace He，亦作封面）：算子融合压缩访存次数。</figcaption>
</figure>

以 tanh 近似版 **GeLU** 为例（$0.5x(1+\tanh(\sqrt{2/\pi}(x+0.044715x^3)))$），在 $16384\times16384$ 张量上直接用原生 Python/PyTorch 表达式拼写（manual_gelu）会依次启动近十个逐元素核函数，耗时远高于 PyTorch 内置的融合版 F.gelu。

#### 2.2 CUDA 与 Triton 对比

实现同一个自定义算子通常有五条路径：纯 Python 拆步拼装、调用 PyTorch 内置算子、手写 **CUDA C++**（可借 load_inline 实时编译绑定 Python）、手写 **Triton**（OpenAI 开发的 Python 块级 GPU 语言），以及直接用 **torch.compile** 自动将 Python 代码编译成融合 Triton 内核。

CUDA 与 Triton 的核心分工差异在于抽象层级：**CUDA 面向单个线程编程**，开发者须自行操心合并访存、Shared Memory 管理与 SM 内调度；**Triton 面向整个线程块编程**，把块内合并访存、Shared Memory 分配与同步交给编译器自动优化，开发者只需规划跨 SM 的块级切分（Program ID 与偏移掩码）：

| 底层职责 | CUDA C++ | Triton |
| --- | :--: | :--: |
| 合并访存（DRAM 传输） | 手动管理 | 编译器自动优化 |
| Shared Memory 分配与同步 | 手动管理 | 编译器自动优化 |
| SM 内部线程调度与粗化 | 手动管理 | 编译器自动优化 |
| 跨 SM 的 Block 网格切分 | 手动规划 | 手动规划 |

将第六讲的 GeLU 核函数左右对照，可以直观看到“线程视角”与“块向量视角”的语法差异：

<div class="toudens-code-compare-wrap">
<div class="toudens-code-compare">
<div class="toudens-code-pane">
<div class="toudens-code-pane-title">CUDA C++（线程级下标）</div>

```cpp
__global__ void gelu_kernel(
    float* in, float* out, int n) {
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i < n) {
    float x = in[i];
    float a = 0.79788456f *
        (x + 0.044715f * x * x * x);
    out[i] = 0.5f * x * (1.0f + tanh(a));
  }
}
// 启动: gelu_kernel<<<cdiv(n,1024), 1024>>>(...)
```

</div>
<div class="toudens-code-pane is-modern">
<div class="toudens-code-pane-title">Triton（块级向量操作）</div>

```python
@triton.jit
def triton_gelu_kernel(
    x_ptr, y_ptr, n, BLK: tl.constexpr):
    pid = tl.program_id(axis=0)
    offs = pid * BLK + tl.arange(0, BLK)
    mask = offs < n
    x = tl.load(x_ptr + offs, mask=mask)
    a = 0.79788456 * (x + 0.044715 * x**3)
    exp = tl.exp(2 * a)
    y = 0.5 * x * (1 + (exp - 1) / (exp + 1))
    tl.store(y_ptr + offs, y, mask=mask)
```

</div>
</div>
</div>

实测中，手写 CUDA、Triton 与 torch.compile(manual_gelu) 全部大幅领先未融合的 manual_gelu，其中 torch.compile 会自动生成融合 Triton 内核，几乎零成本追平甚至接近内置算子。进一步查看 Triton 生成的 **PTX（Parallel Thread Execution）汇编** 可以发现：ld.global / st.global 负责全局显存读写，%ctaid.x 与 %tid.x 分别对应块号和线程号，且 Triton 编译器会自动执行 **Thread Coarsening（线程粗化）**——让单条物理线程一次性处理多个元素（如 8 个）以摊薄指令调度与访存开销。调试 CUDA 越界时开启 CUDA_LAUNCH_BLOCKING=1 可让报错精确停在出问题的核函数处；调试 Triton 时可临时设置 TRITON_INTERPRET=1 单步执行 Python 逻辑（正式测速务必设回 0）。

### 3. 行归约与矩阵分块

#### 3.1 Triton 融合 Softmax

逐元素算子只需读写单点，更典型的挑战是跨元素归约。对 $M\times N$ 矩阵按行计算数值稳定 Softmax，若用原生 PyTorch 拆成 5 步（求行最大值、减最大值、取指数、按行求和、逐元素相除），总访存量高达 $5MN+M$ 次读与 $3MN+2M$ 次写，合计约 **$8MN$ 次元素读写**。

在 Triton 中，令每个 Program（线程块）独立负责一整行，将 BLOCK_SIZE 设为不小于列数 $N$ 的最小 2 的幂（triton.next_power_of_2(N)），把整行一次载入片上（越界位置填 $-\infty$ 以免影响最大值与指数和），在片上完成全套归约后再一次性写回 HBM：

```python
@triton.jit
def triton_softmax_kernel(
    x_ptr, y_ptr, x_stride, y_stride, num_cols, BLOCK_SIZE: tl.constexpr
):
    row_idx = tl.program_id(0)
    col_offsets = tl.arange(0, BLOCK_SIZE)
    mask = col_offsets < num_cols

    # 1. 整行一次性载入 SRAM，越界位置填 -inf
    x_row = tl.load(x_ptr + row_idx * x_stride + col_offsets, mask=mask, other=float("-inf"))

    # 2. 全部行归约与指数运算在片上完成，不回写 HBM
    x_row = x_row - tl.max(x_row, axis=0)
    numerator = tl.exp(x_row)
    y_row = numerator / tl.sum(numerator, axis=0)

    # 3. 最终结果写回 HBM 一次
    tl.store(y_ptr + row_idx * y_stride + col_offsets, y_row, mask=mask)
```

融合后全过程仅有 **$MN$ 次读与 $MN$ 次写（共 $2MN$）**，相对朴素实现获得理论最高 **$4\times$ 访存压缩**，实测耗时可与 PyTorch 高度优化的内置 Softmax 持平甚至略快。

#### 3.2 分块矩阵乘与 L2

矩阵乘法 $C = A \cdot B$（尺寸 $M\times K$ 乘 $K\times N$）的复杂度更高：朴素按元素求点积需读取 $MKN$ 次；利用 Shared Memory 做二维分块累加，可将全局读取压至 $MK + KN$ 级别。然而即便完成了 SM 内分块，**跨 SM 的分块调度顺序同样深刻影响 L2 缓存命中率**。

以计算输出矩阵中 9 个子块为例：若按行优先顺序连续计算同一行的 9 个输出块，需要加载 1 行 $A$ 块与全部 9 列 $B$ 块（若每条含 9 个子块，共需载入 $9 + 81 = 90$ 块，L2 缓存无法复用 $B$）；若改为 **Grouped Ordering（分组块序）**，先集中算完 $3\times3$ 的局部输出方阵，只需载入 3 行 $A$ 块与 3 列 $B$ 块（共 $27 + 27 = 54$ 块），大幅抬升 L2 命中率。

工程实践中，单纯计算标准 $A @ B$ 极少能打赢 NVIDIA 多年打磨的 cuBLAS / CUTLASS 库；**手写 Triton 矩阵乘法的真正价值，在于把前后算子直接融合进矩阵乘循环**（例如在累加器写回 HBM 前直接做偏置与 GeLU，实现 fused_gelu_matmul，省去一整趟中间矩阵读写）。随着 torch.compile 等编译器日趋成熟，常规逐元素与简单归约优先交给编译器，而 FlashAttention、自定义融合线性层等复杂访存模式则仍是 Triton 的主场。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 6: Kernels, Triton* (lecture_06.py & gelu.cu). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲全部基准测试、CUDA/Triton 代码与 PTX 分析主线来源。
2. Philippe Tillet, H. T. Kung, David Cox. *Triton: An Intermediate Language and Compiler for Tiled Neural Network Computations*. MAPL 2019. Triton 块级编程模型与编译优化。
3. OpenAI Triton Documentation. *Fused Softmax & Matrix Multiplication Tutorials*. [triton-lang.org](https://triton-lang.org/main/getting-started/tutorials/)。融合 Softmax 与 L2 分组块序算例。
4. Horace He. *Making Deep Learning Go Brrrr From First Principles*. 2022. [horace.io/brrr_intro.html](https://horace.io/brrr_intro.html)。仓库-工厂模型与算子融合配图来源。
