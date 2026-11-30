import OpenAI from "openai";
import { AIProvider, LLMRequest, LLMResult } from "./base.providers";
import { env } from "../../../config/env";

export const MESH_DEFAULT_MODEL = "gpt-4o";

const mesh = new OpenAI({
  apiKey: env.MESH_API_KEY || "dummy_key",
  baseURL: "https://api.meshapi.ai/v1",
});

/** Mesh API: an OpenAI-compatible endpoint. */
export class MeshProvider implements AIProvider {
  constructor(private defaultModel = MESH_DEFAULT_MODEL) {}

  async generateResponse(prompt: string): Promise<string> {
    return (await this.complete(prompt)).text;
  }

  async complete(prompt: string, req: LLMRequest = {}): Promise<LLMResult> {
    const model = req.model || this.defaultModel;
    const completion = await mesh.chat.completions.create({
      messages: [{ role: "user", content: prompt }],
      model,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    });
    return {
      text: completion.choices[0]?.message?.content || "",
      promptTokens: completion.usage?.prompt_tokens ?? 0,
      completionTokens: completion.usage?.completion_tokens ?? 0,
      model: `mesh:${model}`,
      usageEstimated: !completion.usage,
    };
  }
}
