---
title: Lec-13 训练数据全景
date: 2026-12-06
type: docs
weight: 13
cover: dclm-filter.png
coverFit: figure
articleStyle: attention
draft: false
---

{{< article-summary >}}
第十三讲全景式梳理语言模型训练数据的来源、演进与法律边界。正文先说明“预训练—中训练—后训练”三阶段数据漏斗与数据保密动因；随后按时间脉络梳理从书籍维基、Common Crawl 到 The Pile、RefinedWeb、DCLM 与 Nemotron-CC 的语料管线演进；再剖析版权法、开源许可与合理使用四要素；最后归纳长上下文、任务提示化与合成指令数据的构建思路。（由 Gemini 4 总结）
{{< /article-summary >}}

### 1. 数据为何是核心壁垒

在开源权重模型（如 Llama 3）的发布报告中，架构细节与并行系统往往完全公开，唯独**训练数据配方语焉不详**。背后有两大现实动因：一是**核心竞争力**——在架构与系统高度趋同后，真正拉开模型能力代差的往往是数据质量与配比；二是**版权诉讼风险**。与架构或算子优化不同，数据本质上是一个长尾问题，需要大量持续的人工排查与迭代打磨。

现代大模型的数据流通常遵循“**线上服务 $\to$ 原始快照（抓取/转储） $\to$ 清洗过滤去重 $\to$ 多源聚合**”的加工链条，并按训练阶段形成由大到小、质量逐级攀升的三级漏斗：

1. **Pre-training（预训练）**：数万亿级通用网页与多源文本，奠定世界知识与语言表征；
2. **Mid-training（中训练）**：在预训练尾声（退火期）混入精选高质量语料、代码、数学与长文档，定向拉升专项能力；
3. **Post-training（后训练）**：少量高精度的指令对话与推理轨迹，完成从基座模型（Base Model）到对话模型（Instruct Model）的转化。

<figure class="ddpm-figure">
  <a href="olmo2-pretraining.png"><img src="olmo2-pretraining.png" alt="OLMo 2 预训练语料的多源组成占比示意图" style="width:100%;max-width:500px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十三讲原图（AI2 OLMo 2）：完全开源预训练语料的典型多源配比。</figcaption>
</figure>

### 2. 预训练语料演进史

#### 2.1 书库与 Common Crawl

早期预训练语料规模较小，主要依托现成高质量文档集合。**BERT（2019）** 使用自出版电子书库 BooksCorpus（后因违反平台条款下架）与 **Wikipedia**，确立了“按完整文档而非孤立句子训练”的范式；但即便是维基百科这类高可信源也存在**数据投毒**（Data Poisoning）隐患——攻击者可在定期快照导出前夕注入恶意编辑，在管理员回滚前混入语料。同年 **GPT-2** 推出 WebText（40 GB），用“Reddit 获赞 $\ge 3$ 的外链网页”作为廉价质量代理，验证了开放网页语料的巨大潜力。

此后几乎所有万亿级语料底座都绕不开 **Common Crawl**（非营利组织自 2008 年起按月运行的开放全网爬虫，已积累上百次快照）。使用 Common Crawl 的首要工程细节在于**输入格式选择**：原始 **WARC** 保存完整 HTML 响应，而官方预提取的 **WET** 纯文本是有损转换。DCLM 等系统的消融一致证明，**直接从 WARC 出发并用 trafilatura 或 resiliparse 自行提取正文**，下游评测表现显著优于直接用 WET。

围绕如何从嘈杂网页里筛出可用文本，早期分化出两条奠基路线：**CCNet（2019）** 通过段落去重、fastText 语言识别与维基百科 KenLM 困惑度排序保留前 1/3 高质量网页；**T5 C4（2019）** 则靠一组手工启发式规则（保留标点结尾行、剔除短页、过滤含大括号代码页与黑名单词汇）将单月快照压成 156B 英文 token。

#### 2.2 多源与模型过滤

2020 年以后，预训练语料经历了“多源人工策展 $\to$ 纯网页规则精洗 $\to$ 模型分类器与合成改写”的三轮范式跃迁：

| 代表语料 | 规模 | 核心过滤与构建特征 |
| --- | :--: | --- |
| GPT-3 语料 | 400B | 以维基/WebText/书库为正例训线性质量分类器过滤 Common Crawl + 模糊去重 |
| The Pile | 275B | 社区策展 22 个高价值垂域（PubMed、arXiv、GitHub、StackExchange、Books3 等） |
| MassiveText（Gopher） | 10.5 TB | 精细手工规则（如 80% 词含字母）+ SafeSearch 毒性过滤，奠定 Gopher 规则集 |
| LLaMA / SlimPajama | 1.2T / 627B | CCNet 识别维基引用页 + C4 + GitHub + arXiv + StackExchange；SlimPajama 加 MinHash 去重 |
| RefinedWeb / FineWeb | 600B / 15T | 主张纯网页足够强；WARC + trafilatura + 规则过滤 + MinHash 去重 + PII 脱敏 |
| Dolma（OLMo） | 3T | 网页 + Reddit + PeS2o 学术论文，布隆过滤器去重 + Jigsaw 毒性过滤 |
| **DCLM-baseline** | 3.8T | 从 240T 网页池用 **fastText 质量分类器**（OpenHermes+ELI5 为正例）强过滤 |
| **Nemotron-CC** | 6.3T | 集成大模型蒸馏评分器 + DCLM 分类器，并对低质网页做**合成改写**、对高质网页生成问答 |

<figure class="ddpm-figure">
  <a href="the-pile.png"><img src="the-pile.png" alt="The Pile 语料库 22 个领域数据来源的构成比例树状图" style="width:100%;max-width:460px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十三讲原图（Gao et al., 2020）：The Pile 的多领域语料构成。</figcaption>
</figure>

多源语料中，**代码与问答社区**具有特殊地位：GitHub 经 GH Archive 与 **The Stack**（仅留 MIT/Apache 等宽松许可并按 MinHash 剔除高达 90% 的复刻重复文件）清洗后，不仅直接赋予编程能力，还被广泛认为显著提升通用逻辑推理；StackExchange 的高票问答则自带结构化元数据，天然贴近指令遵循。

近年来最决定性的转变来自 **DCLM** 与 **Nemotron-CC**。过去 RefinedWeb 与 Dolma 为避免引入分布偏见而刻意回避模型过滤，但 DCLM 证明以指令对话（OpenHermes-2.5）与高质量科普问答（ELI5）作正例训练的轻量 fastText 分类器大幅碾压纯规则方案；不过激进过滤会丢掉 90% 以上网页，在 Llama 3（15T）与 Qwen 3（36T）级别的巨量 token 需求下容易“缺粮”，于是 **Nemotron-CC** 结合多分类器集成与 LLM 合成改写，既守住高 token 存量又拉高知识密度。

<figure class="ddpm-figure">
  <a href="dclm-filter.png"><img src="dclm-filter.png" alt="DCLM 从 240T 原始网页经文本提取、启发式过滤、去重到模型分类器筛选至 3.8T 的全流程漏斗" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十三讲原图（Li et al., 2024，亦作封面）：DCLM 数据处理漏斗。</figcaption>
</figure>

<figure class="ddpm-figure">
  <a href="nemotron-results.png"><img src="nemotron-results.png" alt="Nemotron-CC 与其他开源预训练语料在下游评测上的对比结果" style="width:100%;max-width:540px;height:auto;background:#fff;border-radius:8px;padding:6px;" /></a>
  <figcaption>CS336 第十三讲原图（Su et al., 2024）：Nemotron-CC 合成改写与集成过滤收益。</figcaption>
</figure>

### 3. 版权、许可与合理使用

由于Books3（源自影子书库）等语料引发了密集诉讼，数据工程师必须理解知识产权的底层法律框架。以美国 1976 年《版权法》为例，**版权保护的是“具体表达（Expression）”而非“抽象思想（Idea）”**，且门槛极低——任何原创文字一旦固定在有形介质（包括普通个人网页）便自动享有版权，无需注册（仅在起诉前需注册），保护期长达数十年后才进入公有领域（如 Project Gutenberg 收录的古典公版书）。

合法使用受版权保护的数据只有两条途径：

- **获取许可（License）**：本质上是版权方出具的“不起诉承诺”，包括免费共享的 **Creative Commons**（如维基百科）以及商业授权协议（如模型厂商与 Reddit、StackExchange、Shutterstock 签署的数据许可）。
- **援引合理使用（Fair Use，第 107 条）**：法院综合权衡四项要素——**使用目的与性质**（非营利及**转化性使用**占优）、**原作性质**（事实性优于虚构创作）、**使用比例与实质性**，以及**对原作潜在市场的影响**。尽管训练模型抽取语言规律具有高度转化性，但生成式模型可能直接替代原作创作者的市场需求，第四要素正成为当前 AI 版权诉讼的核心争议点。此外，即便作品本身有开源许可或符合合理使用，网站的**服务条款**（Terms of Service）仍可能另行禁止抓取下载。

### 4. 中训练与后训练数据

基础预训练完成后，不同专项能力依靠针对性的中训练与后训练数据注入：

- **长上下文扩展**：因注意力开销呈 $O(N^2)$，全流程在超长窗口上预训练极不划算，通常先在 4K/8K 上完成主体预训练，再于中训练阶段配合位置插值与长文档（如 PG-19 书籍、Proof-Pile 数学论文）将窗口外推至 100K 乃至百万级（如 LongLoRA）。
- **传统 NLP 任务提示化**：早期如 **Super-Natural Instructions**（1600+ 任务）与 **Flan**（1800+ 任务）将既有分类、摘要、问答数据集统一包装成零样本/少样本/思维链模板，大幅提升了跨任务泛化。
- **开放式指令与合成数据**：现代对话与推理模型高度依赖开放域指令数据。一方面，真实人工精标虽贵却以少胜多——**Llama 2 Chat** 发现仅 2.75 万条高质量人工精标样本就胜过数百万条嘈杂开源指令；另一方面，**合成数据与强模型蒸馏**已成标配，从早期的 Alpaca（Self-Instruct）、WizardLM（Evol-Instruct 难度演进）、OpenHermes 2.5，演进至 **Llama-Nemotron** 这类以商用合规强模型（如 DeepSeek-R1、Qwen、Llama）生成高质量长推理轨迹的后训练语料体系。

### 参考资料

1. Percy Liang. *CS336 Spring 2025 Lecture 13: Data I* (lecture_13.py). Stanford University, 2025. [stanford-cs336/spring2025-lectures](https://github.com/stanford-cs336/spring2025-lectures)。本讲语料演进、法律框架与配图来源。
2. Leo Gao et al. *The Pile: An 800GB Dataset of Diverse Text for Language Modeling*. EleutherAI, 2020. [arXiv:2101.00027](https://arxiv.org/abs/2101.00027)。多源高质量语料策展标杆。
3. Guilherme Penedo et al. *The RefinedWeb Dataset for Falcon LLM* & *FineWeb*. 2023–2024. [arXiv:2306.01116](https://arxiv.org/abs/2306.01116)。纯网页清洗与去重管线。
4. Luca Soldaini et al. *Dolma: an Open Corpus of Three Trillion Tokens for Language Model Pretraining Research*. ACL 2024. [arXiv:2402.00159](https://arxiv.org/abs/2402.00159)。开源 3T 语料与完整清洗工具链。
5. Jeffrey Li et al. *DataComp-LM: In Search of the Next Generation of Training Sets for Language Models* (DCLM). 2024. [arXiv:2406.11794](https://arxiv.org/abs/2406.11794)。模型驱动高质量过滤基准。
6. Dan Su et al. *Nemotron-CC: Transforming Common Crawl into a Refined Long-Horizon Pretraining Dataset*. 2024. [arXiv:2412.02595](https://arxiv.org/abs/2412.02595)。多分类器集成与合成改写增容。
