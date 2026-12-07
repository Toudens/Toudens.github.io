---
title: Lec-8 分布式训练实战
date: 2026-12-06
type: docs
weight: 8
cover: gpu-node-overview.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第八讲将第七讲的并行原理落为可运行的 PyTorch 分布式代码。正文先统一单卡存储层级与多卡互联层级的优化视角，梳理 7 种集合通信原语与 NCCL 底层职责；再通过 torch.distributed 代码验证 All-Reduce 分解与实测总线带宽公式；最后给出数据并行（DDP）、张量并行（TP）与流水线并行（PP）的极简从零实现。（由 Gemini 4 总结）

**关键公式**

$$
\text{BW}_{\text{all-reduce}} = \frac{2(W - 1)}{W} \cdot \frac{S_{\text{bytes}}}{t}, \qquad
\text{BW}_{\text{reduce-scatter}} = \frac{W - 1}{W} \cdot \frac{S_{\text{bytes}}}{t}.
$$
{{< /article-summary >}}

### 1. 统一视角与通信原语

#### 1.1 多级存储与互联层级

单卡优化与多卡分布式训练面对的是同一个底层矛盾：**算术单元（Compute）与数据存放位置（Data）之间的带宽落差**。从片上到集群，硬件构成一条容量递增、带宽递减的连续谱系：

- **单卡片上**：L1 Cache / Shared Memory（百 KB 级，数十 TB/s）
- **单卡显存**：HBM（80 GB 级，H100 约 3.35–3.9 TB/s）
- **单机多卡**：NVLink 4.0（绕过 CPU 与 PCIe，单卡 H100 18 条链路合计 900 GB/s）
- **多机多卡**：NVSwitch / InfiniBand（绕过普通以太网实现跨节点高速互联）

单卡通过算子融合与分块减少往返 HBM 的次数；多卡则通过副本复制（Replication）与张量分片（Sharding）压缩跨越 NVLink 和节点间网络的通信量。

<figure class="ddpm-figure">
  <a href="gpu-node-overview.png"><img src="gpu-node-overview.png" alt="从单卡 SM、Shared Memory、HBM 到机内 NVLink 与跨节点互联的完整硬件层级图" style="width:100%;max-width:440px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第八讲原图（亦作封面）：单卡到多节点的统一硬件层级。</figcaption>
</figure>

#### 1.2 集合通信与 NCCL

分布式程序中，参与协作的总设备数称为 **World Size**（记作 $W$），每张卡的唯一编号称为 **Rank**（$0, 1, \dots, W-1$）。相比手写点对点收发，**集合通信原语（Collective Operations）** 允许直接声明全局通信模式，底层交由 **NCCL（NVIDIA Collective Communication Library）** 自动探测机器拓扑（如用 nvidia-smi topo -m 查看 NVLink/PCIe 链路）、规划最优传输路径并启动专用通信核函数。PyTorch 的 torch.distributed 封装了统一接口，GPU 端选 nccl 后端，CPU 调试选 gloo 后端。

记所有集合通信命名的规律很简单：**Reduce** 代表可结合交换的归约运算（求和、取最大等），**All-** 代表结果分发给全部 Rank：

| 原语 | 通信模式 | 典型训练用途 |
| --- | --- | --- |
| Broadcast | 1 张根卡将同一张量复制给全部 Rank | 同步初始化参数或配置 |
| Scatter | 1 张根卡把大张量切块分给各 Rank | 切分数据或权重分片 |
| Gather | 各 Rank 把局部分片汇总到 1 张根卡 | 收集评估结果或日志 |
| Reduce | 各 Rank 张量归约聚合到 1 张根卡 | 汇聚全局指标 |
| All-Gather | 各 Rank 贡献分片，全部 Rank 拿到完整拼接 | ZeRO / TP / SP 还原完整张量 |
| Reduce-Scatter | 各 Rank 先归约，再把不同分片分给对应 Rank | ZeRO 梯度归约分片 |
| All-Reduce | 各 Rank 归约并将同一结果广播给全部 Rank | DDP 同步梯度、TP 累加部分和 |

<figure class="ddpm-figure">
  <a href="all-reduce.png"><img src="all-reduce.png" alt="All-Reduce 集合通信示意：四张卡各自持有输入张量，归约后每张卡获得相同总和" style="width:100%;max-width:440px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第八讲原图（PyTorch）：All-Reduce 通信语义。</figcaption>
</figure>

### 2. 集合通信代码与带宽测算

在 torch.distributed 中，所有 Rank 异步运行同一份 Python 函数，通过 dist.barrier() 对齐进度。下面几行代码直接验证 All-Reduce 在数值上严格等价于先 Reduce-Scatter 再 All-Gather：

```python
# 1. 原地 All-Reduce（每张卡得到所有 Rank 张量之和）
tensor = torch.arange(world_size, dtype=torch.float32, device=device) + rank
dist.all_reduce(tensor=tensor, op=dist.ReduceOp.SUM, async_op=False)

# 2. 等价拆分：Reduce-Scatter（每卡只留 1 个分片和）+ All-Gather（拼回全量）
rs_out = torch.empty(1, device=device)
dist.reduce_scatter_tensor(output=rs_out, input=inp, op=dist.ReduceOp.SUM)
ag_out = torch.empty(world_size, device=device)
dist.all_gather_into_tensor(output_tensor=ag_out, input_tensor=rs_out)
```

实测集合通信速度时，除了预热与 torch.cuda.synchronize()，还必须加 dist.barrier() 确保全部 Rank 同步起止。衡量硬件利用率通常计算 **Bus Bandwidth（总线带宽）** 而非单纯的数据尺寸除以时间：在 $W$ 卡环状通信中，尺寸为 $S_{\text{bytes}}$ 的张量做一次 Reduce-Scatter 共需在线路上发送 $(W-1)S_{\text{bytes}}$ 字节，分摊到 $W$ 张卡、耗时 $t$ 秒，而 All-Reduce 包含收发两轮故多一个系数 2：

$$
\text{BW}_{\text{all-reduce}} = \frac{2(W - 1)}{W} \cdot \frac{S_{\text{bytes}}}{t}, \qquad
\text{BW}_{\text{reduce-scatter}} = \frac{W - 1}{W} \cdot \frac{S_{\text{bytes}}}{t}.
$$

这一换算使得实测总线带宽可直接与硬件标称的 NVLink / InfiniBand 带宽横向对照，且几乎不随卡数 $W$ 变化。

### 3. 三种并行的极简实现

Transformer 的算力主体是线性层与 MLP，因此下面用多层 MLP 演示 DDP、TP、PP 三种并行的最精简从零实现（隐去进程组初始化细节，假设各卡均由相同随机种子初始化对应权重）。

#### 3.1 数据并行 DDP

每张卡只读自己那一份本地微批次（batch_size // world_size），持有完整参数与优化器状态。反向传播算出本地梯度后，**与单卡训练的唯一区别就是在 optimizer.step() 前对所有参数梯度做一次均值 All-Reduce**，从而保证各卡每步更新后的权重完全一致：

<figure class="ddpm-figure">
  <a href="data-parallelism.png"><img src="data-parallelism.png" alt="数据并行示意：按样本维切分批次，各卡独立前向反向后同步梯度" style="width:100%;max-width:260px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第八讲原图：数据并行切分方式。</figcaption>
</figure>

```python
local_x = data[rank * local_bs : (rank + 1) * local_bs].to(device)
for step in range(num_steps):
    x = local_x
    for w in params:
        x = F.gelu(x @ w)
    loss = x.square().mean()
    loss.backward()

    # 同步各卡梯度（DDP 核心）
    for w in params:
        dist.all_reduce(tensor=w.grad, op=dist.ReduceOp.AVG)
    optimizer.step()
    optimizer.zero_grad()
```

#### 3.2 张量并行 TP

沿隐藏宽度把每层权重切分为 $(D,\, D/W)$，全部 Rank 读取同一批输入数据，各自只算宽 $D/W$ 的局部激活，再通过 **All-Gather** 沿特征维拼接还原为 $(B, D)$ 交给下一层（注：实际 Megatron-LM 会将相邻两层配对为列切 + 行切，把每两层的通信压成一次 All-Reduce）：

<figure class="ddpm-figure">
  <a href="tensor-parallelism.png"><img src="tensor-parallelism.png" alt="张量并行示意：沿隐藏层宽度切分权重矩阵，各卡计算局部分片后聚合" style="width:100%;max-width:260px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第八讲原图：张量并行切分方式。</figcaption>
</figure>

```python
local_dim = num_dim // world_size
# 每张卡只保存 1/world_size 宽度的权重切片
params = [init_weight(num_dim, local_dim, rank) for _ in range(num_layers)]

x = data.to(device)
for w in params:
    x_local = F.gelu(x @ w)  # (batch, local_dim)
    shards = [torch.empty_like(x_local) for _ in range(world_size)]
    dist.all_gather(tensor_list=shards, tensor=x_local)
    x = torch.cat(shards, dim=1)  # 拼回 (batch, num_dim)
```

#### 3.3 流水线并行 PP

沿深度把层数均分到各 Rank（每卡 local_layers = num_layers // world_size），同时把输入批切为 num_micro_batches 个微批次，相邻阶段通过点对点 dist.recv / dist.send 接力传递边界激活：

<figure class="ddpm-figure">
  <a href="pipeline-parallelism.png"><img src="pipeline-parallelism.png" alt="流水线并行示意：按网络深度切分层段，跨卡点对点传递微批次激活" style="width:100%;max-width:260px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第八讲原图：流水线并行切分方式。</figcaption>
</figure>

```python
micro_batches = (
    data.chunk(num_micro_batches, dim=0)
    if rank == 0
    else [torch.empty(micro_bs, num_dim, device=device) for _ in range(num_micro_batches)]
)
for x in micro_batches:
    if rank > 0:
        dist.recv(tensor=x, src=rank - 1)      # 接收上一阶段激活
    for w in local_params:
        x = F.gelu(x @ w)
    if rank + 1 < world_size:
        dist.send(tensor=x, dst=rank + 1)      # 发送给下一阶段
```

上述极简实现清晰暴露了分布式训练的骨架，也点出了生产框架（如 Megatron-Core、TorchTitan）真正复杂的地方：**反向传播记账**以及用非阻塞异步通信（async_op=True、梯度分桶 Bucketing、1F1B 流水重叠）把通信彻底隐藏在计算背后。在另一条技术路线上，JAX / XLA（如 Levanter）采用声明式分片——用户只写单机模型并标注张量切分策略，由编译器自动插入集合通信与重叠调度，大幅降低了手动维护分布式代码的负担。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 8: Parallelism* (lecture_08.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲集合通信测速与 DDP/TP/PP 源码主线来源。
2. PyTorch Documentation. *Distributed Communication Package (torch.distributed)*. [pytorch.org/docs/stable/distributed.html](https://pytorch.org/docs/stable/distributed.html)。集合通信 API 与配图来源。
3. NVIDIA. *NCCL Tests Performance Guide*. [github.com/NVIDIA/nccl-tests](https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md)。All-Reduce 与 Reduce-Scatter 总线带宽换算公式。
4. Stanford CRFM. *Levanter: Legible, Scalable, and Reproducible Foundation Model Training in JAX*. 2023. 声明式自动分片与编译期通信调度对照。
