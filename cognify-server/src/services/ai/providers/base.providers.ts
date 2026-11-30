export interface LLMRequest {
  /** Provider-specific model name; the provider's default when omitted. */
  model?: string;
  temperature?: number;
}

export interface LLMResult {
  text: string;
  promptTokens: number;
  completionTokens: number;
  /** Model that produced the text, e.g. "groq:llama-3.3-70b-versatile". */
  model: string;
  /** True when token counts are estimated (mock, or a provider without usage data). */
  usageEstimated: boolean;
}

export interface AIProvider {
  generateResponse(prompt: string): Promise<string>;
  /** Text plus token usage. Providers without it are wrapped with estimates by the gateway. */
  complete?(prompt: string, req?: LLMRequest): Promise<LLMResult>;
}

/** ~4 characters per token; only for providers that report no usage. */
export const estimateTokenCount = (text: string) => Math.ceil(text.length / 4);
