import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { exactMatch, llmJudge, rubric, percentile, extractJsonObject, judgeUnavailableReason, renderPrompt } from "../src/services/evals/scorers";
import { llmGateway } from "../src/services/ai/circuitBreaker";
import { env } from "../src/config/env";

const judgeReply = (text: string) => async () => ({ text, promptTokens: 50, completionTokens: 10, model: "groq:j", usageEstimated: false });

describe("eval scorers", () => {
  const original = llmGateway.complete;
  afterEach(() => {
    (llmGateway as any).complete = original;
  });

  test("exact match ignores case and surrounding/repeated whitespace only", () => {
    assert.deepEqual(exactMatch("  Billing \n dispute ", "billing dispute"), { score: 1, passed: true });
    assert.deepEqual(exactMatch("billing", "billing dispute"), { score: 0, passed: false });
  });

  test("LLM judge parses a fenced JSON reply and clamps the score", async () => {
    (llmGateway as any).complete = judgeReply('```json\n{"score": 1.4, "reasoning": "same meaning"}\n```');
    const r = await llmJudge({ input: "q", output: "a", expected: "a" }, "groq:judge");
    assert.equal(r.score, 1);
    assert.equal(r.passed, true);
    assert.equal(r.judgeUsage?.promptTokens, 50);
  });

  test("LLM judge below the threshold fails the case", async () => {
    (llmGateway as any).complete = judgeReply('{"score": 0.4, "reasoning": "partly"}');
    assert.equal((await llmJudge({ input: "q", output: "a", expected: "b" }, "groq:judge")).passed, false);
  });

  test("a judge reply without JSON is an error, not a score", async () => {
    (llmGateway as any).complete = judgeReply("I think it is fine");
    await assert.rejects(llmJudge({ input: "q", output: "a", expected: "b" }, "groq:judge"), /no JSON/);
  });

  test("rubric scores the fraction of criteria met and passes only when all are met", async () => {
    (llmGateway as any).complete = judgeReply('{"results":[{"criterion":1,"met":true},{"criterion":2,"met":false,"reason":"no apology"},{"criterion":3,"met":true}]}');
    const r = await rubric({ input: "q", output: "a", criteria: ["polite", "apologises", "short"] }, "groq:judge");
    assert.equal(r.score, 2 / 3);
    assert.equal(r.passed, false);
    assert.match(r.reasoning!, /2: not met \(no apology\)/);
  });

  test("the judge refuses to score on the mock provider instead of faking a verdict", async () => {
    let called = false;
    (llmGateway as any).complete = async () => {
      called = true;
      return judgeReply('{"score":1}')();
    };
    const r = await llmJudge({ input: "q", output: "a", expected: "a" }, "mock");
    assert.equal(r.score, null);
    assert.equal(called, false);
    const saved = { ...env };
    try {
      Object.assign(env, { LLM_PROVIDER: "", GROQ_API_KEY: "", MESH_API_KEY: "" });
      assert.match(judgeUnavailableReason("default")!, /mock provider/);
    } finally {
      Object.assign(env, saved);
    }
  });

  test("percentiles use nearest rank", () => {
    const v = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    assert.equal(percentile(v, 50), 50);
    assert.equal(percentile(v, 95), 100);
    assert.equal(percentile([], 50), null);
  });

  test("prompt templates", () => {
    assert.equal(renderPrompt("Classify: {{input}} ({{input}})", "x"), "Classify: x (x)");
    assert.equal(renderPrompt("Classify the ticket.", "x"), "Classify the ticket.\n\nInput:\nx");
    assert.deepEqual(extractJsonObject('prose {"a":1} prose'), { a: 1 });
  });
});
