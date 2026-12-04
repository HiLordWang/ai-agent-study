# Day 5 笔记：Structured Outputs（结构化输出）与双重防线

> **3 句话核心总结（面试/实战够用版）**：
> 1. **为什么需要结构化输出**：在工单抽取、Supervisor 意图路由、LLM-as-a-Judge 评测中，下游程序需要可直接入库/调接口的强类型 JSON，而不是靠正则硬抠 Markdown 文本。
> 2. **`json_object` vs `json_schema`**：`json_object` 只保证是合法 JSON 语法，字段名和类型仍可能跑偏；`json_schema (strict: true)` 会在解码层按语法树约束采样，保证严格贴合 Schema（注意：`strict: true` 要求必填字段完整，缺失值用 `nullable` 代替 `optional`）。
> 3. **永远不要裸写 `JSON.parse() as MyType`**：必须配合 Zod `.strict().safeParse()` 做运行时硬校验，拦住非法枚举、负数越界和多余注入字段，并在失败时把报错喂回模型触发自动修复重试。

---

## 一、三代结构化提取方案对比

| 方案 | 原理 | 可靠性 | 适用场景 |
| :--- | :--- | :---: | :--- |
| **1. Prompt 祈祷法** | “请只输出 JSON，不要带 ```json” | 低（容易夹带解释文本或漏引号） | 已淘汰，切勿用于生产 |
| **2. JSON Mode** (`type: "json_object"`) | 保证输出一定能 `JSON.parse`，但不保证字段结构 | 中（可能漏字段、拼错 key、编造枚举） | 兼容不支持 `json_schema` 的老模型，必须配 Zod + 重试 |
| **3. Structured Outputs** (`type: "json_schema"`) | 解码层受限采样（Constrained Decoding），强绑定 JSON Schema | **极高** | 生产首选（表单抽取、路由决策、结构化打分） |

---

## 二、生产级 `generateStructured<T>` 范式

```
非结构化文本 -> LLM (response_format: json_schema, temperature: 0)
           -> JSON.parse()
           -> Zod .strict().safeParse()
                ├── 成功 -> 返回编译期+运行期双重类型安全的 TS 对象
                └── 失败 -> 把 Zod error.flatten() 喂回 LLM 自动修复重试 (maxRepairAttempts=1)
```

### 容易踩的 3 个坑
1. **用 `nullable()` 明确“原文没提就填 null”**：比直接用 `optional()` 更能防止模型为了凑字段而编造手机号、日期或 SKU。
2. **善用 `.strict()` 防止多余字段注入**：防止 Prompt 注入诱导模型在 JSON 里偷偷塞入 `isAdmin: true` 或 `approved: true` 等未定义字段。
3. **Structured Outputs vs Function Calling 怎么选？**
   - 需要模型**决定是否调外部动作/传参** → 用 **Function Calling（Tools）**；
   - 需要模型**把一段文本整理成固定格式数据返回给程序** → 用 **Structured Outputs（`response_format`）**。

---

## 三、🔥 实测现场捕获的 2 个“校验全绿、业务翻车”经典 Bad Case（周末练习）

运行 `pnpm day5` 后，你会发现实验 1 和实验 2 都通过了 `json_schema (strict: true)` 和 Zod 校验，但业务语义出现了 **2 个致命 Bug**——这正是面试官最爱问的 **“Schema 校验通过了，为什么上线还是出事故？”**：

| Bad Case | 实测现象 | 根因分析 | 周末修复思路 |
| :--- | :--- | :--- | :--- |
| **1. 补货量重复计数** | 实验 1 把 `SKU-1001` 拆成临期/破损 2 条，**每条都填了 `restockQty: 40`**，下游一求和变成补货 80 瓶！ | **Schema 建模缺陷**：把“按 SKU 汇总的补货动作”塞进了“按问题类型拆分的明细行”里 | 将 `items` 拆成 `incidents[]`（只记问题与受损量）和 `restockRequests[]`（按 SKU 去重记补货量） |
| **2. 凑数组造假 SKU** | 实验 2 是“收银机卡纸”，模型却在 `items` 里编造了一条 `sku: "SKU-0000", issue: "TEMPERATURE_ALERT"` | Prompt/Schema 描述中写了示例 `"SKU-0000"`，且受限解码倾向填满数组而非输出空数组 `[]` | 用业务分流（或 Zod `discriminatedUnion` 让 `EQUIPMENT_REPAIR` 根本没有 `items` 字段）+ Prompt 补充空数组 Few-shot 反例 |

> **核心结论**：`Structured Outputs + Zod` 只保**语法和类型下限**，不保**业务语义正确**；消除这类隐蔽 Bug 靠的是 **合理的领域建模（Schema 设计）+ Few-shot + Phase 4 的自动化 Eval**！

