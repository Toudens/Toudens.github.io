---
title: Lec-16 可验证奖励强化学习
date: 2026-12-06
type: docs
weight: 16
cover: r1-zero-length.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十六讲聚焦引爆推理模型（o1 / R1）浪潮的可验证奖励强化学习（RLVR）。正文先说明 RLVR 如何凭借客观无噪奖励绕开 RLHF 的过优化瓶颈；再对比语言模型上的 PPO 与无评论家算法 GRPO，并结合 Dr. GRPO 指出原版 GRPO 在标准差归一化与长度加权上的隐蔽偏差；最后深度拆解 DeepSeek-R1、Kimi k1.5 与 Qwen 3 三大前沿推理模型的训练配方与系统挑战。（由 Gemini 4 总结）

**关键公式**

$$
\hat{A}_i^{\text{GRPO}} = \frac{r_i - \operatorname{mean}(\{r_1,\dots,r_G\})}{\operatorname{std}(\{r_1,\dots,r_G\}) + \varepsilon}.
$$

$$
\begin{aligned}
\mathcal{J}_{\text{GRPO}}(\theta) &= \mathbb{E}\!\left[\frac{1}{G}\sum_{i=1}^{G}\frac{1}{|o_i|}\sum_{t=1}^{|o_i|} \min\!\big(\rho_{i,t}\hat{A}_i,\,\operatorname{clip}(\rho_{i,t}, 1-\epsilon, 1+\epsilon)\hat{A}_i\big)\right] \\
&\quad - \beta D_{\text{KL}}(\pi_\theta\|\pi_{\text{ref}}).
\end{aligned}
$$

$$
\text{Dr. GRPO 修正：}\;\; \hat{A}_i = r_i - \operatorname{mean}(\{r_1,\dots,r_G\}), \qquad \frac{1}{|o_i|} \longrightarrow \frac{1}{L_{\max}}.
$$
{{< /article-summary >}}

### 1. 从 RLHF 到 RLVR

上一讲表明，传统 RLHF 难以无上限扩展算力，根本掣肘在于**主观代理奖励模型存在噪声**——强化学习只要训久了就会触发 Goodhart 过优化。**RLVR（Reinforcement Learning from Verifiable Rewards，可验证奖励强化学习）** 换了一条彻底绕开噪声的路径：聚焦于**数学解题、代码单元测试、形式化逻辑等答案可由程序精确判定的领域**，直接把“答对得 1 分、答错得 0 分”作为无噪真实奖励来驱动大规模在线强化学习。

因为裁判几乎不可被钻空子，模型唯有真正提升分步推演、反思纠错与验证能力才能持续拉高奖励，这正是 OpenAI o1、DeepSeek-R1、Kimi k1.5 与 Qwen 3 实现推理能力阶跃的底层引擎。

### 2. PPO、GRPO 与修正

#### 2.1 语言模型上的 PPO 实践

将强化学习套用到语言模型生成上，实际上是一个近似多臂赌博机（Bandit）的序列决策问题：逐 token 采样构成动作序列，每步叠加轻微的逐 token KL 惩罚（实践中常截断防散度发散），全部生成结束后由结果奖励统一打分，广义优势估计（GAE）中取 $\gamma=\lambda=1$ 即退化为累计回报减去状态价值。

<figure class="ddpm-figure">
  <a href="ppo-actor-critic.png"><img src="ppo-actor-critic.png" alt="语言模型 PPO 训练四模型架构：策略 Actor、价值 Critic、参考 Reference 与奖励 Reward 协同流转" style="width:100%;max-width:480px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十六讲原图（Zheng et al., 2023）：语言模型上的 PPO 四模型架构。</figcaption>
</figure>

PPO 在工程上最大的痛点在于**必须额外训练并维护一个与策略同等量级的价值模型（Critic）**：不仅吃掉大量显存与算力，而且在只有末端二元对错奖励的长思维链任务中，准确拟合中间每一步的价值函数本身就极难调稳；而离线的 DPO 又天然面向成对偏好数据，难以直接利用在线探索产生的新推理轨迹。

#### 2.2 GRPO 与 Dr. GRPO

DeepSeekMath 提出的 **GRPO（Group Relative Policy Optimization）** 用一个简洁的观察拿掉了整个 Critic 网络：既然语言模型可以对同一道题 $q$ 并行采样一组 $G$ 条独立回答 $\{o_1, \dots, o_G\}$，**组内平均奖励本身就是天然的基线（Baseline）**。GRPO 直接以组内 z-score 充当整条轨迹的优势估计：

$$
\hat{A}_i = \frac{r_i - \operatorname{mean}(\{r_1,\dots,r_G\})}{\operatorname{std}(\{r_1,\dots,r_G\}) + \varepsilon},
$$

随后套用与 PPO 相同的裁剪代理目标与显式 KL 惩罚即可更新策略。去掉 Critic 后，显存与实现复杂度双双骤降，甚至几百行代码就能跑通完整推理 RL 训练。

然而，Liu 等人（2025，**Dr. GRPO**）从策略梯度理论出发，敏锐揪出了原版 GRPO 目标函数中的**两处隐蔽数学偏差**：

1. **除以组内标准差破坏无偏性（难度偏置）**：策略梯度定理只允许减去仅依赖状态的基线 $b(s)$；再除以 $\operatorname{std}(r)$ 会让极简单（几乎全对）或极困难（几乎全错）的题目因方差极小而获得异常放大的梯度权重。
2. **按单条轨迹长度 $1/|o_i|$ 归一化引发长度膨胀（Response-level Length Bias）**：对**答对**样本（$\hat{A}_i > 0$），更短的回答分摊到每个 token 的正向梯度更大，鼓励简短；但对**答错**样本（$\hat{A}_i < 0$），**更长的错误回答反而因为被更大的 $|o_i|$ 除小了而受到更轻的负向惩罚**，导致模型一旦做错就倾向越写越长！

<figure class="ddpm-figure">
  <a href="dr-grpo-length-bias.png"><img src="dr-grpo-length-bias.png" alt="Dr. GRPO 揭示原版 GRPO 因除以单条响应长度导致错误回答倾向拉长的理论分析" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十六讲原图（Liu et al., 2025）：原版 GRPO 的长度偏置剖析。</figcaption>
</figure>

**Dr. GRPO** 给出的修正极简：一是**去掉 $\operatorname{std}(r)$ 除法**（仅保留中心化 $r_i - \operatorname{mean}(r)$，退化为近似无偏的 Leave-One-Out REINFORCE），二是把 $1/|o_i|$ 替换为**常数最大长度 $1/L_{\max}$**，实测在彻底消除无效冗长输出的同时仍能保持甚至提升数学推理准确率。

### 3. 前沿推理模型案例拆解

#### 3.1 DeepSeek-R1 拆解

**DeepSeek-R1** 终结了社区关于“推理模型必须依赖过程奖励模型（PRM）或蒙特卡洛树搜索（MCTS）”的猜测——其论文明确坦承 PRM（难以标注细粒度中间步骤且易被奖励黑客攻破）与 MCTS（词表动作空间过大、价值估计难准）在实验中均未奏效，真正起决定性作用的是**纯粹的结果奖励 + GRPO**。

先看最受瞩目的受控实验 **R1-Zero**：直接从 671B 基座模型 DeepSeek-V3 起步，**不做任何 SFT**，仅凭准确率奖励与思维标签格式奖励跑大规模 GRPO。训练过程中模型不仅在数学与代码基准上逼近 OpenAI o1，还自发涌现出响应长度稳步拉长、中途停顿反思与重算验证（所谓的 “Aha moment”）等行为（Dr. GRPO 后续分析提醒，部分长度拉长混杂了上述 GRPO 长度偏置，且基座预训练语料中本就潜藏一定反思模式，RL 主要将其高频激发）。

<figure class="ddpm-figure">
  <a href="r1-zero-length.png"><img src="r1-zero-length.png" alt="DeepSeek-R1-Zero 在纯强化学习训练期间平均思维链长度随训练步数稳步攀升的曲线" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十六讲原图（DeepSeek-AI, 2025，亦作封面）：R1-Zero 训练期思维链自然拉长。</figcaption>
</figure>

为了解决 R1-Zero 可读性差与中英混杂问题，正式版 **DeepSeek-R1** 采用四阶段流水线：**少量冷启动长思维链 SFT $\to$ 推理 GRPO（新增语言一致性奖励抑制语种漂移）$\to$ 80 万条混合 SFT（60 万条经拒绝采样与 V3 裁判筛选的推理数据 + 20 万条通用数据）$\to$ 全场景通用 RLHF（仍用 GRPO）**。此外，直接把 R1 生成的 80 万条思维链蒸馏给 1.5B–70B 的 Qwen / Llama 稠密小模型，就能以极低成本赋予小模型极强推理力，效果远超直接在小模型上从头跑 RL。

#### 3.2 Kimi k1.5 与 Qwen 3

同期发布并同样追平或超越 o1 的 **Kimi k1.5** 与随后的 **Qwen 3** 补齐了 RLVR 在数据筛选、长度控制与训练基础设施上的关键拼图：

| 模型 | 数据与课程策略 | 核心 RL 目标与长度控制 | 关键系统 / 工程亮点 |
| --- | --- | --- | --- |
| **DeepSeek-R1** | 冷启动长 CoT + 两轮推理/通用数据 | 原版 GRPO + 格式与语言一致性奖励 | 验证纯结果奖励即可涌现深度推理；强模型向小模型蒸馏极具性价比 |
| **Kimi k1.5** | 剔除易猜选择题；只留 **Best-of-8 仍失败**的难题；按 $(1-\text{成功率})$ 动态课程采样 | 受 DPO 启发的 KL 正则平方代理损失 + **显式长度惩罚**（激励答对越短越好） | 专门攻克 RL 推理-训练异构瓶颈（长尾超长思维链拖慢批次、vLLM/训练引擎快速切权） |
| **Qwen 3** | 极高纯度难样本筛选（剔除免 CoT 可解与近验证集题），**仅 3995 条精挑题**即跑通推理 RL | GRPO + 通用 RLHF + 强模型向小模型蒸馏 | **Thinking Mode Fusion**：统一单模型内无缝切换思考/非思考模式，并支持截断预算控制 |

<figure class="ddpm-figure">
  <a href="qwen3-pipeline.png"><img src="qwen3-pipeline.png" alt="Qwen 3 四阶段后训练管线：长思维链冷启动、推理强化学习、思考模式融合与通用强化学习" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十六讲原图（Qwen Team, 2025）：Qwen 3 四阶段推理与通用融合管线。</figcaption>
</figure>

Kimi k1.5 与 Qwen 3 共同凸显了两项重要工程结论：其一，**RLVR 阶段的数据质量与难度筛选远比数据绝对数量关键**（Qwen 3 仅凭不足 4000 道高难校验题即可撬动巨大推理跃升）；其二，通用 RLHF 往往会轻微拉低纯数学/STEM 极限分，如何在推理深度、通用对话体验与推理延迟（思维链长度预算）之间做好平衡，正成为后训练系统的核心课题。

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 16: Reinforcement Learning from Verifiable Rewards* (2025 Lecture 16 - RLVR.pdf). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲算法剖析、案例对比与配图来源。
2. Zhihong Shao et al. *DeepSeekMath: Pushing the Limits of Mathematical Reasoning in Open Language Models*. 2024. [arXiv:2402.03300](https://arxiv.org/abs/2402.03300)。首次提出 GRPO 算法。
3. DeepSeek-AI. *DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via Reinforcement Learning*. 2025. [arXiv:2501.12948](https://arxiv.org/abs/2501.12948)。R1-Zero 纯 RL 涌现与四阶段完整配方。
4. Zichen Liu et al. *Understanding R1-Zero-Like Training: A Critical Perspective* (Dr. GRPO). 2025. [arXiv:2503.20783](https://arxiv.org/abs/2503.20783)。GRPO 标准差偏差与长度偏置修正。
5. Kimi Team. *Kimi k1.5: Scaling Reinforcement Learning with LLMs*. 2025. [arXiv:2501.12599](https://arxiv.org/abs/2501.12599)。长思维链课程采样、长度惩罚与分布式 RL 基础设施。
6. Qwen Team. *Qwen3 Technical Report*. 2025. [arXiv:2505.09388](https://arxiv.org/abs/2505.09388)。低数据量 RLVR 与 Thinking Mode Fusion。
