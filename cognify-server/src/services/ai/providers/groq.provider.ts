import Groq from "groq-sdk";
import { AIProvider, LLMRequest, LLMResult } from "./base.providers";
import { env } from "../../../config/env";

export const GROQ_DEFAULT_MODEL = "llama-3.3-70b-versatile";

const groq = new Groq({
  apiKey: env.GROQ_API_KEY,
});

export class GroqProvider implements AIProvider {
  async generateResponse(prompt: string): Promise<string> {
    return (await this.complete(prompt)).text;
  }

  async complete(prompt: string, req: LLMRequest = {}): Promise<LLMResult> {
    const model = req.model || GROQ_DEFAULT_MODEL;
    const completion = await groq.chat.completions.create({
      messages: [{ role: "user", content: prompt }],
      model,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    });
    return {
      text: completion.choices[0]?.message?.content || "",
      promptTokens: completion.usage?.prompt_tokens ?? 0,
      completionTokens: completion.usage?.completion_tokens ?? 0,
      model: `groq:${model}`,
      usageEstimated: !completion.usage,
    };
  }
}
