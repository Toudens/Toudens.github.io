---
title: PyTorch 速查手册
date: 2026-12-01
weight: 1
type: docs
cover: pytorch-cover.svg
---

### 1. 完整示例

```python
import torch
from torch import nn
from torch.utils.data import (
    DataLoader, TensorDataset,
)

torch.manual_seed(0)  # 固定种子
x = torch.arange(4.).reshape(4, 1)
y = 2 * x + 1  # 目标形状同为 (4, 1)
data = TensorDataset(x, y)  # 按样本配对
# 每轮打乱；本例每批得到两条
loader = DataLoader(
    data, batch_size=2, shuffle=True
)

model = nn.Linear(1, 1)  # 斜率和截距
loss_fn = nn.MSELoss()  # 均方误差
opt = torch.optim.SGD(
    model.parameters(), lr=0.05
)

model.train()
for _ in range(100):  # 遍历数据 100 轮
    for xb, yb in loader:
        opt.zero_grad()  # 清梯度
        pred = model(xb)
        loss = loss_fn(pred, yb)
        loss.backward()  # 求梯度
        opt.step()      # 更新权重

model.eval()  # 切换推理模式
with torch.no_grad():  # 关闭梯度记录
    test = torch.tensor([[4.]])
    pred = model(test)
print(round(pred.item(), 2))  # 9.0
```

### 2. 创建与转换

| 用法 | 功能 |
| --- | --- |
| `torch.tensor(data)` | 从数值创建张量，可指定 `dtype` 和 `device`。 |
| `torch.arange(start, end, step)` | 生成等差序列，不含右端。 |
| `torch.zeros(2, 3)`、`torch.ones(2, 3)` | 创建指定形状的全零或全一张量。 |
| `torch.rand(2, 3)`、`torch.randn(2, 3)` | 分别从均匀分布 `[0, 1)` 和标准正态分布取样。 |
| `torch.randn_like(x)` | 取标准正态噪声，默认沿用 `x` 的形状、类型和设备。 |
| `torch.randint(lo, hi, size)` | 在 `[lo, hi)` 内取随机整数。 |
| `x.to(dtype)`、`x.to(device)` | 转换类型或设备，接收返回值。 |
| `torch.from_numpy(a)` | 从 NumPy 数组创建张量，并与数组共享数据。 |
| `x.detach().cpu().numpy()` | 转成 NumPy，可能共享数据；独立数组用 `.copy()`。 |
| `x.item()`、`x.clone()` | 前者取单元素张量的 Python 数值；后者复制数据。 |

```python
import torch

ids = torch.arange(2, 7, 2)
print(ids.tolist())  # [2, 4, 6]

z = torch.zeros(2, 3)
u = torch.ones(2, 3)
uniform = torch.rand(2, 3)  # [0, 1)
noise = torch.randn_like(z)  # (2, 3)
t = torch.randint(0, 10, (2,))  # 0 至 9

x = ids.to(torch.float32)
print(x.shape)  # torch.Size([3])
print(x.dtype)  # torch.float32
print(x.device)  # cpu
print(x[0].item())  # 2.0
```

```python
import numpy as np
import torch

a = np.array([1., 2.])
x = torch.from_numpy(a)
a[0] = 9  # x 同步变化
print(x.tolist())  # [9.0, 2.0]

arr = x.detach().cpu().numpy()
copied = x.detach().clone()  # 独立张量
```

### 3. 索引与筛选

| 用法 | 功能 |
| --- | --- |
| `x[:, i]`、`x[:, i:i+1]` | 取同一列；整数索引消去该轴，切片保留该轴。 |
| `x[mask]` | 用布尔掩码取出满足条件的元素。 |
| `torch.where(mask, x, y)` | 逐位置从 `x` 或 `y` 中取值，保留广播后的形状。 |
| `table[idx]` | 用整数张量一次查多个下标，结果按 `idx` 的顺序排列。 |

```python
import torch

x = torch.arange(6).reshape(2, 3)

print(x[:, 1].shape)    # (2,)
print(x[:, 1:2].shape)  # (2, 1)

mask = x >= 3
print(x[mask])  # [3, 4, 5]

y = torch.where(mask, x, 0)
print(y)  # [[0, 0, 0], [3, 4, 5]]

table = torch.tensor([10, 20, 30])
t = torch.tensor([2, 0])
print(table[t])  # [30, 10]
```

### 4. 变形与拼接

| 用法 | 功能 |
| --- | --- |
| `x.reshape(3, -1)` | 按当前元素顺序重排形状，`-1` 自动推断轴长。 |
| `x.permute(1, 0)` | 按给定顺序换轴。 |
| `x.flatten(start_dim=1)` | 合并第 1 轴及之后的轴，保留批次轴。 |
| `x.unsqueeze(dim)` | 插入长度为 1 的轴。 |
| `x.squeeze(dim)` | 仅在指定轴长度为 1 时删除它，避免误删批次轴。 |
| `torch.cat(xs, dim=0)` | 沿已有轴拼接，其余轴须同长。 |
| `torch.stack(xs, dim=0)` | 插入新轴堆叠，输入须同形。 |

```python
import torch

x = torch.arange(6).reshape(2, 3)

a = x.reshape(3, -1)  # (3, 2)
print(a[0])  # [0, 1]

b = x.permute(1, 0)  # (3, 2)
print(b[0])  # [0, 3]

joined = torch.cat([x, x], dim=0)
print(joined.shape)  # (4, 3)

batch = torch.stack([x, x])
print(batch.shape)  # (2, 2, 3)

x3d = x.unsqueeze(1)  # (2, 1, 3)
print(x3d.squeeze(1).shape)  # (2, 3)
```

```python
import torch

images = torch.zeros(2, 8, 8, 3)
images = images.permute(0, 3, 1, 2)
print(images.shape)  # BHWC → BCHW

flat = images.flatten(start_dim=1)
print(flat.shape)  # (2, 192)
```

### 5. 广播与归约

| 用法 | 功能 |
| --- | --- |
| `x + col` | 从右对齐形状，长度为 1 的轴可扩展。`(B, D) + (D,)` 给每列加值。 |
| `x + row[:, None]` | 将 `(B,)` 变成 `(B, 1)`，按行广播。 |
| `x.mean(dim=1, keepdim=True)` | 沿第 1 轴求均值，保留长度为 1 的归约轴。 |
| `x.sum(dim=0)` | 沿第 0 轴求和。 |
| `x.amax(dim=1)`、`x.argmax(dim=1)` | 返回沿轴的最大值或最大值下标。 |
| `x * y`、`x @ y` | 分别做逐元素乘法和矩阵乘法。 |

```python
import torch

x = torch.arange(6.).reshape(2, 3)

col = torch.tensor([10., 20., 30.])
row = torch.tensor([10., 20.])
by_col = x + col           # (2, 3)
by_row = x + row[:, None]  # (2, 3)

avg = x.mean(dim=1, keepdim=True)
centered = x - avg  # 每行均值为零
totals = x.sum(dim=0)  # [3., 5., 7.]

print(x.amax(dim=1))    # [2., 5.]
print(x.argmax(dim=1))  # [2, 2]

print((x * col).shape)  # (2, 3)
print((x @ col).shape)  # (2,)
```

```python
import torch

pred = torch.tensor([[8.], [26.]])
target = torch.tensor([7., 24.])
wrong = pred - target  # (2, 2)，错配
residual = pred - target[:, None]
print(residual)  # [[1.], [2.]]

images = torch.ones(2, 3, 8, 8)
scale = torch.tensor([0.5, 0.8])
gain = scale[:, None, None, None]
scaled = images * gain  # 每张图一个系数
print(scaled.shape)  # (2, 3, 8, 8)
```

### 6. 自动求导

| 用法 | 功能 |
| --- | --- |
| `torch.tensor(v, requires_grad=True)` | 创建参与求导的浮点张量。 |
| `loss.backward()` | 反向求导，梯度累加到参数的 `.grad`。 |
| `w.grad = None` | 清空参数梯度，再计算下一轮损失。 |
| `with torch.no_grad():` | 暂停梯度记录，用于手动更新参数或推理。 |
| `x.detach()` | 得到与计算图断开的张量，仍与原张量共享数据。 |

```python
import torch

w = torch.tensor(
    2., requires_grad=True
)
loss = (w - 5).square()
loss.backward()
print(w.grad.item())  # -6.0

with torch.no_grad():
    w -= 0.1 * w.grad

w.grad = None  # 下一轮前清梯度
```

### 7. 数据与训练

| 用法 | 功能 |
| --- | --- |
| `TensorDataset(x, y)` | 按第 0 轴配对张量，样本数须一致。 |
| `DataLoader(data, batch_size=2)` | 每批取两条；末批可能较小。训练时常设 `shuffle=True`。 |
| `nn.Linear(in_dim, out_dim)` | 将最后一轴从 `in_dim` 变成 `out_dim`。 |
| `nn.Sequential(layer1, layer2)` | 按顺序调用各层；自定义模型可继承 `nn.Module` 并实现 `forward`。 |
| `torch.optim.AdamW(params, lr=...)` | 用参数列表和学习率创建优化器，`SGD` 同样接收这两项。 |
| `opt.zero_grad()` | 清空上一批的梯度。 |
| `opt.step()` | 根据本批的梯度更新参数。 |

```python
import torch
from torch import nn
from torch.utils.data import (
    DataLoader, TensorDataset,
)

x = torch.tensor([[1.], [2.]])
y = torch.tensor([[2.], [4.]])
data = TensorDataset(x, y)
loader = DataLoader(
    data, batch_size=2, shuffle=True
)

model = nn.Sequential(
    nn.Linear(1, 4),
    nn.ReLU(),
    nn.Linear(4, 1),
)
opt = torch.optim.AdamW(
    model.parameters(), lr=0.01
)
criterion = nn.MSELoss()

model.train()
for xb, yb in loader:
    opt.zero_grad()  # 清掉旧梯度
    pred = model(xb)  # (B, 1)
    loss = criterion(pred, yb)
    loss.backward()  # 计算梯度
    opt.step()      # 更新参数

```

### 8. 常用损失

| 用法 | 功能 |
| --- | --- |
| `nn.MSELoss()(pred, target)` | 回归；预测和浮点目标同形。 |
| `nn.CrossEntropyLoss()(logits, labels)` | 多类分类；常用形状为 `(B, K)` 的原始分数和 `(B,)` 的 `long` 类别编号，无需先做 `softmax`。 |
| `nn.BCEWithLogitsLoss()(logits, target)` | 二分类或多标签；原始分数和浮点目标同形，无需先做 `sigmoid`。 |

```python
import torch
from torch import nn

p = torch.tensor([8., 26.])
y = torch.tensor([7., 24.])
mse = nn.MSELoss()(p, y)
print(mse.item())  # 2.5

scores = torch.tensor([  # (2, 3)
    [3., 1., 0.],
    [0., 1., 4.],
])
labels = torch.tensor([0, 2])  # long
ce = nn.CrossEntropyLoss()
loss = ce(scores, labels)
print(round(loss.item(), 3))  # 0.118
print(scores.argmax(dim=1))  # [0, 2]

logits = torch.tensor([0., 0.])
labels = torch.tensor([0., 1.])  # 浮点
bce = nn.BCEWithLogitsLoss()
loss = bce(logits, labels)
print(round(loss.item(), 3))  # 0.693
```

### 9. 设备与推理

| 用法 | 功能 |
| --- | --- |
| `torch.cuda.is_available()` | 检查当前环境是否支持 CUDA。 |
| `model.to(device)`、`x.to(device)` | 把模型和输入移到同一设备。创建优化器前先迁移模型。 |
| `model.eval()` | 让 Dropout、BatchNorm 等层使用推理行为。 |
| `with torch.no_grad():` | 关闭梯度记录，可与 `eval()` 一起使用。 |
| `model.train()` | 恢复训练模式。 |

```python
import torch
from torch import nn

backend = "cpu"
if torch.cuda.is_available():
    backend = "cuda"
device = torch.device(backend)
model = nn.Dropout(p=0.5)
model = model.to(device)
x = torch.ones(1, 3).to(device)

model.eval()  # 关闭 Dropout
with torch.no_grad():  # 不记录梯度
    pred = model(x)

print(pred.tolist())  # [[1., 1., 1.]]
```

### 10. 权重存取

| 用法 | 功能 |
| --- | --- |
| `model.state_dict()` | 取得参数和持久化缓冲区。续训还要另存优化器状态和进度。 |
| `torch.save(state, path)` | 写入文件。 |
| `torch.load(path, weights_only=True)` | 读取权重文件，`map_location="cpu"` 将权重放到 CPU。 |
| `model.load_state_dict(state)` | 将权重加载到已创建的同结构模型。 |

```python
import torch
from torch import nn

model = nn.Linear(3, 1)
path = "linear.pt"
torch.save(model.state_dict(), path)

restored = nn.Linear(3, 1)  # 同结构
state = torch.load(
    path, map_location="cpu",
    weights_only=True,
)
restored.load_state_dict(state)
restored.eval()
```

### 11. 排错

| 用法 | 功能 |
| --- | --- |
| `t.shape`、`t.dtype`、`t.device` | 查看形状、类型和设备，先检查意外广播或设备不一致。 |
| `torch.isfinite(loss)` | 检查损失是否包含 `NaN` 或无穷值。 |
| `model.named_parameters()` | 按名称检查参数；`backward()` 后关注应有梯度的参数。 |

```python
# 放在训练循环中，MSE 前核对形状
print(pred.shape, yb.shape)
print(pred.dtype, yb.dtype)
print(pred.device, yb.device)
assert pred.shape == yb.shape

assert torch.isfinite(loss).item()  # 损失算出后

# 在 backward 后检查梯度
params = model.named_parameters()
for name, p in params:
    if not p.requires_grad:
        continue
    if p.grad is None:
        print("无梯度:", name)
```

### 12. 参考资料

1. PyTorch，[*API Reference*](https://docs.pytorch.org/docs/stable/index.html)。
2. PyTorch，[*Broadcasting semantics*](https://docs.pytorch.org/docs/stable/notes/broadcasting.html)。
3. PyTorch，[*Autograd mechanics*](https://docs.pytorch.org/docs/stable/notes/autograd.html)。
