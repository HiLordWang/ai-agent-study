import "dotenv/config";
import OpenAI from "openai";
import { z } from "zod";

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

export const env = parsedEnv.data;

export const llmClient = new OpenAI({
  baseURL: env.LLM_BASE_URL,
  apiKey: env.LLM_API_KEY,
});
