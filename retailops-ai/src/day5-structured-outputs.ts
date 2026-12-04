import type OpenAI from "openai";
import { z } from "zod";
import { env, llmClient } from "./lib/llm.js";

/**
 * Day 5: Structured Outputs（结构化输出）+ Zod 非法字段拦截 + 自动修复重试
 *
 * 核心工程知识点：
 * 1. 业务流里很多环节（工单抽取、意图路由、LLM-as-a-Judge 评测）不需要自然语言，
 *    而是需要强类型 JSON 对象直接喂给数据库或下游 API。
 * 2. 区分两种模式：
 *    - JSON Mode (type: "json_object"): 只保证语法是合法 JSON，不保证字段名和类型对；
 *    - Structured Outputs (type: "json_schema", strict: true): 约束采样词表，强制贴合 Schema。
 * 3. 双重保险（Defense in Depth）：
 *    永远不要直接 JSON.parse as MyType！必须过一遍 Zod .strict().safeParse()，
 *    拦住非法枚举、越界数值、额外注入字段；万一校验失败，自动触发 1 次带错误明细的修复重试。
 */

// ==================== 1. 定义企业级“零售门店工单”强类型 Schema ====================

const TicketItemSchema = z
  .object({
    sku: z
      .string()
      .regex(/^SKU-\d{4}$/, "SKU 格式必须为 SKU-0000")
      .describe("商品 SKU 编码，例如 SKU-1001"),
    issue: z
      .enum(["NEAR_EXPIRY", "DAMAGED_PACKAGING", "OUT_OF_STOCK", "TEMPERATURE_ALERT"])
      .describe("具体商品问题类型"),
    affectedQty: z.number().int().nonnegative().describe("受影响商品数量"),
    restockQty: z.number().int().nonnegative().describe("建议补货数量（无需补货填 0）"),
  })
  .strict();

const RetailTicketSchema = z
  .object({
    ticketType: z
      .enum(["INVENTORY_INCIDENT", "COLD_CHAIN_ALERT", "EQUIPMENT_REPAIR", "GENERAL_INQUIRY"])
      .describe("工单大类"),
    priority: z.enum(["P0", "P1", "P2"]).describe("P0=食安/冷链紧急，P1=影响营业，P2=常规"),
    storeId: z
      .string()
      .regex(/^[A-Z]{2}-\d{3}$/, "门店号格式必须为 XX-000")
      .describe("门店编号，例如 SH-001"),
    requiresManagerApproval: z
      .boolean()
      .describe("是否需要店长审批（涉及下架销毁或补货时为 true）"),
    contactPhone: z
      .string()
      .regex(/^1\d{10}$/, "手机号必须为 11 位数字")
      .nullable()
      .describe("原文明确提供的 11 位联系电话；原文未提供则必须填 null，严禁编造"),
    items: z
      .array(TicketItemSchema)
      .describe("涉及的商品明细列表；若为设备报修等非商品工单则返回空数组 []"),
    summary: z.string().min(5).max(120).describe("50字以内的清晰工单摘要"),
  })
  .strict(); // .strict() 会明确禁止模型凭空多吐出 Schema 之外的未知字段！

type RetailTicket = z.infer<typeof RetailTicketSchema>;

// ==================== 2. 通用强类型结构化抽取函数（含自动修复重试） ====================

function buildOpenAIJsonSchema(name: string, schema: z.ZodType) {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>;
  const { $schema: _ignored, ...jsonSchema } = raw;
  return {
    type: "json_schema" as const,
    json_schema: {
      name,
      strict: true,
      schema: jsonSchema,
    },
  };
}

async function generateStructured<T extends z.ZodType>(params: {
  schemaName: string;
  schema: T;
  systemPrompt: string;
  userInput: string;
  maxRepairAttempts?: number;
}): Promise<{ data: z.infer<T>; attempts: number; rawJson: string }> {
  const maxRepairAttempts = params.maxRepairAttempts ?? 1;
  const responseFormat = buildOpenAIJsonSchema(params.schemaName, params.schema);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: params.systemPrompt },
    { role: "user", content: params.userInput },
  ];

  let lastError = "";
  for (let attempt = 1; attempt <= maxRepairAttempts + 1; attempt++) {
    const res = await llmClient.chat.completions.create({
      model: env.LLM_MODEL,
      temperature: 0,
      messages,
      response_format: responseFormat,
    });

    const content = res.choices[0]?.message?.content ?? "";
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch {
      lastError = "输出不是合法 JSON";
      messages.push({ role: "assistant", content });
      messages.push({
        role: "user",
        content: `你的上一次输出不是合法 JSON，请严格只输出符合 Schema 的纯 JSON。`,
      });
      continue;
    }

    const check = params.schema.safeParse(parsedJson);
    if (check.success) {
      return { data: check.data, attempts: attempt, rawJson: content };
    }

    lastError = JSON.stringify(check.error.flatten());
    console.warn(`⚠️ 第 ${attempt} 次校验未通过，触发自动修复重试:`, lastError);
    messages.push({ role: "assistant", content });
    messages.push({
      role: "user",
      content: `你输出的 JSON 未通过严格 Schema 校验，错误如下：${lastError}。请修正并重新输出纯 JSON。`,
    });
  }

  throw new Error(`结构化抽取超过最大重试次数，最后错误: ${lastError}`);
}

// ==================== 3. 运行 3 组核心实验 ====================

const SYSTEM_PROMPT = [
  "你是 RetailOps AI 门店工单结构化抽取引擎。",
  "将店员发来的口语化语音转文字/聊天记录，精准抽取为标准 JSON 工单。",
  "规则：",
  "1. 严格遵守字段枚举与正则格式（门店号 XX-000，SKU 编码 SKU-0000）。",
  "2. 原文未提及的联系方式必须填 null，严禁编造任何手机号或 SKU。",
].join("\n");

async function main() {
  // 实验 1：复杂口语化生鲜/冷链混合工单抽取
  console.log("==================== 实验 1：复杂口语消息 -> 标准工单对象 ====================");
  const messyMsg1 =
    "紧急！上海浦东店 SH-001 刚才冷柜温度报警了，SKU-1001 鲜牛奶有 12 瓶快到期了，还有 3 瓶包装破损，麻烦尽快安排店长处理下架并补货 40 瓶，联系我手机 13800138000！";
  console.log(`📝 原始消息: ${messyMsg1}`);

  const result1 = await generateStructured({
    schemaName: "retail_ticket",
    schema: RetailTicketSchema,
    systemPrompt: SYSTEM_PROMPT,
    userInput: messyMsg1,
  });
  // 注意：这里的 ticket 具备完整的 TypeScript 编译期 + 运行时双重类型安全
  const ticket1: RetailTicket = result1.data;
  console.log(`✅ 校验通过（尝试次数: ${result1.attempts}）：`);
  console.log(JSON.stringify(ticket1, null, 2));

  // 实验 2：缺省字段 & 空数组场景（验证不编造手机号与商品）
  console.log("\n==================== 实验 2：设备报修（验证 nullable 与空数组） ====================");
  const messyMsg2 = "徐汇店 SH-002 二号收银机小票打印机卡纸打不出小票，今天高峰期前麻烦师傅来看看";
  console.log(`📝 原始消息: ${messyMsg2}`);

  const result2 = await generateStructured({
    schemaName: "retail_ticket",
    schema: RetailTicketSchema,
    systemPrompt: SYSTEM_PROMPT,
    userInput: messyMsg2,
  });
  console.log(`✅ 校验通过（尝试次数: ${result2.attempts}）：`);
  console.log(JSON.stringify(result2.data, null, 2));

  // 实验 3：验证本地 Zod 拦截非法/越界/多余注入字段（Defense in Depth）
  console.log("\n==================== 实验 3：验证非法字段硬拦截 ====================");
  const badLlmOutput = {
    ticketType: "COLD_CHAIN_ALERT",
    priority: "SUPER_URGENT", // 非法枚举（仅允许 P0/P1/P2）
    storeId: "sh001", // 不符合 ^[A-Z]{2}-\d{3}$
    requiresManagerApproval: true,
    contactPhone: "12345", // 非法手机号
    items: [
      {
        sku: "1001", // 不符合 ^SKU-\d{4}$
        issue: "NEAR_EXPIRY",
        affectedQty: -5, // 非法负数
        restockQty: 40,
      },
    ],
    summary: "短", // 少于 5 字
    injectedAdminBypass: true, // Schema 外多余注入字段（会被 .strict() 拦截）
  };

  const guardCheck = RetailTicketSchema.safeParse(badLlmOutput);
  if (!guardCheck.success) {
    console.log("🛡️  Zod 成功拦截非法输出！具体违规项：");
    console.log(JSON.stringify(guardCheck.error.flatten(), null, 2));
  } else {
    console.error("❌ 预期应拦截但意外放行！");
  }
}

main().catch((err) => {
  console.error("❌ 执行失败：", err instanceof Error ? err.message : err);
  process.exit(1);
});
