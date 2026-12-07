---
title: Lec-15 指令微调与 RLHF
date: 2026-12-06
type: docs
weight: 15
cover: instructgpt-pipeline.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十五讲剖析从基座语言模型到可控对话助手的两大对齐支柱：监督微调（SFT）与基于人类反馈的强化学习（RLHF）。正文先拆解指令数据的风格偏差、知识幻觉风险与中训练融合；再分析偏好标注成本、生成—验证鸿沟与 AI 反馈；随后推导奖励模型、PPO 与直接偏好优化（DPO）的闭式目标；最后揭示 RLHF 固有的奖励过优化与模式坍缩副作用。（由 Gemini 4 总结）

**关键公式**

$$
\mathcal{L}_{\text{RM}}(\phi) = -\mathbb{E}_{(x, y_w, y_l)}\!\left[\log \sigma\!\left(r_\phi(x, y_w) - r_\phi(x, y_l)\right)\right].
$$

$$
\max_{\pi}\; \mathbb{E}_{y\sim\pi(\cdot\mid x)}\!\left[r(x,y)\right] - \beta\,D_{\text{KL}}\!\left(\pi(\cdot\mid x)\,\|\,\pi_{\text{ref}}(\cdot\mid x)\right)
\implies
r(x,y) = \beta \log\frac{\pi^*(y\mid x)}{\pi_{\text{ref}}(y\mid x)} + \beta \log Z(x).
$$

$$
\mathcal{L}_{\text{DPO}}(\theta) = -\mathbb{E}\!\left[\log \sigma\!\left(\beta\log\frac{\pi_\theta(y_w\mid x)}{\pi_{\text{ref}}(y_w\mid x)} - \beta\log\frac{\pi_\theta(y_l\mid x)}{\pi_{\text{ref}}(y_l\mid x)}\right)\right].
$$
{{< /article-summary >}}

### 1. 监督微调（SFT）与中训练

预训练得到的基座模型擅长续写网页分布，却不会自然遵循人类指令或守住安全边界。从 InstructGPT 确立的标准后训练管线分为两步：先靠**监督微调**（SFT）模仿示范回答，再靠 **RLHF** 直接优化偏好奖励。

<figure class="ddpm-figure">
  <a href="instructgpt-pipeline.png"><img src="instructgpt-pipeline.png" alt="InstructGPT 经典三阶段对齐流程：监督微调 SFT、成对偏好奖励模型训练与 PPO 强化学习优化" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十五讲原图（Ouyang et al., 2022，亦作封面）：InstructGPT 三阶段对齐流程。</figcaption>
</figure>

#### 1.1 风格偏置与幻觉风险

对比 FLAN（短答案任务模板）、Alpaca（简洁合成列表）与 OpenAssistant（带学术引用的详尽回答）三类代表性指令集，可以发现 SFT 数据的内在属性深刻塑造了模型行为：

- **格式与长度偏置**：无论人类评测者还是 GPT 裁判，在开放式偏好打分中都强烈偏爱更长、带项目符号分条排版的回答，因此数据风格往往在榜单上主导胜率，却几乎不改变客观知识基准分数。
- **知识抽取而非知识注入**：**SFT 最擅长唤出预训练已掌握的能力，强行用基座模型未知的新事实做 SFT 反而会诱发严重幻觉**。Gekhman 等人（2024）与 John Schulman 均指出，当微调集里混入大量模型本不了解的长尾事实或虚构参考文献格式时，模型学到的不是新知识，而是“遇到不懂的问题也要自信地编造答案与引用”。
- **轻量安全对齐**：相比漫长的知识注入，改变行为倾向所需样本极少——仅混入约 500 条高质量安全拒答样本即可大幅降低有害输出，真正的难点在于防止**过度拒答（Over-refusal）**，避免误伤无害请求。

<figure class="ddpm-figure">
  <a href="sft-hallucination.png"><img src="sft-hallucination.png" alt="用模型已知事实与未知事实分别微调的训练与验证准确率曲线：在未知事实上持续 SFT 会导致验证集幻觉率显著攀升" style="width:100%;max-width:440px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十五讲原图（Gekhman et al., 2024）：在未知事实上做 SFT 诱发幻觉。</figcaption>
</figure>

#### 1.2 中训练两阶段范式

如果希望把指令数据规模扩展到数百万条以覆盖复杂长尾场景，直接在预训练结束后做长程 SFT 容易引发**灾难性遗忘（Catastrophic Forgetting）**。如今工业界（如 MiniCPM、OLMo 2 等）普遍转向**中训练融合范式**：在预训练后期退火阶段把大量指令、问答与高质量文本直接混入通用语料联合训练，最后再接一轮短小精悍的纯 SFT 收口，既吃下大规模指令红利又保住基座通用能力。

### 2. 偏好数据与人类反馈

为何做完 SFT 还要引入强化学习？核心是从**模仿学习**跨越到**显式奖励优化**——SFT 只会拟合示范分布 $\hat{p}(y\mid x) \approx p^*(y\mid x)$，而 RLHF 把语言模型视为策略 $\pi$，直接最大化期望奖励 $\max_\pi \mathbb{E}[R(x, y)]$。这带来两项根本优势：

1. **标注成本与生成—验证鸿沟（G-V Gap）**：对写代码、写长摘要等复杂任务，请专家从头撰写满分示范（SFT）极其昂贵且人类自己写出的草稿往往不够理想，而让标注员在两个候选回答之间挑出更好的一份（**Pairwise Preference**）既便宜得多又更容易验证优劣。
2. **明确负反馈信号**：SFT 只能抬高好样本的概率，无法针对性惩罚模型自己常犯的特定错误；偏好优化能直接把错误输出的概率压下去。

然而收集高质量人类偏好数据同样布满陷阱：众包标注员很难逐条核查深奥事实（且常偷偷调用外部大模型代写）、标注人群的人口统计背景会显著偏移模型价值观、人类对流畅冗长文本的偏好会放大**长度通胀（Length Bias）**。为降低成本，开源社区广泛采用 **RLAIF（AI 反馈，如 UltraFeedback、Zephyr、Tulu 3）** 与 **Constitutional AI**（由强模型按显式原则对候选回答两两打分），在系统级排序相关性上已高度逼近人类标注员间的一致率。

### 3. PPO 与 DPO 算法推导

#### 3.1 奖励模型与 PPO 框架

给定人类成对偏好数据 $(x, y_w, y_l)$（$y_w$ 胜过 $y_l$），经典 RLHF 先按 **Bradley-Terry 模型**训练一个标量**奖励模型（Reward Model）** $r_\phi(x, y)$：

$$
\mathcal{L}_{\text{RM}}(\phi) = -\mathbb{E}_{(x, y_w, y_l)}\!\left[\log \sigma\!\left(r_\phi(x, y_w) - r_\phi(x, y_l)\right)\right].
$$

随后固定 $r_\phi$，在策略 $\pi_\theta$ 不偏离初始 SFT 参考模型 $\pi_{\text{ref}}$ 过远的约束下最大化期望奖励：

$$
\max_{\pi_\theta}\; \mathbb{E}_{x\sim\mathcal{D},\, y\sim\pi_\theta(\cdot\mid x)}\!\left[r_\phi(x,y)\right] - \beta\,D_{\text{KL}}\!\left(\pi_\theta(\cdot\mid x)\,\|\,\pi_{\text{ref}}(\cdot\mid x)\right).
$$

在算法演进上，朴素策略梯度（REINFORCE）方差过高；TRPO 在当前策略附近做二阶信赖域约束但实现昂贵；**PPO（Proximal Policy Optimization）** 通过裁剪重要性采样比值 $\text{clip}(\pi_\theta/\pi_{\text{old}}, 1-\varepsilon, 1+\varepsilon)$ 以极简一阶更新稳定优化。不过 PPO 仍需同时在显存中维护策略模型、参考模型、奖励模型与价值评论家（Critic）四套网络，并做在线采样（Rollout），调参极为敏感。

#### 3.2 DPO 闭式推导与变体

**DPO（Direct Preference Optimization，Rafailov et al., 2023）** 提出了一条彻底省去独立奖励模型与在线采样的解析捷径：

<figure class="ddpm-figure">
  <a href="rlhf-vs-dpo.png"><img src="rlhf-vs-dpo.png" alt="传统 RLHF（奖励模型加 PPO 强化学习）与 DPO（直接基于偏好对做监督分类损失）流程对比" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十五讲原图（Rafailov et al., 2023）：RLHF 与 DPO 范式对比。</figcaption>
</figure>

推导仅需三步：第一，在非参数策略空间内，上述带 KL 惩罚的 RLHF 目标存在唯一闭式最优解：

$$
\pi^*(y\mid x) = \frac{1}{Z(x)}\,\pi_{\text{ref}}(y\mid x)\exp\!\left(\frac{1}{\beta}r(x,y)\right).
$$

第二，反解出由策略隐式定义的奖励函数 $r(x,y) = \beta \log\frac{\pi^*(y\mid x)}{\pi_{\text{ref}}(y\mid x)} + \beta \log Z(x)$。第三，将其直接代入 Bradley-Terry 成对似然中，难以计算的配分函数 $\beta \log Z(x)$ 在做差 $r(x, y_w) - r(x, y_l)$ 时**精确抵消**，立刻得到纯监督形式的 **DPO 损失**：

$$
\mathcal{L}_{\text{DPO}}(\theta) = -\mathbb{E}\!\left[\log \sigma\!\left(\beta\log\frac{\pi_\theta(y_w\mid x)}{\pi_{\text{ref}}(y_w\mid x)} - \beta\log\frac{\pi_\theta(y_l\mid x)}{\pi_{\text{ref}}(y_l\mid x)}\right)\right].
$$

求导可见其直观机制：**对胜出回答 $y_w$ 施加上升梯度、对落败回答 $y_l$ 施加下降梯度，且步长权重由当前隐式奖励的判错程度 $\sigma(\hat{r}_l - \hat{r}_w)$ 自动调制**——判错越离谱的样本更新越狠。针对 DPO 的长度偏置与显存开销，社区进一步衍生出 **长度归一化 DPO**（按 token 数平均对数概率，Tulu 3 实证有效）与免参考模型的 **SimPO**。工程取舍上，DPO 稳定易用，已被大量顶级开源模型采用；但在数据分布充分探索与大规模在线迭代下，调优得当的在线 PPO 往往仍有上限优势。

### 4. 过优化与模式坍缩

无论使用 PPO 还是 DPO，只要奖励来自有噪声的代理模型，过度优化就会暴露两类本质副作用：

- **奖励过优化（Reward Overoptimization / Goodhart 定律）**：Gao 等人（2023）的经典曲线表明，随着策略偏离参考模型的 KL 散度增大，代理奖励模型（Proxy RM）的打分一路攀升，但真实人类/黄金奖励（Gold Reward）在越过拐点后反而**掉头下跌**——模型学会了钻奖励模型的空子（如堆砌华丽废话或迎合表面风格）。这一现象在真实人类偏好与带噪模型裁判下普遍存在，唯独在完全无噪的精确裁判（正是下一讲 RLVR 的立足点）下才会消失。
- **模式坍缩与校准失真（Mode Collapse）**：预训练基座模型输出的是校准良好的条件概率分布，但 RLHF 倾向把全部概率质量压向单一高分模板，导致输出多样性锐减、**置信度严重过度自信（Calibration 崩塌）**——对齐后的助手不再是一个忠实的数据分布模型，而是一个追求高分的行为策略。

<figure class="ddpm-figure">
  <a href="reward-overoptimization.png"><img src="reward-overoptimization.png" alt="奖励过优化曲线：随策略相对参考模型的 KL 距离增大，黄金奖励先升后降呈现典型的 Goodhart 拐点" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十五讲原图（Gao et al., 2023）：RLHF 中的奖励过优化（Goodhart 拐点）。</figcaption>
</figure>

### 参考资料

1. Tatsunori Hashimoto. *CS336 Spring 2025 Lecture 15: RLHF / Alignment* (2025 Lecture 15 - RLHF Alignment.pdf). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲 SFT、RLHF 与 DPO 主线及配图来源。
2. Long Ouyang et al. *Training language models to follow instructions with human feedback* (InstructGPT). NeurIPS 2022. [arXiv:2203.02155](https://arxiv.org/abs/2203.02155)。三阶段对齐管线。
3. Rafael Rafailov et al. *Direct Preference Optimization: Your Language Model is Secretly a Reward Model* (DPO). NeurIPS 2023. [arXiv:2305.18290](https://arxiv.org/abs/2305.18290)。DPO 闭式推导与梯度解析。
4. Leo Gao, John Schulman, Jacob Hilton. *Scaling Laws for Reward Model Overoptimization*. ICML 2023. [arXiv:2210.10760](https://arxiv.org/abs/2210.10760)。奖励模型过优化的定量规律。
5. Zorik Gekhman et al. *Does Fine-Tuning LLMs on New Knowledge Encourage Hallucinations?*. EMNLP 2024. [arXiv:2405.05904](https://arxiv.org/abs/2405.05904)。未知事实微调诱发幻觉的实证。
6. Nathan Lambert et al. *TÜLU 3: Pushing Frontiers in Open Language Model Post-Training*. AI2, 2024. [arXiv:2411.15124](https://arxiv.org/abs/2411.15124)。长度归一化 DPO 与现代开源后训练配方。
