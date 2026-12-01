import "dotenv/config";
import OpenAI from "openai";
import { z } from "zod";

/**
 * Day 1: 原生 LLM API 调用（非流式 + 流式）
 *
 * 核心知识点：
 * 1. 用 Zod 在程序启动时强校验环境变量（Fail Fast，避免运行时才发现 Key 缺失）
 * 2. Chat Completions 协议的 messages 数组结构（system / user / assistant）
 * 3. 非流式（等待完整生成，拿到 usage Token 统计）vs 流式（SSE 分块返回，降低用户感知延迟 TTFT）
 */

// 1. 强校验环境变量（TS + Zod 的经典后端工程实践）
const EnvSchema = z.object({
  LLM_BASE_URL: z.string().url("LLM_BASE_URL 必须是合法的 URL"),
  LLM_API_KEY: z.string().min(1, "请先在 .env 中配置 LLM_API_KEY"),
  LLM_MODEL: z.string().min(1, "请先在 .env 中配置 LLM_MODEL"),
});

const parsedEnv = EnvSchema.safeParse(process.env);
if (!parsedEnv.success) {
  console.error("❌ 环境变量配置有误，请检查 .env 文件（可参考 .env.example）：");
  console.error(parsedEnv.error.flatten().fieldErrors);
  process.exit(1);
}

const env = parsedEnv.data;

// 2. 初始化 OpenAI 兼容客户端（同一套代码可无缝切换 DeepSeek / Qwen / OpenAI / Gemini）
const client = new OpenAI({
  baseURL: env.LLM_BASE_URL,
  apiKey: env.LLM_API_KEY,
});

const SYSTEM_PROMPT =
  "你是 RetailOps AI，一家大型零售企业的内部运营助手。回答简洁、专业，优先使用要点列出。";

const USER_QUESTION =
  "门店生鲜商品临期（距离保质期不足24小时）时，请给出3条最核心的标准处理建议。";

/**
 * 实验 A：非流式调用（适合后台任务、结构化抽取、自动化评测）
 */
async function runNonStreaming() {
  console.log("\n================ [1] 非流式调用 (Non-Streaming) ================");
  const start = Date.now();

  const response = await client.chat.completions.create({
    model: env.LLM_MODEL,
    temperature: 0.2, // 企业业务场景通常调低温度，追求稳定与可复现
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: USER_QUESTION },
    ],
  });

  const elapsed = Date.now() - start;
  const choice = response.choices[0];

  console.log("模型回复：\n" + (choice?.message?.content ?? "(空响应)"));
  console.log("\n--- 工程观测指标 ---");
  console.log(`模型: ${response.model}`);
  console.log(`结束原因 (finish_reason): ${choice?.finish_reason}`);
  console.log(`总耗时: ${elapsed} ms`);
  if (response.usage) {
    console.log(
      `Token 消耗: prompt=${response.usage.prompt_tokens}, completion=${response.usage.completion_tokens}, total=${response.usage.total_tokens}`
    );
  }
}

/**
 * 实验 B：流式调用（适合面向用户的对话 UI，重点观测 TTFT 首字延迟）
 */
async function runStreaming() {
  console.log("\n================ [2] 流式调用 (Streaming) ================");
  const start = Date.now();
  let firstTokenTime: number | null = null;

  const stream = await client.chat.completions.create({
    model: env.LLM_MODEL,
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true }, // 部分兼容端点支持在最后一个 chunk 返回 usage
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: USER_QUESTION },
    ],
  });

  let finalUsage: OpenAI.Completions.CompletionUsage | null | undefined;

  process.stdout.write("模型回复：\n");
  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) {
      if (firstTokenTime === null) {
        firstTokenTime = Date.now() - start;
      }
      process.stdout.write(delta);
    }
    if (chunk.usage) {
      finalUsage = chunk.usage;
    }
  }

  const totalElapsed = Date.now() - start;
  console.log("\n\n--- 工程观测指标 ---");
  console.log(`首字延迟 (TTFT): ${firstTokenTime ?? "N/A"} ms`);
  console.log(`总耗时: ${totalElapsed} ms`);
  if (finalUsage) {
    console.log(
      `Token 消耗: prompt=${finalUsage.prompt_tokens}, completion=${finalUsage.completion_tokens}, total=${finalUsage.total_tokens}`
    );
  }
}

async function main() {
  console.log(`🚀 RetailOps AI - Day 1 启动 | Model: ${env.LLM_MODEL}`);
  await runNonStreaming();
  await runStreaming();
}

main().catch((err) => {
  console.error("❌ 调用失败：", err instanceof Error ? err.message : err);
  process.exit(1);
});
