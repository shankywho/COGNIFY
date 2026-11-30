import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { MockProvider, mockCompletion } from "../src/services/ai/providers/mock.provider";
import { createProviders, isMockLLM } from "../src/services/ai/providers";
import { LLMGateway } from "../src/services/ai/circuitBreaker";
import { env } from "../src/config/env";

describe("MockProvider", () => {
  test("is deterministic for the same prompt", async () => {
    const provider = new MockProvider(0);
    const a = await provider.generateResponse("User Request:\nSummarize ticket 42");
    const b = await provider.generateResponse("User Request:\nSummarize ticket 42");
    assert.equal(a, b);
    assert.match(a, /Summarize ticket 42/);
  });

  test("returns parseable JSON when the prompt asks for JSON", () => {
    const out = JSON.parse(mockCompletion("Return ONLY a valid JSON object. User Request: classify"));
    assert.equal(out.mock, true);
    assert.match(out.summary, /classify/);
  });

  test("is selected when LLM_PROVIDER=mock even with keys set", async () => {
    const saved = { ...env };
    try {
      Object.assign(env, { LLM_PROVIDER: "mock", MESH_API_KEY: "k", GROQ_API_KEY: "k" });
      assert.equal(isMockLLM(), true);
      const { primary } = createProviders();
      assert.ok(primary instanceof MockProvider);
      const gateway = new LLMGateway();
      assert.match(await gateway.generate("User Request: hello"), /\[mock-llm/);
    } finally {
      Object.assign(env, saved);
    }
  });

  test("is selected when no provider keys are configured", () => {
    const saved = { ...env };
    try {
      Object.assign(env, { LLM_PROVIDER: "", MESH_API_KEY: "", GROQ_API_KEY: "" });
      assert.equal(isMockLLM(), true);
      Object.assign(env, { GROQ_API_KEY: "k" });
      assert.equal(isMockLLM(), false);
    } finally {
      Object.assign(env, saved);
    }
  });
});
