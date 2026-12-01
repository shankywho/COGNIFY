import { logger } from "../../config/logger";
import { withSpan } from "../../config/tracing";
import { createProviders, isMockLLM, modelUnavailableReason } from "./providers";
import { AIProvider, LLMRequest, LLMResult, estimateTokenCount } from "./providers/base.providers";
import { GroqProvider } from "./providers/groq.provider";
import { MeshProvider } from "./providers/mesh.provider";
import { MockProvider } from "./providers/mock.provider";
import { parseModelSpec } from "./providers/modelSpec";

/** Calls provider.complete, or wraps generateResponse with estimated usage. */
async function completeWith(provider: AIProvider, prompt: string, req?: LLMRequest): Promise<LLMResult> {
  if (provider.complete) return provider.complete(prompt, req);
  const text = await provider.generateResponse(prompt);
  return {
    text,
    promptTokens: estimateTokenCount(prompt),
    completionTokens: estimateTokenCount(text),
    model: "unknown",
    usageEstimated: true,
  };
}

export interface CompleteOptions {
  /** Model spec: "default", "mock", "groq:<model>" or "mesh:<model>". */
  model?: string;
  temperature?: number;
}

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  name?: string;
  failureThreshold?: number;
  resetTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export class CircuitBreakerOpenError extends Error {
  public state: CircuitState = "OPEN";
  public nextAttempt: number;

  constructor(name: string, nextAttempt: number) {
    super(`Circuit breaker [${name}] is OPEN. Fast-failing request until ${new Date(nextAttempt).toISOString()}`);
    this.name = "CircuitBreakerOpenError";
    this.nextAttempt = nextAttempt;
  }
}

export class CircuitBreakerTimeoutError extends Error {
  constructor(name: string, timeoutMs: number) {
    super(`Request to [${name}] timed out after ${timeoutMs}ms`);
    this.name = "CircuitBreakerTimeoutError";
  }
}

/**
 * Deterministic Circuit Breaker state machine (CLOSED -> OPEN -> HALF_OPEN).
 * Prevents cascading failures and hung sockets during upstream LLM provider outages.
 */
export class CircuitBreaker {
  public name: string;
  public failureThreshold: number;
  public resetTimeoutMs: number;
  public requestTimeoutMs: number;

  private state: CircuitState = "CLOSED";
  private failureCount: number = 0;
  private nextAttempt: number = 0;

  constructor(options: CircuitBreakerOptions = {}) {
    this.name = options.name || "DefaultBreaker";
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 25000;
  }

  getState(): CircuitState {
    if (this.state === "OPEN" && Date.now() >= this.nextAttempt) {
      this.state = "HALF_OPEN";
    }
    return this.state;
  }

  getFailureCount(): number {
    return this.failureCount;
  }

  getNextAttempt(): number {
    return this.nextAttempt;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const currentState = this.getState();

    if (currentState === "OPEN") {
      throw new CircuitBreakerOpenError(this.name, this.nextAttempt);
    }

    try {
      const result = await this.executeWithTimeout(fn);
      this.onSuccess();
      return result;
    } catch (err: any) {
      this.onFailure(err);
      throw err;
    }
  }

  private async executeWithTimeout<T>(fn: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new CircuitBreakerTimeoutError(this.name, this.requestTimeoutMs));
      }, this.requestTimeoutMs);
    });

    try {
      return await Promise.race([fn(), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private onSuccess(): void {
    if (this.state === "HALF_OPEN") {
      logger.info(`Circuit breaker [${this.name}] recovered from HALF_OPEN -> CLOSED`);
    }
    this.failureCount = 0;
    this.state = "CLOSED";
  }

  private onFailure(err: any): void {
    this.failureCount += 1;
    logger.warn(
      `Circuit breaker [${this.name}] recorded failure #${this.failureCount}/${this.failureThreshold} (state: ${this.state}): ${err?.message || err}`
    );

    if (this.state === "HALF_OPEN" || this.failureCount >= this.failureThreshold) {
      this.state = "OPEN";
      this.nextAttempt = Date.now() + this.resetTimeoutMs;
      logger.error(
        `Circuit breaker [${this.name}] TRIPPED -> OPEN until ${new Date(this.nextAttempt).toISOString()}`
      );
    }
  }

  reset(): void {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.nextAttempt = 0;
  }
}

/**
 * Enterprise Multi-LLM Gateway with Circuit Breaker and automated fallback routing.
 */
export class LLMGateway {
  public primaryProvider: AIProvider;
  public fallbackProvider: AIProvider;
  public primaryBreaker: CircuitBreaker;
  public fallbackBreaker: CircuitBreaker;

  constructor(
    primaryProvider?: AIProvider,
    fallbackProvider?: AIProvider,
    options?: { primaryBreaker?: CircuitBreaker; fallbackBreaker?: CircuitBreaker }
  ) {
    const defaults = primaryProvider && fallbackProvider ? null : createProviders();
    this.primaryProvider = primaryProvider ?? defaults!.primary;
    this.fallbackProvider = fallbackProvider ?? defaults!.fallback;
    this.primaryBreaker =
      options?.primaryBreaker ||
      new CircuitBreaker({
        name: "PrimaryLLMProvider",
        failureThreshold: 5,
        resetTimeoutMs: 30000,
        requestTimeoutMs: 25000,
      });
    this.fallbackBreaker =
      options?.fallbackBreaker ||
      new CircuitBreaker({
        name: "FallbackLLMProvider",
        failureThreshold: 5,
        resetTimeoutMs: 30000,
        requestTimeoutMs: 25000,
      });
  }

  async generate(prompt: string): Promise<string> {
    return (await this.complete(prompt)).text;
  }

  private explicit = new Map<string, { provider: AIProvider; breaker: CircuitBreaker }>();

  /**
   * Text plus token usage. "default" goes primary -> fallback through the
   * breakers; "mock" and "<provider>:<model>" go to that provider only, so an
   * eval of a pinned model never silently runs on a different one.
   */
  async complete(prompt: string, opts: CompleteOptions = {}): Promise<LLMResult> {
    return withSpan("llm.complete", { "cognify.model_spec": opts.model ?? "default" }, async (span) => {
      const result = await this.completeUntraced(prompt, opts);
      span.setAttribute("gen_ai.response.model", result.model);
      span.setAttribute("gen_ai.usage.input_tokens", result.promptTokens);
      span.setAttribute("gen_ai.usage.output_tokens", result.completionTokens);
      return result;
    });
  }

  private async completeUntraced(prompt: string, opts: CompleteOptions): Promise<LLMResult> {
    const spec = parseModelSpec(opts.model);
    const req: LLMRequest = { temperature: opts.temperature };

    if (spec.kind === "mock") return new MockProvider().complete(prompt, req);
    if (spec.kind === "provider") {
      const unavailable = modelUnavailableReason(opts.model);
      if (unavailable) throw new Error(unavailable);
      let entry = this.explicit.get(spec.provider);
      if (!entry) {
        entry = {
          provider: spec.provider === "groq" ? new GroqProvider() : new MeshProvider(),
          breaker: new CircuitBreaker({ name: `LLM:${spec.provider}`, failureThreshold: 5, resetTimeoutMs: 30000, requestTimeoutMs: 25000 }),
        };
        this.explicit.set(spec.provider, entry);
      }
      const { provider, breaker } = entry;
      return breaker.execute(() => completeWith(provider, prompt, { ...req, model: spec.model }));
    }

    try {
      return await this.primaryBreaker.execute(() => completeWith(this.primaryProvider, prompt, req));
    } catch (primaryErr: any) {
      logger.warn(
        `Primary LLM provider failed or breaker OPEN (${primaryErr.message}). Routing request to fallback provider...`
      );
      return await this.fallbackBreaker.execute(() => completeWith(this.fallbackProvider, prompt, req));
    }
  }

  /** True when "default" routing runs on the offline mock. */
  usesMockByDefault(): boolean {
    return isMockLLM();
  }
}

export const llmGateway = new LLMGateway();
