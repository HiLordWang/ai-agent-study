# Day 4 笔记：工具异常捕获、超时熔断与 LLM 自我修正

> **3 句话核心总结（面试/实战够用版）**：
> 1. **永不崩溃原则**：工具执行必须包裹 `try/catch` 与 `Promise.race` 超时熔断；原始错误堆栈只打服务端内部日志，严禁把数据库连接串或内网路径透传给 LLM/用户。
> 2. **面向 LLM 的可行动错误协议**：用统一结构 `{ ok: false, errorCode, retryable, message, hint }` 告诉模型“哪里错了”以及“该怎么修”——`retryable: true` 引导纠偏/拆单/重试，`retryable: false` 强制止损防死循环。
> 3. **两道防线 + 幂等意识**：Zod JSON Schema（`pattern`/`description`）是前置引导防线，运行时 `safeParse` 是兜底硬防线；涉及多笔写操作拆单时，生产后端必须配幂等键（Idempotency Key）防范部分失败导致的重复下单。

---

## 一、Actionable Error Contract（生产级工具返回协议）

```ts
type ToolResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      errorCode:
        | "UNKNOWN_TOOL"
        | "INVALID_JSON"
        | "VALIDATION_ERROR"
        | "TOOL_TIMEOUT"
        | "BUSINESS_RULE_VIOLATION"
        | "NOT_FOUND"
        | "INTERNAL_ERROR";
      retryable: boolean; // true=引导自愈重试；false=立即止损
      message: string;    // 简明错误事实
      hint: string;       // 给 LLM 的下一步行动指令
      details?: unknown;  // Zod 字段级校验错误明细
    };
```

---

## 二、Day 4 三组故障注入实测复盘

来自 `src/day4-error-recovery.ts` 实测结果：

| 实验场景 | 注入故障 | 模型自愈表现 | 工程要点 |
| :--- | :--- | :--- | :--- |
| **实验 1：格式纠偏 + 业务超限** | 模糊入参 `sh001`/`1001` + 数量 `120 > 80` | 靠 Schema 正则前置自动归一化为 `SH-001`/`SKU-1001`；收到 `BUSINESS_RULE_VIOLATION` 后自主拆为 `80 + 40` 两笔单成交 | 清晰 Schema 可直接消灭一半参数报错；拆单写操作需关注后端幂等性 |
| **实验 2：下游接口超时** | 模拟 ERP 首次卡死 2500ms（阈值 800ms） | `withTimeout` 在 800ms 精准熔断返回 `TOOL_TIMEOUT(retryable=true)`，模型自动重试 1 次成功 | 任何外部 I/O 必须带超时上限，且在 Prompt 限定同一超时最多重试 1 次 |
| **实验 3：不可重试业务错** | 取消已发货在途单 `PO-20261201-01` | 收到 `retryable=false` 后立刻停止调用工具，按 `hint` 引导用户走拒收/退货流程 | 明确标出 `retryable=false` 是防止 Agent 陷入死循环的关键 |

---

## 三、超时熔断器的标准 TS 写法要点
- 使用 `Promise.race([workPromise, timeoutPromise])` 实现超时控制；
- **必须**在 `finally` 中 `clearTimeout(timer)`，防止成功返回后残留未释放的定时器阻塞 Node.js 进程退出或造成内存泄漏。
