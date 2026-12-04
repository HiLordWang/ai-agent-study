# Day 3 笔记：无框架手写 ReAct `while` 循环与成本/延迟真相

> **3 句话核心总结（面试/实战够用版）**：
> 1. **ReAct 的本质极简**：就是一个 `while (step < maxSteps)` 循环——不断把 `assistant(tool_calls)` 和本地执行得到的 `tool(observation)` 拼进 `messages` 再发给 LLM，直到 `tool_calls` 为空（`finish_reason: "stop"`）才退出。
> 2. **`maxSteps` 是必装安全阀**：没有步数上限和 Token 统计的 Agent 上线必出事故（死循环空转、刷爆账单），任何循环体都必须带硬熔断。
> 3. **多步 Agent 的成本呈 $O(N^2)$ 增长**：因为 LLM API 无状态，每多走 1 步都要重发全部历史上下文与 Tool Schema；优化工具粒度（如单查改批量查）往往比换模型更省钱、更快。

---

## 一、ReAct 核心状态流转图

```mermaid
flowchart TD
    A["User Query + System Prompt"] --> B["while step < maxSteps"]
    B --> C["调用 LLM (messages + tools)"]
    C --> D{"返回 tool_calls?"}
    D -- "否 (finish_reason=stop)" --> E["返回最终回答 & 累计 Token"]
    D -- "是 (finish_reason=tool_calls)" --> F["push assistant(tool_calls)"]
    F --> G["本地执行所有工具 (Zod 校验)"]
    G --> H["push tool(tool_call_id, observation)"]
    H --> I{"step < maxSteps?"}
    I -- "是" --> B
    I -- "否" --> J["🛑 触发安全熔断，优雅中止"]
```

### 工程抽象：类型安全的 Tool Registry
在 `src/day3-react-loop.ts` 中通过 `defineTool({ name, description, schema, execute })` 将**工具元信息、Zod 校验与执行逻辑收口在一处**，新增工具只需往注册表里加一个对象，不再手写冗长的 `if/else` 分发。

---

## 二、Day 3 实测数据与企业级洞见

实测任务：**上海浦东店（SH-001）低库存巡检 → 查在途单 → 查补货规则 → 防重单生成补货草稿**。

| 步骤 | 动作 (Action) | 本轮 Tokens | 业务结果 |
| :--- | :--- | :---: | :--- |
| Step 1 | `listLowStockItems("SH-001")` | 935 | 查出 `SKU-1001`(18<50)、`SKU-1003`(8<30)，带回真实店名（零幻觉） |
| Step 2 | `getPendingOrdersBySku("SH-001", "SKU-1001")` | 1,209 | 发现已有在途单 `PO-20261201-01`（100件） |
| Step 3 | `getPendingOrdersBySku("SH-001", "SKU-1003")` | 1,371 | 确认无在途单 |
| Step 4 | `getReplenishmentRule("fresh")` | 1,444 | 获取生鲜公式 `ceil(安全库存×1.5)-库存` 与审批线 50 |
| Step 5 | `createReplenishmentDraft("SH-001", "SKU-1003", 37)` | 1,872 | 遵守防重单规则跳过 SKU-1001，精准算出 37 件并生成草稿 |
| Step 6 | `finish_reason: "stop"` | 2,651 | 输出结构化巡检汇报 |
| **合计** | **6 步完成 / 耗时 29.5 秒** | **累计 9,482** | **Prompt 占 8,231，Completion 占 1,251** |

### 面试必答的 2 个优化思路
1. **为什么单轮 Token 从 935 飙到 2651？**
   - 每一轮都把之前全部历史消息重新当 Prompt 发了一遍（累计呈等差数列求和，即 $O(N^2)$）。
   - **解法**：第 2 周引入 **Context Engineering**（裁剪工具返回的大 JSON、历史摘要压缩）+ 善用云厂商的 **Prompt Caching**（固定前缀缓存命中可省 50%–90% 输入费用）。
2. **为什么 2 个低库存商品花了 29.5 秒？**
   - 模型在 Step 2–4 选择了串行单查，产生 6 次串行 HTTP 往返。
   - **解法（工具粒度设计）**：把 `getPendingOrdersBySku(sku)` 升级为批量工具 `getPendingOrdersBySkus(skus[])`，或让 `listLowStockItems` 直接附带在途状态，可将 6 步压到 **3 步**，延迟和 Token 直接减半。
