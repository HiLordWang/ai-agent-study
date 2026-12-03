import type OpenAI from "openai";
import { z } from "zod";
import { env, llmClient } from "./lib/llm.js";

/**
 * Day 2: 原生 Function Calling（Tool Use）+ Zod 单一真相源
 *
 * 核心知识点：
 * 1. LLM 本身【不会】执行函数！它只是在 finish_reason="tool_calls" 时，
 *    返回一个结构化的“调用请求”（函数名 + JSON 字符串参数 + tool_call_id）。
 * 2. 用 Zod v4 的 z.toJSONSchema() 自动生成发给模型的 JSON Schema，
 *    并用同一个 Zod Schema 在本地校验模型返回的参数（Single Source of Truth）。
 * 3. 回传工具结果时，必须严格遵守消息序列：
 *    user -> assistant(含 tool_calls) -> tool(绑定对应 tool_call_id) -> assistant(最终回答)
 */

// ==================== 1. 用 Zod 定义工具入参 Schema ====================

const GetInventoryArgsSchema = z.object({
  sku: z.string().describe("商品 SKU 编码，例如 SKU-1001"),
  storeId: z
    .string()
    .optional()
    .describe("门店编号，例如 SH-001；不传则返回所有门店汇总库存"),
});

const GetOrderStatusArgsSchema = z.object({
  orderId: z.string().describe("采购单或调拨单编号，例如 PO-20261201-01"),
});

// ==================== 2. 本地 Mock 业务数据与工具实现 ====================

const MOCK_INVENTORY: Record<
  string,
  { name: string; safetyStockPerStore: number; stores: Record<string, number> }
> = {
  "SKU-1001": {
    name: "有机鲜牛奶 950ml",
    safetyStockPerStore: 50,
    stores: { "SH-001": 18, "SH-002": 64, "BJ-001": 45 },
  },
  "SKU-1002": {
    name: "澳洲谷饲牛肉卷 500g",
    safetyStockPerStore: 30,
    stores: { "SH-001": 42, "SH-002": 12 },
  },
};

const MOCK_ORDERS: Record<
  string,
  { sku: string; qty: number; status: string; eta: string; approver: string }
> = {
  "PO-20261201-01": {
    sku: "SKU-1001",
    qty: 100,
    status: "IN_TRANSIT",
    eta: "2026-12-02 06:30",
    approver: "张店长",
  },
  "PO-20261201-02": {
    sku: "SKU-1002",
    qty: 50,
    status: "PENDING_APPROVAL",
    eta: "待审批后排期",
    approver: "李区域经理",
  },
};

function getInventory(args: z.infer<typeof GetInventoryArgsSchema>) {
  const item = MOCK_INVENTORY[args.sku.toUpperCase()];
  if (!item) {
    return { found: false, message: `未找到商品 ${args.sku}` };
  }
  if (args.storeId) {
    const qty = item.stores[args.storeId.toUpperCase()];
    if (qty === undefined) {
      return { found: false, message: `门店 ${args.storeId} 无 ${args.sku} 库存记录` };
    }
    return {
      found: true,
      sku: args.sku.toUpperCase(),
      name: item.name,
      storeId: args.storeId.toUpperCase(),
      stock: qty,
      safetyStockPerStore: item.safetyStockPerStore,
      isLowStock: qty < item.safetyStockPerStore,
    };
  }
  const total = Object.values(item.stores).reduce((sum, n) => sum + n, 0);
  return {
    found: true,
    sku: args.sku.toUpperCase(),
    name: item.name,
    totalStock: total,
    safetyStockPerStore: item.safetyStockPerStore,
    byStore: item.stores,
  };
}

function getOrderStatus(args: z.infer<typeof GetOrderStatusArgsSchema>) {
  const order = MOCK_ORDERS[args.orderId.toUpperCase()];
  if (!order) {
    return { found: false, message: `未找到订单 ${args.orderId}` };
  }
  return { found: true, orderId: args.orderId.toUpperCase(), ...order };
}

// ==================== 3. 将 Zod Schema 转换为 OpenAI Tool 定义 ====================

function zodToToolParameters(schema: z.ZodType): Record<string, unknown> {
  // Zod v4 原生提供 z.toJSONSchema()，无需额外安装第三方转换包
  const jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>;
  // 去掉顶层 $schema 元字段，保持与各类 OpenAI 兼容端点最大兼容性
  const { $schema: _ignored, ...parameters } = jsonSchema;
  return parameters;
}

const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "getInventory",
      description:
        "查询零售商品的实时库存数量和安全库存线。当用户询问某商品/SKU还有多少库存、是否缺货时调用。",
      parameters: zodToToolParameters(GetInventoryArgsSchema),
    },
  },
  {
    type: "function",
    function: {
      name: "getOrderStatus",
      description:
        "查询采购单或调拨单的当前审批/物流状态与预计送达时间。当用户提供订单号询问进度时调用。",
      parameters: zodToToolParameters(GetOrderStatusArgsSchema),
    },
  },
];

// 本地工具执行分发器（带 Zod 运行时强校验）
function executeTool(name: string, rawArgsJson: string): unknown {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawArgsJson);
  } catch {
    return { error: `模型返回的参数不是合法 JSON: ${rawArgsJson}` };
  }

  if (name === "getInventory") {
    const check = GetInventoryArgsSchema.safeParse(parsedJson);
    if (!check.success) {
      return { error: "参数校验失败", details: check.error.flatten().fieldErrors };
    }
    return getInventory(check.data);
  }

  if (name === "getOrderStatus") {
    const check = GetOrderStatusArgsSchema.safeParse(parsedJson);
    if (!check.success) {
      return { error: "参数校验失败", details: check.error.flatten().fieldErrors };
    }
    return getOrderStatus(check.data);
  }

  return { error: `未知工具: ${name}` };
}

// ==================== 4. 单次 Function Calling 完整演示 ====================

async function runSingleTurnDemo(title: string, userQuestion: string) {
  console.log(`\n==================== ${title} ====================`);
  console.log(`👤 用户提问: ${userQuestion}`);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content:
        "你是 RetailOps AI 运营助手。遇到实时库存或订单状态查询时，必须调用工具获取真实数据，严禁编造数字。",
    },
    { role: "user", content: userQuestion },
  ];

  // 第 1 次请求：带上 tools 定义
  const firstResponse = await llmClient.chat.completions.create({
    model: env.LLM_MODEL,
    temperature: 0, // 工具调用场景优先 0，追求参数精准
    messages,
    tools,
    tool_choice: "auto", // 让模型自主决定是否需要调用工具
  });

  const firstChoice = firstResponse.choices[0];
  const assistantMsg = firstChoice?.message;

  console.log(`\n📡 [第 1 次响应] finish_reason = "${firstChoice?.finish_reason}"`);

  // 分支 A：模型认为不需要工具，直接回答
  if (!assistantMsg?.tool_calls || assistantMsg.tool_calls.length === 0) {
    console.log("💬 模型直接回答（未触发工具）：\n" + (assistantMsg?.content ?? ""));
    return;
  }

  // 分支 B：模型决定调用工具！
  // 关键规范：必须先把包含 tool_calls 的 assistant 消息原样放进上下文历史
  messages.push(assistantMsg);

  for (const toolCall of assistantMsg.tool_calls) {
    if (toolCall.type !== "function") continue;

    console.log(`\n🛠️  模型请求调用工具: ${toolCall.function.name}`);
    console.log(`   tool_call_id : ${toolCall.id}`);
    console.log(`   原始 JSON 入参: ${toolCall.function.arguments}`);

    // 本地执行 + Zod 校验
    const result = executeTool(toolCall.function.name, toolCall.function.arguments);
    console.log(`   本地执行结果  : ${JSON.stringify(result)}`);

    // 关键规范：把工具执行结果以 role="tool" 回传，并严格绑定 tool_call_id
    messages.push({
      role: "tool",
      tool_call_id: toolCall.id,
      content: JSON.stringify(result),
    });
  }

  // 第 2 次请求：把工具结果喂回模型，由模型组织最终自然语言回复
  const secondResponse = await llmClient.chat.completions.create({
    model: env.LLM_MODEL,
    temperature: 0.2,
    messages,
    tools,
  });

  const finalChoice = secondResponse.choices[0];
  console.log(`\n📡 [第 2 次响应] finish_reason = "${finalChoice?.finish_reason}"`);
  console.log("🤖 最终回答：\n" + (finalChoice?.message?.content ?? ""));
}

// ==================== 5. 主函数 ====================
async function main() {
  console.log("📋 自动生成的 JSON Schema 预览（getInventory）：");
  console.log(JSON.stringify(tools[0], null, 2));

  // 用例 1：需要查实时业务数据 -> 触发 getInventory
  await runSingleTurnDemo(
    "用例 1：触发工具调用（查询库存）",
    "帮我查一下上海浦东店（SH-001）的 SKU-1001 鲜牛奶还有多少库存，是否低于安全库存？"
  );

  // 用例 2：一次提问触发多个工具（并行 Tool Calls）
  await runSingleTurnDemo(
    "用例 2：并行触发多个工具（库存 + 订单）",
    "顺便帮我查一下 SKU-1001 在所有门店的总库存，以及补货单 PO-20261201-01 现在到哪了？"
  );

//   // 用例 3：不需要查实时数据 -> 模型自主跳过工具直接回答
//   await runSingleTurnDemo(
//     "用例 3：不触发工具（通用常识问答）",
//     "简单解释一下零售行业里“安全库存”是什么意思？"
//   );
    // 用例 4：工具调用失败 -> 模型会提示用户
    // await runSingleTurnDemo(
    //   "用例 4：工具调用失败（参数校验错误）",
    //   "帮我查一下 SKU-1001 在所有门店的总库存，以及补货单 PO-20261201-09 现在到哪了？"
    // );
    // 用例 5：一次提问触发多个工具（并行 Tool Calls）
    // await runSingleTurnDemo(
    //   "用例 5：并行触发多个工具（库存 + 订单）",
    //   "顺便帮我查一下 SKU-1001 在所有门店的总库存,是否低于安全库存？"
    // );
    // // 用例 6：一次提问触发多个工具（并行 Tool Calls）
    // await runSingleTurnDemo(
    //   "用例 6：并行触发多个工具（库存 + 订单）",
    //   "顺便帮我查一下 SKU-1001 在所有门店的总库存,门店是否又库存问题？"
    // );
}

main().catch((err) => {
  console.error("❌ 执行失败：", err instanceof Error ? err.message : err);
  process.exit(1);
});
