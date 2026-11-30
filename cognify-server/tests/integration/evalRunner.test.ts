import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { evalRunner, EvalValidationError } from "../../src/services/evals/evalRunner.service";
import { mockCompletion } from "../../src/services/ai/providers/mock.provider";
import { evalQueue } from "../../src/queues/evalQueue";
import { llmGateway } from "../../src/services/ai/circuitBreaker";
import { resetState, createFixture, closeConnections, node } from "./helpers";

async function setup(opts: { credits?: number; model?: string } = {}) {
  const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] }, opts.credits ?? 1000);
  const prompt = await prisma.prompt.create({ data: { workspace_id: fx.workspace.id, name: "Triage" } });
  const version = await prisma.promptVersion.create({
    data: {
      prompt_id: prompt.id,
      version: 1,
      title: "v1",
      content: "Answer: {{input}}",
      model: opts.model ?? "mock",
      workspace_id: fx.workspace.id,
      user_id: fx.user.id,
    },
  });
  const dataset = await prisma.evalDataset.create({
    data: {
      workspace_id: fx.workspace.id,
      name: "tickets",
      cases: {
        create: [
          // The mock is deterministic, so this expected output matches exactly.
          { input: "c1", expected: mockCompletion("Answer: c1"), criteria: ["mentions c1"] },
          { input: "c2", expected: "billing", criteria: ["mentions c2"] },
          { input: "c3", expected: "bug", criteria: ["mentions c3"] },
        ],
      },
    },
  });
  return { fx, version, dataset };
}

describe("eval runner", () => {
  beforeEach(resetState);
  after(async () => {
    await evalQueue.obliterate({ force: true });
    await evalQueue.close();
    await closeConnections();
  });

  test("runs every case, scores it and aggregates score, pass rate, latency, tokens and cost", async () => {
    const { fx, version, dataset } = await setup();
    const run = await evalRunner.create({
      workspaceId: fx.workspace.id,
      datasetId: dataset.id,
      promptVersionId: version.id,
      scorer: "exact_match",
    });
    assert.equal((await prisma.workspace.findUnique({ where: { id: fx.workspace.id } }))?.creditBalance, 997, "1 credit per case");

    assert.deepEqual(await evalRunner.execute(run.id), { status: "COMPLETED" });
    const done = await prisma.evalRun.findUniqueOrThrow({ where: { id: run.id }, include: { results: true } });
    assert.equal(done.results.length, 3);
    assert.equal(done.scored_cases, 3);
    assert.equal(done.mean_score, 1 / 3);
    assert.equal(done.pass_rate, 1 / 3);
    assert.ok(done.p50_latency_ms !== null && done.p95_latency_ms! >= done.p50_latency_ms!);
    assert.ok(done.prompt_tokens > 0 && done.completion_tokens > 0);
    assert.equal(done.model, "mock");
    assert.equal(done.usage_estimated, true, "mock token counts are flagged as estimates");
    assert.equal(done.cost_usd, 0);
  });

  test("re-executing a run does not re-run or duplicate finished cases", async () => {
    const { fx, version, dataset } = await setup();
    const run = await evalRunner.create({ workspaceId: fx.workspace.id, datasetId: dataset.id, promptVersionId: version.id, scorer: "exact_match" });
    const first = await prisma.evalCase.findFirstOrThrow({ where: { dataset_id: dataset.id }, orderBy: { created_at: "asc" } });
    // A previous attempt already finished one case.
    await prisma.evalRun.update({ where: { id: run.id }, data: { status: "RUNNING" } });
    await prisma.evalResult.create({ data: { eval_run_id: run.id, case_id: first.id, output: "earlier", score: 0, passed: false, latency_ms: 5 } });

    await evalRunner.execute(run.id);
    await evalRunner.execute(run.id);
    const results = await prisma.evalResult.findMany({ where: { eval_run_id: run.id } });
    assert.equal(results.length, 3);
    assert.equal(results.find((r) => r.case_id === first.id)?.output, "earlier", "kept, not re-run");
  });

  test("judged scorers on the mock provider leave cases unscored instead of inventing scores", async () => {
    const { fx, version, dataset } = await setup();
    const run = await evalRunner.create({ workspaceId: fx.workspace.id, datasetId: dataset.id, promptVersionId: version.id, scorer: "llm_judge", judgeModel: "mock" });
    await evalRunner.execute(run.id);
    const done = await prisma.evalRun.findUniqueOrThrow({ where: { id: run.id }, include: { results: true } });
    assert.equal(done.scored_cases, 0);
    assert.equal(done.mean_score, null);
    assert.equal(done.pass_rate, null);
    assert.match(done.results[0].judge_reasoning!, /not available on the mock provider/);
  });

  // Regression: a pinned model without its API key failed every case and the
  // run reported a 0% pass rate for a model that never ran.
  test("refuses to start a run whose model cannot run here", async () => {
    const { fx, version, dataset } = await setup({ model: "groq:llama-3.3-70b-versatile" });
    await assert.rejects(
      evalRunner.create({ workspaceId: fx.workspace.id, datasetId: dataset.id, promptVersionId: version.id, scorer: "exact_match" }),
      /needs GROQ_API_KEY/
    );
    const ok = await setup();
    await assert.rejects(
      evalRunner.create({ workspaceId: ok.fx.workspace.id, datasetId: ok.dataset.id, promptVersionId: ok.version.id, scorer: "llm_judge", judgeModel: "mesh:gpt-4o" }),
      /needs MESH_API_KEY/,
      "the judge model is checked too"
    );
    assert.equal(await prisma.evalRun.count(), 0);
  });

  // Regression: one 429 or 5xx scored the case 0 with no retry.
  test("transient generation errors are retried; cases with no answer are unscored, not failed", async () => {
    process.env.EVAL_RETRY_BASE_MS = "1";
    const original = llmGateway.complete;
    const calls: Record<string, number> = {};
    (llmGateway as any).complete = async (prompt: string, opts: any) => {
      calls[prompt] = (calls[prompt] || 0) + 1;
      if (prompt.endsWith("c3")) throw new Error("503 Service Unavailable");
      if (calls[prompt] === 1) throw new Error("429 Too Many Requests");
      return original.call(llmGateway, prompt, opts);
    };
    try {
      const { fx, version, dataset } = await setup();
      const run = await evalRunner.create({ workspaceId: fx.workspace.id, datasetId: dataset.id, promptVersionId: version.id, scorer: "exact_match" });
      await evalRunner.execute(run.id);
      const done = await prisma.evalRun.findUniqueOrThrow({ where: { id: run.id }, include: { results: { include: { case: true } } } });

      assert.deepEqual(calls, { "Answer: c1": 2, "Answer: c2": 2, "Answer: c3": 3 });
      assert.equal(done.scored_cases, 2);
      assert.equal(done.errored_cases, 1);
      assert.equal(done.pass_rate, 1 / 2, "c1 passes, c2 fails; c3 is not counted");
      const c3 = done.results.find((r) => r.case.input === "c3")!;
      assert.equal(c3.score, null);
      assert.equal(c3.passed, null);
      assert.match(c3.error!, /503 .*after 3 attempt/);
    } finally {
      (llmGateway as any).complete = original;
    }
  });

  test("validates scorer requirements and workspace ownership before charging", async () => {
    const { fx, version, dataset } = await setup();
    const other = await setup();
    await prisma.evalCase.create({ data: { dataset_id: dataset.id, input: "no expected" } });
    const base = { workspaceId: fx.workspace.id, datasetId: dataset.id, promptVersionId: version.id };

    await assert.rejects(evalRunner.create({ ...base, scorer: "exact_match" }), /expected output on every case/);
    await assert.rejects(evalRunner.create({ ...base, scorer: "bleu" }), EvalValidationError);
    await assert.rejects(evalRunner.create({ ...base, promptVersionId: other.version.id, scorer: "rubric" }), /Prompt version not found/);
    assert.equal(await prisma.evalRun.count(), 0);
    assert.equal((await prisma.workspace.findUnique({ where: { id: fx.workspace.id } }))?.creditBalance, 1000);
  });

  test("insufficient credits fail the run; a terminal job failure refunds the charge", async () => {
    const poor = await setup({ credits: 2 });
    await assert.rejects(
      evalRunner.create({ workspaceId: poor.fx.workspace.id, datasetId: poor.dataset.id, promptVersionId: poor.version.id, scorer: "exact_match" }),
      (e: any) => e.statusCode === 402
    );
    assert.equal((await prisma.evalRun.findFirstOrThrow({ where: { workspace_id: poor.fx.workspace.id } })).status, "FAILED");

    const { fx, version, dataset } = await setup();
    const run = await evalRunner.create({ workspaceId: fx.workspace.id, datasetId: dataset.id, promptVersionId: version.id, scorer: "rubric" });
    assert.equal((await prisma.workspace.findUnique({ where: { id: fx.workspace.id } }))?.creditBalance, 994, "2 credits per judged case");
    await evalRunner.fail(run.id, "redis down");
    await evalRunner.fail(run.id, "redis down");
    assert.equal((await prisma.workspace.findUnique({ where: { id: fx.workspace.id } }))?.creditBalance, 1000);
  });
});
