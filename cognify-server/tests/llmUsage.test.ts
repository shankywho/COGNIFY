import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { llmCostUsd } from "../src/utils/cost";
import { LLMGateway } from "../src/services/ai/circuitBreaker";
import { parseModelSpec, isValidModelSpec } from "../src/services/ai/providers/modelSpec";
import { AIProvider, LLMResult } from "../src/services/ai/providers/base.providers";
import { env } from "../src/config/env";

describe("LLM usage and cost", () => {
  test("cost uses separate input and output prices; unknown models are not guessed", () => {
    // 1M input + 1M output on Groq llama-3.3-70b = 0.59 + 0.79
    assert.equal(llmCostUsd("groq:llama-3.3-70b-versatile", 1_000_000, 1_000_000), 1.38);
    assert.equal(llmCostUsd("mock", 5000, 5000), 0);
    assert.equal(llmCostUsd("groq:some-new-model", 10, 10), null);
  });

  test("model specs", () => {
    assert.deepEqual(parseModelSpec("groq:llama-3.1-8b-instant"), { kind: "provider", provider: "groq", model: "llama-3.1-8b-instant" });
    assert.deepEqual(parseModelSpec(undefined), { kind: "default" });
    assert.equal(isValidModelSpec("openai:gpt-4o"), false, "only providers that exist");
    assert.equal(isValidModelSpec("mock"), true);
  });

  test("the gateway passes through real usage from providers that report it", async () => {
    const reported: AIProvider = {
      generateResponse: async () => "x",
      complete: async (): Promise<LLMResult> => ({ text: "ok", promptTokens: 120, completionTokens: 7, model: "groq:m", usageEstimated: false }),
    };
    const gw = new LLMGateway(reported, reported);
    const r = await gw.complete("hi");
    assert.deepEqual([r.promptTokens, r.completionTokens, r.usageEstimated], [120, 7, false]);
  });

  test("providers without usage data get estimates flagged as estimated", async () => {
    const plain: AIProvider = { generateResponse: async () => "12345678" };
    const r = await new LLMGateway(plain, plain).complete("abcd");
    assert.deepEqual([r.promptTokens, r.completionTokens, r.usageEstimated], [1, 2, true]);
  });

  test("a pinned provider model never falls back to another provider", async () => {
    const saved = { ...env };
    try {
      Object.assign(env, { GROQ_API_KEY: "", LLM_PROVIDER: "" });
      const gw = new LLMGateway({ generateResponse: async () => "should not run" }, { generateResponse: async () => "nor this" });
      await assert.rejects(gw.complete("hi", { model: "groq:llama-3.3-70b-versatile" }), /needs GROQ_API_KEY/);
      assert.equal((await gw.complete("hi", { model: "mock" })).model, "mock");
    } finally {
      Object.assign(env, saved);
    }
  });
});
