---
title: Stanford CS336
type: docs
comments: false
---

### 课程简介

Stanford CS336（Spring 2025，*Language Modeling from Scratch*）由 Percy Liang 与 Tatsunori Hashimoto 主讲。课程不依赖高层封装框架，直接围绕**固定算力与显存预算下如何从零训练语言模型**展开，将现代大模型的工程全链路拆成五个阶段：

| 模块 | 主要内容 |
| --- | --- |
| Basics | 从零实现 BPE Tokenizer、现代 Transformer、AdamW 与完整训练循环 |
| Systems | 核算显存与 FLOPs，分析 GPU 瓶颈，编写 Triton 算子与多卡并行训练 |
| Scaling Laws | 通过小模型实验拟合缩放规律，推算最优模型规模与训练数据配比 |
| Data | 处理真实网页语料，完成清洗、质量过滤、去重与多源数据配比 |
| Alignment | 通过 SFT 与强化学习（RLHF / GRPO）赋予基座模型指令遵循与推理能力 |

### 官方资料

- **课程主页**：[stanford-cs336.github.io/spring2025](https://stanford-cs336.github.io/spring2025/)（课程大纲、课表与推荐阅读）
- **官方录播**：[YouTube 播放列表](https://www.youtube.com/playlist?list=PLoROMvodv4rOY23Y0BoGoBGgQ1zmU_MT_)（全套讲座视频）
- **课程讲义**：[stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)（可执行 Python 讲义源码）
- **作业仓库**：[github.com/stanford-cs336](https://github.com/stanford-cs336)（Assignment 1–5 代码框架与测试）

### 笔记目录

| 章节 | 重点 | 状态 |
| --- | --- | :--: |
| **[Lec-1 Tokenization]({{< relref "Lec-1/index.md" >}})** | 压缩率权衡、BPE、Pre-tokenization、Chunk | 已完成 |
| **[Lec-2 PyTorch 资源核算]({{< relref "Lec-2/index.md" >}})** | 浮点精度、Roofline、6ND、优化器与显存优化 | 已完成 |
| **[Lec-3 架构与超参数]({{< relref "Lec-3/index.md" >}})** | Pre-Norm、RMSNorm、SwiGLU、RoPE、GQA、稳定性 | 初稿 |
| **[Lec-4 混合专家模型 MoE]({{< relref "Lec-4/index.md" >}})** | Top-k 路由、细粒度与共享专家、均衡损失、MLA | 初稿 |
| **[Lec-5 GPU 架构与性能]({{< relref "Lec-5/index.md" >}})** | SM 与存储层级、合并访存、Tiling、波量化、FlashAttention | 初稿 |
| **[Lec-6 性能剖析与 Triton]({{< relref "Lec-6/index.md" >}})** | 同步计时、Profiler、算子融合、CUDA/Triton、L2 重排 | 初稿 |
| **[Lec-7 分布式并行基础]({{< relref "Lec-7/index.md" >}})** | 集合通信、ZeRO/FSDP、PP 气泡、TP/SP、3D 并行 | 初稿 |
| **[Lec-8 分布式训练实战]({{< relref "Lec-8/index.md" >}})** | NCCL、总线带宽测算、DDP/TP/PP 极简 PyTorch 实现 | 初稿 |
| **[Lec-9 缩放定律基础]({{< relref "Lec-9/index.md" >}})** | 数据幂律、内在维度、Chinchilla 拟合、过训练权衡 | 初稿 |
| **[Lec-10 大模型推理优化]({{< relref "Lec-10/index.md" >}})** | Prefill/Decode AI、KV 压缩、量化、投机解码、PagedAttention | 初稿 |
| **[Lec-11 缩放实践与 muP]({{< relref "Lec-11/index.md" >}})** | WSD 退火、muP 谱条件推导与实证鲁棒性边界 | 初稿 |
| **[Lec-12 大模型评测体系]({{< relref "Lec-12/index.md" >}})** | 困惑度、MMLU-Pro、Arena、智能体、安全与数据污染 | 初稿 |
| **[Lec-13 训练数据全景]({{< relref "Lec-13/index.md" >}})** | Common Crawl、The Pile、DCLM、Nemotron-CC、版权与合理使用 | 初稿 |
| **[Lec-14 数据过滤与去重]({{< relref "Lec-14/index.md" >}})** | KenLM、fastText、DSIR、布隆过滤器、MinHash 与 LSH | 初稿 |
| **[Lec-15 指令微调与 RLHF]({{< relref "Lec-15/index.md" >}})** | SFT 幻觉、偏好数据、PPO、DPO 推导、过优化与模式坍缩 | 初稿 |
| **[Lec-16 可验证奖励强化学习]({{< relref "Lec-16/index.md" >}})** | RLVR、GRPO 与 Dr. GRPO 修正、R1、Kimi k1.5、Qwen 3 | 初稿 |
| **[Lec-17 策略梯度与 GRPO]({{< relref "Lec-17/index.md" >}})** | REINFORCE、基线降方差、GRPO 代码与非负 KL 估计 | 初稿 |
