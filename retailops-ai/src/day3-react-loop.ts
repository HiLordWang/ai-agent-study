import type OpenAI from "openai";
import { z } from "zod";
import { env, llmClient } from "./lib/llm.js";

/**
 * Day 3: 手写完整的 ReAct `while` 循环（无框架 Multi-Step Agent）
 *
 * 核心知识点：
 * 1. Day 2 只能做“1 次工具调用 + 1 次回答”；真实业务往往需要“查列表 -> 逐个查在途 -> 查规则 -> 生成草稿”多步推理。
 * 2. ReAct 循环本质：while (step < maxSteps) { 调 LLM -> 若无 tool_calls 则返回最终答案 -> 否则执行所有工具并回传 Observation -> 继续下一轮 }
 * 3. 安全护栏（Guardrail）：必须设置 maxSteps 防止模型死循环或失控烧 Token，并累计每一轮的 Token 消耗。
 * 4. 顺手落实 Day 2 复盘的 Context Engineering 改进：工具返回值带真实 storeName、明确 safetyStockPerStore、由确定性代码算好 isLowStock。
 */

// ==================== 1. 通用工具注册表抽象（Type-Safe Tool Registry） ====================

interface ToolDefinition<TArgs extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: TArgs;
  execute: (args: z.infer<TArgs>) => unknown;
}

function defineTool<TArgs extends z.ZodType>(
  def: ToolDefinition<TArgs>
): ToolDefinition<TArgs> {
  return def;
}

function toOpenAITools(registry: ToolDefinition[]): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return registry.map((tool) => {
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
}

// ==================== 2. 零售多步业务 Mock 数据与 4 个链式工具 ====================

const STORES: Record<string, string> = {
  "SH-001": "上海浦东世纪大道店",
  "SH-002": "上海徐汇美罗城店",
};

interface InventoryRecord {
  sku: string;
  name: string;
  category: "fresh" | "grocery";
  storeId: string;
  stock: number;
  safetyStockPerStore: number;
}

const INVENTORY_DB: InventoryRecord[] = [
  {
    sku: "SKU-1001",
    name: "有机鲜牛奶 950ml",
    category: "fresh",
    storeId: "SH-001",
    stock: 18,
    safetyStockPerStore: 50,
  },
  {
    sku: "SKU-1002",
    name: "澳洲谷饲牛肉卷 500g",
    category: "fresh",
    storeId: "SH-001",
    stock: 42,
    safetyStockPerStore: 30,
  },
  {
    sku: "SKU-1003",
    name: "低温手工酸奶 400g",
    category: "fresh",
    storeId: "SH-001",
    stock: 8,
    safetyStockPerStore: 30,
  },
];

const PENDING_ORDERS_DB = [
  {
    orderId: "PO-20261201-01",
    sku: "SKU-1001",
    storeId: "SH-001",
    qty: 100,
    status: "IN_TRANSIT",
    eta: "2026-12-04 06:30",
  },
];

const REPLENISHMENT_RULES = {
  fresh: {
    category: "fresh",
    categoryName: "生鲜低温品",
    targetMultiplier: 1.5,
    formula: "建议补货量 = ceil(单店安全库存 × 1.5) - 当前库存",
    approvalThresholdQty: 50,
    approverUnderThreshold: "门店店长",
    approverOverThreshold: "区域运营经理",
    duplicatePolicy: "若该门店该 SKU 已有在途(IN_TRANSIT)或待审批(PENDING_APPROVAL)补货单，禁止重复下单。",
  },
  grocery: {
    category: "grocery",
    categoryName: "常温日配品",
    targetMultiplier: 2.0,
    formula: "建议补货量 = ceil(单店安全库存 × 2.0) - 当前库存",
    approvalThresholdQty: 200,
    approverUnderThreshold: "门店店长",
    approverOverThreshold: "区域运营经理",
    duplicatePolicy: "若该门店该 SKU 已有在途或待审批补货单，禁止重复下单。",
  },
} as const;

let draftCounter = 1;

const toolRegistry: ToolDefinition[] = [
  defineTool({
    name: "listLowStockItems",
    description:
      "查询指定门店当前低于单店安全库存线的所有商品列表（返回真实门店名、SKU、品类、当前库存与单店安全库存）。",
    schema: z.object({
      storeId: z.string().describe("门店编号，例如 SH-001"),
    }),
    execute: ({ storeId }) => {
      const normalized = storeId.toUpperCase();
      const storeName = STORES[normalized];
      if (!storeName) {
        return { found: false, message: `未知门店编号 ${storeId}` };
      }
      const lowItems = INVENTORY_DB.filter(
        (item) => item.storeId === normalized && item.stock < item.safetyStockPerStore
      ).map((item) => ({
        ...item,
        shortageToSafety: item.safetyStockPerStore - item.stock,
        isLowStock: true,
      }));
      return {
        found: true,
        storeId: normalized,
        storeName,
        lowStockCount: lowItems.length,
        items: lowItems,
      };
    },
  }),

  defineTool({
    name: "getPendingOrdersBySku",
    description:
      "查询指定门店的某个 SKU 是否已有在途（IN_TRANSIT）或待审批（PENDING_APPROVAL）的补货单，用于防止重复补货。",
    schema: z.object({
      storeId: z.string().describe("门店编号，例如 SH-001"),
      sku: z.string().describe("商品 SKU 编码，例如 SKU-1001"),
    }),
    execute: ({ storeId, sku }) => {
      const matched = PENDING_ORDERS_DB.filter(
        (o) => o.storeId === storeId.toUpperCase() && o.sku === sku.toUpperCase()
      );
      return {
        storeId: storeId.toUpperCase(),
        sku: sku.toUpperCase(),
        hasPendingOrder: matched.length > 0,
        orders: matched,
      };
    },
  }),

  defineTool({
    name: "getReplenishmentRule",
    description: "查询指定商品品类（fresh 生鲜 / grocery 常温）的补货量计算公式、审批人和防重单规则。",
    schema: z.object({
      category: z.enum(["fresh", "grocery"]).describe("商品品类：fresh 或 grocery"),
    }),
    execute: ({ category }) => REPLENISHMENT_RULES[category],
  }),

  defineTool({
    name: "createReplenishmentDraft",
    description:
      "为确实需要补货（低库存且无在途单）的商品创建补货申请草稿，返回草稿单号与审批人。",
    schema: z.object({
      storeId: z.string().describe("门店编号，例如 SH-001"),
      sku: z.string().describe("商品 SKU 编码"),
      quantity: z.number().int().positive().describe("建议补货数量（正整数）"),
      reason: z.string().describe("补货原因说明，需包含库存与规则依据"),
    }),
    execute: ({ storeId, sku, quantity, reason }) => {
      const normalizedStore = storeId.toUpperCase();
      const normalizedSku = sku.toUpperCase();
      const item = INVENTORY_DB.find(
        (i) => i.storeId === normalizedStore && i.sku === normalizedSku
      );
      const category = item?.category ?? "fresh";
      const rule = REPLENISHMENT_RULES[category];
      const approver =
        quantity > rule.approvalThresholdQty
          ? rule.approverOverThreshold
          : rule.approverUnderThreshold;

      const draftId = `DRAFT-20261203-${String(draftCounter++).padStart(2, "0")}`;
      return {
        created: true,
        draftId,
        storeId: normalizedStore,
        storeName: STORES[normalizedStore] ?? normalizedStore,
        sku: normalizedSku,
        productName: item?.name ?? normalizedSku,
        quantity,
        requiredApprover: approver,
        status: "DRAFT_PENDING_CONFIRMATION",
        reason,
      };
    },
  }),
];

const toolMap = new Map(toolRegistry.map((t) => [t.name, t]));
const openAITools = toOpenAITools(toolRegistry);

function executeRegisteredTool(name: string, rawArgs: string): unknown {
  const tool = toolMap.get(name);
  if (!tool) {
    return { error: `未知工具: ${name}` };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawArgs);
  } catch {
    return { error: `工具参数不是合法 JSON: ${rawArgs}` };
  }
  const validated = tool.schema.safeParse(parsedJson);
  if (!validated.success) {
    return { error: "参数校验失败", details: validated.error.flatten().fieldErrors };
  }
  return tool.execute(validated.data);
}

// ==================== 3. 核心 ReAct Agent 循环引擎 ====================

interface AgentRunResult {
  answer: string;
  stepsUsed: number;
  stoppedByMaxSteps: boolean;
  totalTokens: { prompt: number; completion: number; total: number };
}

async function runReActAgent(
  userQuery: string,
  options: { maxSteps?: number } = {}
): Promise<AgentRunResult> {
  const maxSteps = options.maxSteps ?? 6;
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: [
        "你是 RetailOps AI 零售运营智能体，负责门店巡检与补货合规协助。",
        "工作原则：",
        "1. 严禁编造任何门店名称、库存数字、订单号或审批规则，一切必须以工具返回的数据为准。",
        "2. 执行复杂任务时，按逻辑分步调用工具收集完整信息后再做决策。",
        "3. 遵守补货防重单规则：已有在途或待审批订单的商品不要重复建草稿。",
      ].join("\n"),
    },
    { role: "user", content: userQuery },
  ];

  const totalTokens = { prompt: 0, completion: 0, total: 0 };
  let step = 0;

  while (step < maxSteps) {
    step += 1;
    console.log(`\n🔄 [Step ${step}/${maxSteps}] 调用 LLM 决策中...`);

    const response = await llmClient.chat.completions.create({
      model: env.LLM_MODEL,
      temperature: 0,
      messages,
      tools: openAITools,
      tool_choice: "auto",
    });

    if (response.usage) {
      totalTokens.prompt += response.usage.prompt_tokens;
      totalTokens.completion += response.usage.completion_tokens;
      totalTokens.total += response.usage.total_tokens;
    }

    const choice = response.choices[0];
    const assistantMsg = choice?.message;
    console.log(
      `   ↳ finish_reason="${choice?.finish_reason}", 本轮 tokens=${response.usage?.total_tokens ?? "N/A"}`
    );

    if (!assistantMsg) {
      throw new Error("模型返回了空消息");
    }

    // 把模型输出（无论是否带 tool_calls）放进历史上下文
    messages.push(assistantMsg);

    // 终止条件：模型不再请求工具，给出最终回答
    if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
      return {
        answer: assistantMsg.content ?? "",
        stepsUsed: step,
        stoppedByMaxSteps: false,
        totalTokens,
      };
    }

    // Act + Observe：依次执行本轮请求的所有工具，并将结果回传上下文
    for (const toolCall of assistantMsg.tool_calls) {
      if (toolCall.type !== "function") continue;
      console.log(`   🛠️  Action: ${toolCall.function.name}(${toolCall.function.arguments})`);

      const observation = executeRegisteredTool(
        toolCall.function.name,
        toolCall.function.arguments
      );
      const obsStr = JSON.stringify(observation);
      console.log(`   👁️  Observation: ${obsStr}`);

      messages.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: obsStr,
      });
    }
  }

  // 安全熔断：触发 maxSteps 上限
  console.log(`\n🛑 触发安全护栏：已达最大步数上限 maxSteps=${maxSteps}，强制中止循环！`);
  return {
    answer: `⚠️ 任务未在最大步数（${maxSteps} 步）内完成，已安全中止以防止死循环与超额 Token 消耗。请拆分任务或适当调高 maxSteps。`,
    stepsUsed: step,
    stoppedByMaxSteps: true,
    totalTokens,
  };
}

// ==================== 4. 运行 2 个核心实验 ====================

async function main() {
  const complexQuery =
    "请巡检上海浦东店（SH-001）有哪些低库存商品，核查它们是否已有在途补货单，结合对应品类的补货规则，只为确实需要补货的商品生成补货申请草稿，最后给我一份清晰的巡检汇报。";

  console.log("==================== 实验 1：正常多步 ReAct 自主决策 ====================");
  console.log(`👤 任务: ${complexQuery}`);
  const start = Date.now();
  const res1 = await runReActAgent(complexQuery, { maxSteps: 6 });

  console.log("\n🤖 最终巡检汇报：\n" + res1.answer);
  console.log("\n--- 运行汇总 ---");
  console.log(`总步数: ${res1.stepsUsed} | 触发熔断: ${res1.stoppedByMaxSteps} | 总耗时: ${Date.now() - start} ms`);
  console.log(
    `累计 Token: prompt=${res1.totalTokens.prompt}, completion=${res1.totalTokens.completion}, total=${res1.totalTokens.total}`
  );

  console.log("\n==================== 实验 2：验证 maxSteps 防死循环熔断 ====================");
  const res2 = await runReActAgent(complexQuery, { maxSteps: 1 });
  console.log("🤖 熔断返回：\n" + res2.answer);
  console.log(
    `总步数: ${res2.stepsUsed} | 触发熔断: ${res2.stoppedByMaxSteps} | 累计 Token: ${res2.totalTokens.total}`
  );
}

main().catch((err) => {
  console.error("❌ 执行失败：", err instanceof Error ? err.message : err);
  process.exit(1);
});
