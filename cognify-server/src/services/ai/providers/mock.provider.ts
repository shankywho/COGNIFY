import crypto from "crypto";
import { AIProvider, LLMRequest, LLMResult, estimateTokenCount } from "./base.providers";

/**
 * Deterministic offline provider. Used for the guest demo, local dev without
 * API keys, tests, and load benchmarks. Same prompt -> same response.
 */
export class MockProvider implements AIProvider {
  constructor(private latencyMs = Number(process.env.MOCK_LLM_LATENCY_MS || 0)) {}

  async generateResponse(prompt: string): Promise<string> {
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    }
    return mockCompletion(prompt);
  }

  async complete(prompt: string, _req: LLMRequest = {}): Promise<LLMResult> {
    const text = await this.generateResponse(prompt);
    return {
      text,
      promptTokens: estimateTokenCount(prompt),
      completionTokens: estimateTokenCount(text),
      model: "mock",
      usageEstimated: true,
    };
  }
}

export function mockCompletion(prompt: string): string {
  const digest = crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 8);
  const request = extractRequest(prompt);
  const summary = `[mock-llm ${digest}] Processed request: ${request.slice(0, 160)}`;

  if (/json/i.test(prompt)) {
    return JSON.stringify({ mock: true, id: digest, summary });
  }
  return summary;
}

function extractRequest(prompt: string): string {
  const marker = prompt.lastIndexOf("User Request:");
  const text = marker >= 0 ? prompt.slice(marker + "User Request:".length) : prompt;
  return text.replace(/\s+/g, " ").trim();
}
