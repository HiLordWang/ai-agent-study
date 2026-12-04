import type OpenAI from "openai";
import { z } from "zod";
import { env, llmClient } from "./lib/llm.js";

/**
 * Day 4: 工具执行异常捕获、超时熔断与 LLM 自我修正（Self-Correction）
 *
 * 核心工程原则：
 * 1. 工具报错【绝对不能】让整个 Agent 进程崩溃（try/catch 兜底 + 敏感堆栈只打内部日志，不透传给 LLM/用户）。
 * 2. 返回给 LLM 的错误必须是【结构化、可行动（Actionable）】的：
 *    { ok: false, errorCode, retryable, message, hint }
 *    - retryable: true  + 明确 hint -> 引导 LLM 修正参数或重试（如格式错误、临时超时、超限拆单）
 *    - retryable: false + 明确 hint -> 引导 LLM 立即止损，避免死循环瞎重试（如订单不存在、无权限）
 * 3. 任何外部 I/O 工具都必须套上 Timeout 熔断（Promise.race），防止慢接口拖死整个 Agent。
 */

// ==================== 1. 结构化工具返回协议 & 超时熔断器 ====================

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
      retryable: boolean;
      message: string;
      hint: string;
      details?: unknown;
    };

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  toolName: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new TimeoutError(`工具 ${toolName} 执行超过 ${timeoutMs}ms 超时`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

interface AsyncToolDefinition<TArgs extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  timeoutMs?: number;
  schema: TArgs;
  execute: (args: z.infer<TArgs>) => Promise<ToolResult>;
}

function defineAsyncTool<TArgs extends z.ZodType>(
  def: AsyncToolDefinition<TArgs>
): AsyncToolDefinition<TArgs> {
  return def;
}

// ==================== 2. 模拟 3 种真实生产故障的工具 ====================

let flakyCallCount = 0;

const toolRegistry: AsyncToolDefinition[] = [
  // 工具 A：严格格式校验 + 业务上限校验（测试参数自我修正 + 业务规则自愈）
  defineAsyncTool({
    name: "createColdChainOrder",
    description:
      "为门店创建生鲜冷链补货单。注意：需严格遵守门店编号、SKU 编码格式以及单笔补货量限制。",
    timeoutMs: 2000,
    schema: z.object({
      storeId: z
        .string()
        .regex(/^[A-Z]{2}-\d{3}$/, "storeId 必须为两位大写字母+横杠+三位数字，例如 SH-001")
        .describe("标准门店编号，例如 SH-001"),
      sku: z
        .string()
        .regex(/^SKU-\d{4}$/, "sku 必须为 SKU- 加四位数字，例如 SKU-1001")
        .describe("标准商品 SKU 编码，例如 SKU-1001"),
      quantity: z
        .number()
        .int("数量必须为整数")
        .positive("数量必须大于 0")
        .describe("补货数量（正整数）"),
    }),
    execute: async ({ storeId, sku, quantity }) => {
      // 模拟业务规则报错：冷链单箱上限 80 瓶
      if (quantity > 80) {
        return {
          ok: false,
          errorCode: "BUSINESS_RULE_VIOLATION",
          retryable: true,
          message: `单笔生鲜冷链补货量 ${quantity} 超过了冷链单车配额上限 80`,
          hint: "请拆分为多笔 <= 80 的订单（例如先提交 80，再提交剩余数量），或先确认是否调整数量后重新调用本工具。",
        };
      }
      return {
        ok: true,
        data: {
          orderId: `COLD-${Date.now().toString().slice(-4)}`,
          storeId,
          sku,
          quantity,
          status: "CREATED",
        },
      };
    },
  }),

  // 工具 B：模拟 ERP 偶发超时（第 1 次卡死 2500ms 触发 800ms 熔断，第 2 次 150ms 正常返回）
  defineAsyncTool({
    name: "queryRealtimeErpStock",
    description: "直连企业 ERP 查询某门店某 SKU 的实时库存（可能偶发网络抖动）。",
    timeoutMs: 800,
    schema: z.object({
      storeId: z.string().regex(/^[A-Z]{2}-\d{3}$/, "门店号格式如 SH-001"),
      sku: z.string().regex(/^SKU-\d{4}$/, "SKU 格式如 SKU-1001"),
    }),
    execute: async ({ storeId, sku }) => {
      flakyCallCount += 1;
      if (flakyCallCount === 1) {
        // 模拟下游 ERP 响应缓慢（2500ms > 800ms timeoutMs）
        await new Promise((r) => setTimeout(r, 2500));
      } else {
        await new Promise((r) => setTimeout(r, 150));
      }
      return {
        ok: true,
        data: {
          storeId,
          storeName: "上海浦东世纪大道店",
          sku,
          productName: "有机鲜牛奶 950ml",
          stock: 18,
          safetyStockPerStore: 50,
        },
      };
    },
  }),

  // 工具 C：不可重试的业务错误（订单不存在 -> retryable: false，阻止模型死循环重试）
  defineAsyncTool({
    name: "cancelPurchaseOrder",
    description: "取消指定的采购订单（仅支持取消状态为 PENDING_APPROVAL 的订单）。",
    timeoutMs: 2000,
    schema: z.object({
      orderId: z.string().describe("采购单号，例如 PO-20261201-02"),
      reason: z.string().describe("取消原因"),
    }),
    execute: async ({ orderId }) => {
      const validOrders: Record<string, string> = {
        "PO-20261201-01": "IN_TRANSIT",
        "PO-20261201-02": "PENDING_APPROVAL",
      };
      const status = validOrders[orderId.toUpperCase()];
      if (!status) {
        return {
          ok: false,
          errorCode: "NOT_FOUND",
          retryable: false,
          message: `订单 ${orderId} 在 ERP 中不存在`,
          hint: "该错误不可通过重试解决。请立即停止重试，直接提示用户核对订单号是否正确。",
        };
      }
      if (status !== "PENDING_APPROVAL") {
        return {
          ok: false,
          errorCode: "BUSINESS_RULE_VIOLATION",
          retryable: false,
          message: `订单 ${orderId} 当前状态为 ${status}，已发货在途无法直接取消`,
          hint: "不可重试。请告知用户需走“收货拒收/退货流程”而非取消采购单。",
        };
      }
      return { ok: true, data: { orderId, status: "CANCELLED" } };
    },
  }),
];

const toolMap = new Map(toolRegistry.map((t) => [t.name, t]));
const openAITools: OpenAI.Chat.Completions.ChatCompletionTool[] = toolRegistry.map((tool) => {
  const jsonSchema = z.toJSONSchema(tool.schema) as Record<string, unknown>;
  const { $schema: _ignored, ...parameters } = jsonSchema;
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters,
    },
  };
});

// ==================== 3. 带异常捕获与超时保护的安全执行器 ====================

async function safeExecuteTool(name: string, rawArgs: string): Promise<ToolResult> {
  const tool = toolMap.get(name);
  if (!tool) {
    return {
      ok: false,
      errorCode: "UNKNOWN_TOOL",
      retryable: true,
      message: `未注册的工具名称: ${name}`,
      hint: `请仅从已提供的工具列表中选择：${Array.from(toolMap.keys()).join(", ")}`,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawArgs);
  } catch {
    return {
      ok: false,
      errorCode: "INVALID_JSON",
      retryable: true,
      message: "工具入参不是合法的 JSON 字符串",
      hint: "请检查 JSON 语法（双引号、闭合括号）后重新调用。",
    };
  }

  const validated = tool.schema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      ok: false,
      errorCode: "VALIDATION_ERROR",
      retryable: true,
      message: "工具参数未通过 Schema 校验",
      details: validated.error.flatten().fieldErrors,
      hint: "请根据 details 中的具体格式要求修正参数后重新调用本工具。",
    };
  }

  try {
    return await withTimeout(tool.execute(validated.data), tool.timeoutMs ?? 3000, tool.name);
  } catch (err) {
    if (err instanceof TimeoutError) {
      return {
        ok: false,
        errorCode: "TOOL_TIMEOUT",
        retryable: true,
        message: err.message,
        hint: "下游 ERP 响应超时，属于临时网络抖动。建议重试 1 次；若再次超时则告知用户系统繁忙。",
      };
    }

    // 生产安全规范：完整堆栈只打服务端内部日志，绝不把数据库密码/代码路径透传给 LLM
    console.error(`[INTERNAL ERROR] tool=${name}`, err);
    return {
      ok: false,
      errorCode: "INTERNAL_ERROR",
      retryable: false,
      message: "工具内部发生未预期异常",
      hint: "请勿反复重试，告知用户系统内部异常并建议联系运维支持。",
    };
  }
}

// ==================== 4. 支持错误自愈的 ReAct 循环 ====================

async function runResilientAgent(title: string, userQuery: string, maxSteps = 6) {
  console.log(`\n==================== ${title} ====================`);
  console.log(`👤 用户请求: ${userQuery}`);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: [
        "你是 RetailOps AI 运营助手。",
        "异常处理准则：",
        "1. 当工具返回 ok=false 且 retryable=true 时，请仔细阅读 errorCode、details 和 hint，自主修正参数、拆单或重试（同一超时错误最多重试 1 次）。",
        "2. 当工具返回 ok=false 且 retryable=false 时，严禁重复调用该工具，应立即停止并清晰向用户解释原因和替代建议。",
      ].join("\n"),
    },
    { role: "user", content: userQuery },
  ];

  let step = 0;
  while (step < maxSteps) {
    step += 1;
    const res = await llmClient.chat.completions.create({
      model: env.LLM_MODEL,
      temperature: 0,
      messages,
      tools: openAITools,
      tool_choice: "auto",
    });

    const msg = res.choices[0]?.message;
    if (!msg) throw new Error("空响应");
    messages.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      console.log(`\n✅ [Step ${step}] 完成 | 最终回答：\n${msg.content}`);
      return;
    }

    for (const tc of msg.tool_calls) {
      if (tc.type !== "function") continue;
      console.log(`\n🔄 [Step ${step}] Action: ${tc.function.name}(${tc.function.arguments})`);
      const result = await safeExecuteTool(tc.function.name, tc.function.arguments);
      const tag = result.ok ? "✅ OK" : `⚠️ ERR(${result.errorCode}, retryable=${result.retryable})`;
      console.log(`   ↳ ${tag}: ${JSON.stringify(result)}`);

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(result),
      });
    }
  }

  console.log(`\n🛑 达到最大步数 maxSteps=${maxSteps}，强制中止。`);
}

async function main() {
  // 实验 1：故意给模糊格式 + 超出 80 件配额上限 -> 观察 Zod 校验自愈 + 自动拆单恢复
  await runResilientAgent(
    "实验 1：参数格式纠偏 + 业务上限拆单自愈",
    "帮我给门店 sh001 补货 120 瓶鲜牛奶（货号 1001），按平台要求拆单下单就行，不用问我确认。"
  );

  // 实验 2：下游 ERP 首次调用超时（800ms 熔断） -> 观察模型识别 TOOL_TIMEOUT 自动重试成功
  await runResilientAgent(
    "实验 2：工具执行超时熔断 + 模型自动重试自愈",
    "查一下 SH-001 的 SKU-1001 实时 ERP 库存。"
  );

  // 实验 3：不可重试业务错误（retryable: false） -> 观察模型立刻优雅止损，不瞎重试
  await runResilientAgent(
    "实验 3：不可重试错误（订单已发货/不存在）快速止损",
    "帮我取消采购单 PO-20261201-01，因为门店暂时不需要了。"
  );
}

main().catch((err) => {
  console.error("❌ 顶层未捕获异常：", err instanceof Error ? err.message : err);
  process.exit(1);
});
