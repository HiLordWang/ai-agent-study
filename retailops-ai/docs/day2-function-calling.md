# Day 2 笔记：原生 Function Calling（Tool Use）与 Zod 单一真相源

> **3 句话核心总结（面试/实战够用版）**：
> 1. **执行权在本地**：LLM 永远不会直接执行函数，它只通过 `finish_reason: "tool_calls"` 返回“想调哪个函数 + JSON 参数 + `tool_call_id`”，本地执行后必须按 `assistant(tool_calls) → tool(tool_call_id)` 顺序回传。
> 2. **Zod 单一真相源**：用 Zod v4 的 `z.toJSONSchema()` 自动生成发给模型的 JSON Schema，并在执行本地函数前复用同一个 Zod Schema 做 `safeParse` 强校验，避免文档与代码漂移。
> 3. **工具返回值就是 Context Engineering**：返回值字段语义不清或缺失关键信息（如缺门店名、未区分单店/全店安全库存），会直接诱发模型脑补幻觉和业务误判。

---

## 一、Function Calling 完整通信协议链

一次标准的单轮工具调用包含 **2 次 LLM HTTP 请求**（并行多工具调用同样只需 2 次请求）：

```mermaid
sequenceDiagram
    participant App as 本地应用 (TS)
    participant LLM as 大模型 API
    participant Tool as 本地业务函数

    App->>LLM: 请求 1: messages([system, user]) + tools(JSON Schema)
    LLM-->>App: 响应 1: finish_reason="tool_calls", tool_calls=[{id, name, arguments}]
    App->>App: 将 assistant(tool_calls) 原样 push 进 messages
    App->>Tool: JSON.parse + Zod safeParse 校验后执行
    Tool-->>App: 返回业务数据 JSON
    App->>App: push { role: "tool", tool_call_id: id, content: JSON.stringify(result) }
    App->>LLM: 请求 2: 携带完整 messages + tools
    LLM-->>App: 响应 2: finish_reason="stop", 最终自然语言回答
```

### 避坑要点
- **必须原样保留 `assistant` 的 `tool_calls` 消息**：如果直接只 push `role: "tool"` 而漏掉上一条 `assistant` 消息，API 会直接返回 `400 Bad Request`。
- **支持并行调用（Parallel Tool Calls）**：单次 `assistant` 响应中 `tool_calls` 是数组，模型可以一次请求调用多个工具（如同时查库存 + 查订单），本地必须为**每一个 `tool_call.id`** 分别回传一条 `role: "tool"` 消息。
- **温度参数**：工具调用阶段优先设置 `temperature: 0`，追求参数抽取精准。

---

## 二、Zod 单一真相源模式（TS 工程最佳实践）

```ts
// 1. 定义 Schema（带 .describe() 给模型看）
const GetInventoryArgsSchema = z.object({
  sku: z.string().describe("商品 SKU 编码，例如 SKU-1001"),
  storeId: z.string().optional().describe("门店编号，不传则返回汇总"),
});

// 2. 转成发给 LLM 的 JSON Schema（Zod v4 原生支持，去掉顶层 $schema 提升兼容性）
const { $schema: _, ...parameters } = z.toJSONSchema(GetInventoryArgsSchema);

// 3. 运行时校验 LLM 生成的参数
const parsed = GetInventoryArgsSchema.safeParse(JSON.parse(rawArgs));
```

---

## 三、现场捕获的 2 个真实 Bad Case（重要复盘）

在 `day2-function-calling.ts` 用例 2 的实测中，我们抓到了两个典型的企业落地隐患：

| Bad Case 现象 | 根因分析 | 工程修复方案 |
| :--- | :--- | :--- |
| **凭空编造门店名**：模型把 `SH-001 / BJ-001` 脑补成了“上海旗舰店 / 北京朝阳店” | 工具返回值只有门店编号 `{"SH-001": 18}`，没有返回真实门店名称 | 在工具返回体中显式附带 `storeName` 字段，并在 System Prompt 严禁推测未返回的名称 |
| **安全库存误判**：总库存 `127 > 50`，模型宣称“库存充足”，忽略 `SH-001` 仅剩 18 瓶已告急 | 字段名 `safetyStock: 50` 语义模糊，未标明是**单店**安全库存线 | 字段改名为自解释的 `safetyStockPerStore`，并在各门店明细里直接计算好 `isLowStock: boolean` |

> **核心启示**：不要把业务计算逻辑和模糊字段全丢给大模型猜——**确定性逻辑（如对比单店安全库存、拼装真实名称）由代码算清楚再喂给模型**，这才是企业级 Agent 稳定性的底座。
