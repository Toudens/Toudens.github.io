---
title: Lec-12 大模型评测体系
date: 2026-12-06
type: docs
weight: 12
cover: chatbot-arena.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十二讲系统拆解大模型评测（Evaluation）的方法论与核心难题。正文先提出“输入—调用—打分—解读”四步评测框架；再依次梳理困惑度（Perplexity）、知识类基准、开放式指令遵循、工具智能体与纯推理基准的演进脉络；最后探讨安全评测中的能力与倾向之分、真实场景脱节、数据污染检测，以及“测方法”与“测系统”的规则边界。（由 Gemini 4 总结）

**关键公式**

$$
\operatorname{PPL}_p(D) = \left(\frac{1}{p(D)}\right)^{1/|D|}
= \exp\!\left(-\frac{1}{|D|}\sum_{i=1}^{|D|} \log p(x_i \mid x_{<i})\right)
\ge \exp(H(t)).
$$
{{< /article-summary >}}

### 1. 评测的四维分析框架

模型发布动辄附上十余项基准排行榜，但评测绝非把模型跑一遍脚本取均值那样机械——**不存在唯一“绝对正确”的评测，评测设计取决于要回答什么问题**。企业采购关心具体场景的性价比，研究者想衡量通用智能水平，监管与政策方关注潜在收益与危害，开发者则需要细粒度错误反馈以指导迭代。

将任何抽象目标转化为可落地评测，都须逐一明确四个维度：

1. **输入（Inputs）**：覆盖了哪些任务分布？是否包含长尾难题？是一次性静态题还是随模型回答动态演进的多轮交互？
2. **调用方式（Calling）**：采用零样本、少样本提示还是思维链（CoT）？是否挂载检索（RAG）与代码工具？评测对象是裸语言模型，还是带脚手架的完整智能体系统？
3. **输出评估（Scoring）**：标准答案本身是否无错？采用精确匹配、pass@k 还是模型裁判？如何折算推理与训练成本，以及医疗等高风险场景下的不对称错误代价？
4. **结果解读（Interpretation）**：91% 的准确率是否足够上线？如何排除训练—测试集污染带来的虚高？结论反映的是算法优劣还是最终产品实力？

### 2. 困惑度与能力基准谱系

#### 2.1 困惑度与知识基准

语言模型本质上是词元序列的概率分布 $p(x)$，最原生的指标是测试集 $D$ 上的**困惑度（Perplexity, PPL）**：

$$
\operatorname{PPL}_p(D) = \left(\frac{1}{p(D)}\right)^{1/|D|}.
$$

从信息论角度看，若数据真实分布为 $t$，困惑度下界为 $\exp(H(t))$ 且当且仅当 $p=t$ 时取等；从“困惑度至上论”出发，完美逼近真实分布就等价于掌握所有任务。尽管 GPT-2/3 之后社区重心转向具体下游任务，**困惑度依然是拟合缩放律时最平滑、最通用的信号**（包括在下游任务答案上计算条件困惑度）。但作为公开榜单指标，困惑度要求评测方信任模型输出的概率严格归一且无作弊空间，难以直接用于黑盒商业 API。

面向具体知识的标准化选择题基准随之不断升级，以对抗快速饱和的榜单刷分：

| 基准 | 规模与形态 | 设计意图与局限 |
| --- | --- | --- |
| MMLU | 57 学科，4 选 1 选择题 | 开创多学科知识评测，但偏重静态记忆且已高度饱和 |
| MMLU-Pro | 清洗噪音题，扩至 **10 选项** + 思维链 | 显著降低猜中率，前沿模型准确率较 MMLU 直降 16%–33% |
| GPQA | 61 位博士撰写的防搜索专业题 | 非专家查 Google 30 分钟仅 34%，领域博士达 65% |
| HLE（人类最后考试） | 2500 道多模态/多学科难题 | 经前沿模型反向过滤与多轮审稿，直指当前智能天花板 |

<figure class="ddpm-figure">
  <a href="mmlu-pro.png"><img src="mmlu-pro.png" alt="主流模型在 MMLU 与 MMLU-Pro 上的准确率对比：扩展至 10 选项并剔除简单题后分数普遍大幅回落" style="width:100%;max-width:520px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十二讲原图（Wang et al., 2024）：MMLU 与 MMLU-Pro 区分度对比。</figcaption>
</figure>

#### 2.2 指令、智能体与推理

ChatGPT 普及后，开放式指令遵循成为主战场，核心难题变成**没有唯一标准答案时如何打分**：

- **众包盲测（Chatbot Arena）**：真实用户提交任意问题，对两款匿名模型的回答做两两投票，再由成对胜率拟合 **ELO 分数**。其优势是题库实时鲜活、紧贴用户体感且可随时纳入新模型，缺点在于投票容易偏向冗长精美排版而非事实严谨性。
- **规则可验证约束（IFEval）**：在指令中嵌入可程序化核验的格式约束（如字数、段落数、关键词频次），客观零噪声，但只检核表面格式而不管语义质量。
- **大模型当裁判（LLM-as-a-Judge）**：如 **AlpacaEval** 统计相对参考模型的胜率，**WildBench** 从百万级真实对话抽样 1024 题并配检查清单（Checklist）辅助 GPT-4 打分，与 Chatbot Arena 相关性高达 0.95，兼顾自动化与低成本，但须警惕裁判模型的自我偏好（Self-preference Bias）。

<figure class="ddpm-figure">
  <a href="chatbot-arena.png"><img src="chatbot-arena.png" alt="Chatbot Arena 匿名两两盲测 ELO 排行榜界面示意" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十二讲原图（LMSYS，亦作封面）：Chatbot Arena 匿名盲测榜单。</figcaption>
</figure>

进一步迈向多步交互与工具调用时，评测对象从单轮文本扩展为 **Agent = 语言模型 + 脚手架（Scaffolding）**：**SWE-bench** 要求模型在真实 Python 代码库中根据 Issue 提交补丁并通过单元测试；**CyBench** 评测 40 道网络安全 CTF 夺旗题，以人类首解耗时度量难度；**MLE-bench** 用 75 场真实 Kaggle 竞赛检验端到端建模能力。而为了把“纯抽象推理”与“死记世界知识”剥离开来，**ARC-AGI-1 / 2** 通过极简彩色网格变换谜题测试少样本规则归纳能力，成为衡量推理模型（如 o 系列）泛化上限的关键试金石。

<figure class="ddpm-figure">
  <a href="swebench.png"><img src="swebench.png" alt="SWE-bench 真实代码库修复评测流程：给定仓库与 Issue，模型生成补丁并由单元测试自动验证" style="width:100%;max-width:500px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十二讲原图（Jimenez et al., 2024）：SWE-bench 代码库级智能体评测。</figcaption>
</figure>

### 3. 安全评测、真实性与效度

#### 3.1 安全评测与双重用途

安全评测（如覆盖 510 类违法违规行为的 **HarmBench**，以及对齐各国监管政策划分 314 类风险的 **AIR-Bench**）同样高度依赖语境、法律与社会规范，不能简单等同于“拒答率越高越安全”——例如在医疗问答中消除幻觉，既提升能力也提升安全。攻击面测试（如 **GCG 贪心坐标梯度越狱**）进一步表明，在开源权重模型上优化出的对抗后缀能有效迁移并绕过闭源前沿模型的安全护栏。

理解安全风险必须区分两个正交维度：**能力（Capability）** 与 **倾向（Propensity）**。对闭源 API 模型而言，拒答护栏（倾向）能有效拦截多数滥用；但对**开源权重模型**而言，极小规模微调即可抹去拒答习惯，真正决定风险上限的是模型底层的潜在能力。更棘手的是 **Dual-use（双重用途）** 悖论：在 CyBench 上得分极高的网络安全智能体既可用于自动化渗透防御，也可被用来发动真实攻击，安全评测与能力评测在前沿边界处高度重叠。

#### 3.2 真实性、污染与规则

除安全外，现代评测还面临三大效度危机：

- **真实性脱节（Quizzing vs. Asking）**：标准化考试属于“出题考模型（Quizzing，提问者已知答案）”，而产生真实价值的日常使用属于“向模型求助（Asking，提问者不知答案）”。Anthropic 的 **Clio** 通过隐私聚合分析真实用户对话模式，斯坦福 **MedHELM** 则弃用医学资格考试，转而联合 29 位临床医生构建 121 项真实临床工作流任务，力图缩小基准与落地之间的鸿沟。
- **数据污染与标签错误**：万亿级互联网语料训练使得严格的“训练—测试隔离”近乎失效。Oren 等人（2024）利用测试集样本排列的**可交换性**（Exchangeability）设计统计检验，通过打乱题目顺序观察对数似然偏移来反推污染；长远看则亟须模型发布方主动披露重叠率报告。同时，原始基准本身常藏有错误答案或歧义测试用例（催生了 SWE-bench Verified 与 Platinum 精修基准），**做评测永远要亲眼抽检具体样本与错误预测，不能只盯着总分**。

<figure class="ddpm-figure">
  <a href="contamination-exchangeability.png"><img src="contamination-exchangeability.png" alt="基于测试集样本可交换性的训练数据污染统计检测原理图" style="width:100%;max-width:480px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十二讲原图（Oren et al., 2024）：利用可交换性检测数据污染。</figcaption>
</figure>

- **“测方法”与“测系统”的规则分野**：前大模型时代评测固定数据集与划分上的**方法（Methods）**，利于驱动算法创新；如今榜单大多评测不限数据、算力与工具脚手架的**最终系统（Systems）**，利于下游选型。像 **nanoGPT Speedrun**（固定语料，比拼达到指定验证损失的最短训练时间）与 **DataComp-LM**（固定训练管线，比拼数据过滤算法）这样的受控竞赛，正是为了重新明确“游戏规则”，让科研迭代有公平的对照标尺。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 12: Evaluation* (lecture_12.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲评测框架、基准谱系与配图来源。
2. Dan Hendrycks et al. *Measuring Massive Multitask Language Understanding* (MMLU) & Yubo Wang et al. *MMLU-Pro*. 2021–2024. [arXiv:2009.03300](https://arxiv.org/abs/2009.03300), [arXiv:2406.01574](https://arxiv.org/abs/2406.01574)。多学科知识基准演进。
3. Wei-Lin Chiang et al. *Chatbot Arena: An Open Platform for Evaluating LLMs by Human Preference*. ICML 2024. [arXiv:2403.04132](https://arxiv.org/abs/2403.04132)。匿名众包两两盲测与 ELO 排名。
4. Carlos E. Jimenez et al. *SWE-bench: Can Language Models Resolve Real-World GitHub Issues?*. ICLR 2024. [arXiv:2310.06770](https://arxiv.org/abs/2310.06770)。真实软件工程智能体评测。
5. Yonatan Oren et al. *Proving Test Set Contamination in Black Box Language Models*. ICLR 2024. [arXiv:2310.17623](https://arxiv.org/abs/2310.17623)。基于可交换性的黑盒数据污染检验。
6. Percy Liang et al. *Holistic Evaluation of Language Models (HELM)*. TMLR 2023. [crfm.stanford.edu/helm](https://crfm.stanford.edu/helm/)。多维能力、安全与临床评测平台。
