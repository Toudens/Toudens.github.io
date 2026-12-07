---
title: Lec-17 策略梯度与 GRPO
date: 2026-12-06
type: docs
weight: 17
cover: grpo-algorithm.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十七讲从第一性原理推导策略梯度并亲手编写可运行的 GRPO 训练循环。正文先给出语言模型在确定性转移与结果奖励下的 MDP 形式化，用对数导数技巧推导 REINFORCE 与基线降方差；再逐行拆解 GRPO 的组内优势估计、三种损失形式、冻结旧策略梯度陷阱及 Schulman 非负低方差 KL 估计器；最后通过排序玩具实验对比原始、中心化与归一化奖励的收敛差异。（由 Gemini 4 总结）

**关键公式**

$$
\nabla_\theta \mathbb{E}_{a\sim\pi_\theta}[R(s, a)]
= \mathbb{E}_{a\sim\pi_\theta}\!\left[\nabla_\theta \log \pi_\theta(a\mid s)\,\big(R(s, a) - b(s)\big)\right].
$$

$$
\begin{aligned}
A(s, a) &= Q(s, a) - V(s), \qquad \rho_\theta = \frac{\pi_\theta(a\mid s)}{\operatorname{sg}(\pi_{\text{old}}(a\mid s))}, \\
\mathcal{L}_{\text{clip}}(\theta) &= -\mathbb{E}\!\left[\min\!\left(\rho_\theta \delta,\; \operatorname{clip}(\rho_\theta, 1-\varepsilon, 1+\varepsilon)\delta\right)\right].
\end{aligned}
$$

$$
D_{\text{KL}}(p\|q) = \mathbb{E}_{x\sim p}\!\left[\frac{q(x)}{p(x)} - \log\frac{q(x)}{p(x)} - 1\right] \ge 0.
$$
{{< /article-summary >}}

### 1. MDP 与策略梯度

#### 1.1 确定性转移与结果奖励

将语言模型纳入强化学习框架，各要素极其简洁：**状态 $s$** 是输入提示与已生成前缀，**动作 $a$** 是下一个生成 token，**策略 $\pi_\theta(a\mid s)$** 就是语言模型本身。与物理机器人控制截然不同，文本生成的**状态转移是完全确定性的**（$s' = s + a$，直接拼接字符串），这使得模型可以自由开展思维链规划与测试时搜索。在可验证推理场景中，奖励 $R(s, a)$ 通常是整段回答写完后才揭晓的确定性**结果奖励（Outcome Reward）**，因此经典 RL 中的时间折扣与逐步自举（Bootstrapping）较少派上用场。

#### 1.2 REINFORCE 与基线

将整段生成响应简记为 $a$，训练目标是最大化期望奖励 $J(\theta) = \mathbb{E}_{s, a\sim\pi_\theta}[R(s, a)]$。因为采样操作不可微，借助恒等式 $\nabla_\theta \pi_\theta = \pi_\theta \nabla_\theta \log \pi_\theta$（对数导数技巧），可直接写出 **REINFORCE 策略梯度**：

$$
\nabla_\theta \mathbb{E}[R]
= \sum_{s,a} p(s)\,\nabla_\theta \pi_\theta(a\mid s)\,R(s,a)
= \mathbb{E}_{s,\,a\sim\pi_\theta}\!\left[\nabla_\theta \log \pi_\theta(a\mid s)\,R(s,a)\right].
$$

观察形式可以发现，**朴素策略梯度本质上就是按奖励 $R(s,a)$ 加权的动态 SFT**——当奖励为二元 $\{0, 1\}$ 时，它只对答对样本做标准交叉熵更新，只不过训练集随当前策略动态采样变化。

朴素公式虽数学无偏，却饱受**高方差**之苦。看一个极简双状态算例：状态 $s_1$ 下动作 $a_1, a_2$ 奖励为 $11$ 和 $9$（$a_2$ 相对较差）；状态 $s_2$ 下动作 $a_1, a_2$ 奖励为 $0$ 和 $2$（$a_2$ 相对最优）。若直接用原始奖励更新，劣质的 $(s_1, a_2)$ 因绝对分 $9 > 2$ 反而获得远大于优质 $(s_2, a_2)$ 的正向推动，整体奖励序列 $\{11, 9, 0, 2\}$ 的标准差高达 **5.323**。

解法是引入只与状态 $s$ 有关、不依赖动作 $a$ 的**基线（Baseline）** $b(s)$：因为 $\mathbb{E}_{a\sim\pi_\theta}[\nabla_\theta \log \pi_\theta(a\mid s)\,b(s)] = b(s)\nabla_\theta \sum_a \pi_\theta(a\mid s) = 0$，**减去任意 $b(s)$ 完全不改变梯度期望的无偏性**。取均值基线 $b(s_1)=10,\, b(s_2)=1$ 后，居中奖励变为 $\{+1, -1, -1, +1\}$——不仅方向完全纠正（好动作正梯度、差动作负梯度），标准差也骤降至 **1.155**。从 RL 概念看，取 $b(s) = \mathbb{E}[R\mid s] = V(s)$ 时，$R(s, a) - b(s)$ 恰好就是**优势函数（Advantage）** $A(s, a) = Q(s, a) - V(s)$，度量动作 $a$ 相对该题平均水平的超额收益。

### 2. GRPO 核心模块代码拆解

**GRPO** 正是利用“同一提示采样多条响应”的天然分组结构，直接用组内样本均值充当 $b(s)$ 来估算优势 $\delta$，彻底省去价值网络：

<figure class="ddpm-figure">
  <a href="grpo-algorithm.png"><img src="grpo-algorithm.png" alt="DeepSeekMath 原版 GRPO 算法伪代码：按组采样、计算组内相对优势、多步裁剪策略更新与 KL 正则" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十七讲原图（Shao et al., 2024，亦作封面）：GRPO 完整算法流程。</figcaption>
</figure>

#### 2.1 优势估计与损失函数

将整套 GRPO 内核落到 PyTorch 代码里，核心不过三个简洁函数——计算优势 $\delta$、计算策略损失，以及外层采样配内层多步更新。张量形状统一为 prompts (batch, pos)、responses (batch, trial, pos) 与 rewards (batch, trial)：

```python
def compute_deltas(rewards: torch.Tensor, mode: str) -> torch.Tensor:
    if mode == "rewards":
        return rewards
    mean_r = rewards.mean(dim=-1, keepdim=True)
    if mode == "centered_rewards":
        return rewards - mean_r
    if mode == "normalized_rewards":
        std_r = rewards.std(dim=-1, keepdim=True)
        return (rewards - mean_r) / (std_r + 1e-5)

def compute_loss(log_probs, deltas, mode, old_log_probs=None, eps=0.01):
    if mode == "naive":
        # 单步纯在线策略梯度：-E[log pi * delta]
        return -einsum(log_probs, deltas, "b t p, b t -> b t p").mean()

    ratios = torch.exp(log_probs - old_log_probs)  # 重要性采样比 pi / pi_old
    unclipped = einsum(ratios, deltas, "b t p, b t -> b t p")
    if mode == "unclipped":
        return -unclipped.mean()

    # PPO / GRPO 裁剪目标：限制单批样本内多步更新偏离旧策略过远
    clipped_ratios = torch.clamp(ratios, min=1 - eps, max=1 + eps)
    clipped = einsum(clipped_ratios, deltas, "b t p, b t -> b t p")
    return -torch.minimum(unclipped, clipped).mean()
```

工程实现中有一个极易写错却静默失效的**致命陷阱：冻结旧策略对数概率**。在每轮采样后对同一批轨迹执行多步内循环更新时，old_log_probs 必须放在 **with torch.no_grad():** 下计算并视作常数；若不慎保留了 old_log_probs 的计算图，在第一步更新时 $\pi_\theta = \pi_{\text{old}}$，比值 $\pi_\theta / \pi_{\text{old}}$ 会被自动微分当成恒等于 1 的常数，**反向传播梯度直接归零**。

#### 2.2 非负低方差 KL 估计器

为了防止强化学习在提升推理分时遗忘原有语言能力，GRPO 常在损失里附加一项相对冻结参考模型 $\pi_{\text{ref}}$ 的 KL 散度惩罚。直接按定义采样估算 $\log(p/q)$ 会产生大量正负抵消项，方差很高且单样本值可能为负；GRPO 采用 Schulman 推荐的无偏低方差估计器（利用 $\mathbb{E}_{x\sim p}[q(x)/p(x)] = 1$）：

$$
D_{\text{KL}}(p \| q)
= \mathbb{E}_{x\sim p}\!\left[-\log\frac{q(x)}{p(x)}\right]
= \mathbb{E}_{x\sim p}\!\left[\frac{q(x)}{p(x)} - \log\frac{q(x)}{p(x)} - 1\right].
$$

因初等不等式 $e^u - u - 1 \ge 0$（令 $u = \log q - \log p$）对任意单样本恒成立，该估计器**逐点非负且方差显著低于朴素估计**，在 PyTorch 中仅需一行即可写出：

```python
def compute_kl_penalty(log_probs: torch.Tensor, ref_log_probs: torch.Tensor) -> torch.Tensor:
    diff = ref_log_probs - log_probs
    return (torch.exp(diff) - diff - 1).sum(dim=-1).mean()
```

### 3. 排序任务实验与系统挑战

课程最后在一个极简“数字排序”玩具任务上跑通了完整训练循环（输入如 [3, 1, 0, 2]，期望输出 [0, 1, 2, 3]），直观暴露了奖励设计与基线选择的实战差异：

- **稀疏 vs. 稠密过程塑形**：仅按位置精确匹配计分（sort_distance_reward）信号极度稀疏，模型很难摸索到正确排列；改为统计元素包含数加相邻有序对数（sort_inclusion_ordering_reward）提供部分得分后，探索效率大幅提高。
- **原始奖励 vs. 组内中心化**：下图对比了完全相同超参下原始奖励（rewards）与中心化奖励（centered_rewards）的 1000 步训练轨迹。原始奖励因为所有非零得分都给正向梯度，极易停滞在次优解；中心化后，低于组内均值的次优轨迹立即获得负梯度被压制，且组内全对或全错（方差为零）的题目自动梯度归零，平均奖励显著拉升。至于再除以标准差（normalized_rewards），在等长响应玩具任务上与中心化几乎无异，也从侧面印证了上一讲 Dr. GRPO 去掉标准差归一化的合理性。

<figure class="ddpm-figure">
  <a href="pg-rewards.png"><img src="pg-rewards.png" alt="使用原始奖励跑策略梯度的训练损失与平均奖励曲线：模型收敛缓慢且易停滞在低奖励" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十七讲原图：原始奖励（未减基线）策略梯度训练曲线。</figcaption>
</figure>

<figure class="ddpm-figure">
  <a href="pg-centered.png"><img src="pg-centered.png" alt="使用组内中心化奖励跑策略梯度的训练损失与平均奖励曲线：平均奖励更快且更稳定地爬升" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十七讲原图：组内中心化奖励（减均值基线）策略梯度训练曲线。</figcaption>
</figure>

放眼真实百亿级大模型，尽管策略梯度与 GRPO 的核心数学极其清晰，**大规模 RL 训练的系统复杂度远高于预训练**：每轮迭代必须先运行显存带宽受限的自回归推理生成长尾变长轨迹（Rollout），再切回算力密集的分布式反向传播更新，同时在集群上协调策略模型、参考模型与推理引擎之间的高频权重同步——将前面各讲的推理优化与分布式并行深度融合，正是当今前沿大模型工程竞争的焦点。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 17: Policy Gradient & GRPO* (lecture_17.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲策略梯度推导、PyTorch GRPO 实现与实验曲线来源。
2. Ronald J. Williams. *Simple Statistical Gradient-Following Algorithms for Connectionist Reinforcement Learning*. Machine Learning, 1992. REINFORCE 策略梯度与基线降方差。
3. John Schulman et al. *Proximal Policy Optimization Algorithms* (PPO). 2017. [arXiv:1707.06347](https://arxiv.org/abs/1707.06347)。裁剪代理目标函数。
4. John Schulman. *Approximating KL Divergence*. Blog post, 2020. [joschu.net/blog/kl-approx.html](http://joschu.net/blog/kl-approx.html)。非负无偏低方差 $k_3$ KL 估计器推导。
5. Zhihong Shao et al. *DeepSeekMath: Pushing the Limits of Mathematical Reasoning in Open Language Models*. 2024. [arXiv:2402.03300](https://arxiv.org/abs/2402.03300)。GRPO 算法规范与伪代码配图来源。
