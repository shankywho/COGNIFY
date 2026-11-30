import { prisma } from "../../config/db";
import { logger } from "../../config/logger";
import { llmGateway } from "../ai/circuitBreaker";
import { parseModelSpec } from "../ai/providers/modelSpec";
import { modelUnavailableReason } from "../ai/providers";
import { creditLedgerService } from "../billing/creditLedger.service";
import { llmCostUsd } from "../../utils/cost";
import { evalQueue } from "../../queues/evalQueue";
import { ScorerName, SCORERS, scoreCase, percentile, judgeUnavailableReason, renderPrompt, creditsPerCase } from "./scorers";

export const MAX_EVAL_CASES = Number(process.env.MAX_EVAL_CASES || 100);
const CASE_CONCURRENCY = Number(process.env.EVAL_CASE_CONCURRENCY || 4);
const GENERATION_ATTEMPTS = 3;
const retryBaseMs = () => Number(process.env.EVAL_RETRY_BASE_MS || 1000);

export class EvalValidationError extends Error {
  public statusCode = 400;
}


async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(lanes);
}

export const evalRunner = {
  /** Validates, charges credits and enqueues an eval run. */
  async create(opts: {
    workspaceId: string;
    datasetId: string;
    promptVersionId: string;
    scorer: string;
    judgeModel?: string | null;
  }) {
    const { workspaceId, datasetId, promptVersionId, judgeModel } = opts;
    const scorer = opts.scorer as ScorerName;
    if (!SCORERS.includes(scorer)) throw new EvalValidationError(`scorer must be one of ${SCORERS.join(", ")}`);
    if (judgeModel) parseModelSpec(judgeModel); // throws on an invalid spec

    const [dataset, version] = await Promise.all([
      prisma.evalDataset.findFirst({ where: { id: datasetId, workspace_id: workspaceId }, include: { cases: true } }),
      prisma.promptVersion.findFirst({ where: { id: promptVersionId, workspace_id: workspaceId } }),
    ]);
    if (!dataset) throw new EvalValidationError("Dataset not found in this workspace");
    if (!version) throw new EvalValidationError("Prompt version not found in this workspace");
    // Refuse runs that cannot execute instead of recording made-up failures.
    const unavailable =
      modelUnavailableReason(version.model) ?? (scorer === "exact_match" ? null : modelUnavailableReason(judgeModel));
    if (unavailable) throw new EvalValidationError(unavailable);
    const cases = dataset.cases;
    if (cases.length === 0) throw new EvalValidationError("Dataset has no cases");
    if (cases.length > MAX_EVAL_CASES) throw new EvalValidationError(`Datasets are limited to ${MAX_EVAL_CASES} cases per run`);
    if (scorer !== "rubric" && cases.some((c) => !c.expected)) {
      throw new EvalValidationError(`${scorer} needs an expected output on every case`);
    }
    if (scorer === "rubric" && cases.some((c) => !Array.isArray(c.criteria) || (c.criteria as unknown[]).length === 0)) {
      throw new EvalValidationError("rubric needs at least one criterion on every case");
    }

    const run = await prisma.evalRun.create({
      data: {
        workspace_id: workspaceId,
        dataset_id: datasetId,
        prompt_version_id: promptVersionId,
        scorer,
        judge_model: scorer === "exact_match" ? null : judgeModel ?? "default",
        model: version.model,
        total_cases: cases.length,
      },
    });

    try {
      await creditLedgerService.reserveCredits(workspaceId, null, cases.length * creditsPerCase(scorer), `eval-charge-${run.id}`, "COMMIT");
    } catch (err: any) {
      await prisma.evalRun.update({ where: { id: run.id }, data: { status: "FAILED", error: err.message, completed_at: new Date() } });
      throw err;
    }
    await evalQueue.add("eval-run", { evalRunId: run.id });
    return run;
  },

  /**
   * Runs every case that has no result yet, then aggregates. Results are
   * unique per (run, case), so a retried job only runs the missing cases.
   */
  async execute(evalRunId: string): Promise<{ status: string }> {
    const run = await prisma.evalRun.findUnique({
      where: { id: evalRunId },
      include: { prompt_version: true, dataset: { include: { cases: { orderBy: { created_at: "asc" } } } }, results: true },
    });
    if (!run) throw new Error(`Eval run ${evalRunId} not found`);
    if (run.status === "COMPLETED" || run.status === "FAILED") return { status: run.status };

    await prisma.evalRun.updateMany({
      where: { id: evalRunId, status: { in: ["PENDING", "RUNNING"] } },
      data: { status: "RUNNING", started_at: run.started_at ?? new Date() },
    });

    const version = run.prompt_version;
    const scorer = run.scorer as ScorerName;
    const done = new Set(run.results.map((r) => r.case_id));
    const todo = run.dataset.cases.filter((c) => !done.has(c.id));
    const judgeOffline = scorer === "exact_match" ? null : judgeUnavailableReason(run.judge_model);

    await mapLimit(todo, CASE_CONCURRENCY, async (c) => {
      const started = Date.now();
      let output: string | null = null;
      let usage = { promptTokens: 0, completionTokens: 0, model: version.model, usageEstimated: false };
      let generationError: string | null = null;
      // Transient provider errors (429, 5xx, timeouts) are retried so scores
      // reflect the prompt, not the provider's rate limits.
      for (let attempt = 1; attempt <= GENERATION_ATTEMPTS; attempt++) {
        try {
          const { text, ...u } = await llmGateway.complete(renderPrompt(version.content, c.input), {
            model: version.model,
            temperature: version.temperature,
          });
          output = text;
          usage = u;
          generationError = null;
          break;
        } catch (err: any) {
          generationError = `${err?.message || "generation failed"} (after ${attempt} attempt(s))`;
          if (attempt < GENERATION_ATTEMPTS) {
            await new Promise((r) => setTimeout(r, retryBaseMs() * 2 ** (attempt - 1)));
          }
        }
      }
      const latency = Date.now() - started;

      let score: number | null = null;
      let passed: boolean | null = null;
      let reasoning: string | null = null;
      let scoringError: string | null = null;
      let judgeCost = 0;
      if (generationError) {
        // No answer after retries (provider outage, rate limit): not the
        // version's fault, so the case is left unscored and counted as errored.
      } else {
        try {
          const r = await scoreCase(
            scorer,
            { input: c.input, output: output!, expected: c.expected, criteria: c.criteria as string[] | null },
            run.judge_model
          );
          score = r.score;
          passed = r.passed;
          reasoning = r.reasoning ?? null;
          if (r.judgeUsage) {
            judgeCost = llmCostUsd(r.judgeUsage.model, r.judgeUsage.promptTokens, r.judgeUsage.completionTokens) ?? 0;
          }
        } catch (err: any) {
          scoringError = `scoring failed: ${err?.message || err}`;
        }
      }

      await prisma.evalResult.upsert({
        where: { eval_run_id_case_id: { eval_run_id: evalRunId, case_id: c.id } },
        create: {
          eval_run_id: evalRunId,
          case_id: c.id,
          output,
          score,
          passed,
          latency_ms: generationError ? null : latency,
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          cost_usd: llmCostUsd(usage.model, usage.promptTokens, usage.completionTokens) ?? 0,
          judge_reasoning: reasoning ?? judgeOffline,
          error: generationError ?? scoringError,
        },
        update: {},
      });
      // Judge cost is per run, not per case result; add it atomically.
      if (judgeCost > 0) {
        await prisma.evalRun.update({ where: { id: evalRunId }, data: { judge_cost_usd: { increment: judgeCost } } });
      }
      // Model and estimation flag as reported by the provider that answered.
      if (!generationError) {
        await prisma.evalRun.update({
          where: { id: evalRunId },
          data: { model: usage.model, ...(usage.usageEstimated ? { usage_estimated: true } : {}) },
        });
      }
    });

    return this.finalize(evalRunId);
  },

  /** Aggregates results into the run row and marks it COMPLETED. */
  async finalize(evalRunId: string): Promise<{ status: string }> {
    const results = await prisma.evalResult.findMany({ where: { eval_run_id: evalRunId } });
    const scored = results.filter((r) => r.score !== null);
    const latencies = results.map((r) => r.latency_ms).filter((n): n is number => n !== null);
    const sum = (f: (r: (typeof results)[number]) => number) => results.reduce((a, r) => a + f(r), 0);

    await prisma.evalRun.updateMany({
      where: { id: evalRunId, status: "RUNNING" },
      data: {
        status: "COMPLETED",
        completed_at: new Date(),
        scored_cases: scored.length,
        errored_cases: results.filter((r) => r.output === null && r.error !== null).length,
        mean_score: scored.length ? scored.reduce((a, r) => a + r.score!, 0) / scored.length : null,
        pass_rate: scored.length ? scored.filter((r) => r.passed).length / scored.length : null,
        p50_latency_ms: percentile(latencies, 50),
        p95_latency_ms: percentile(latencies, 95),
        prompt_tokens: sum((r) => r.prompt_tokens),
        completion_tokens: sum((r) => r.completion_tokens),
        cost_usd: Number(sum((r) => r.cost_usd).toFixed(8)),
      },
    });
    const run = await prisma.evalRun.findUnique({ where: { id: evalRunId }, select: { status: true } });
    return { status: run!.status };
  },

  /** Terminal failure (job out of attempts): mark FAILED and refund the charge. */
  async fail(evalRunId: string, error: string) {
    const run = await prisma.evalRun.findUnique({ where: { id: evalRunId } });
    if (!run) return;
    const moved = await prisma.evalRun.updateMany({
      where: { id: evalRunId, status: { in: ["PENDING", "RUNNING"] } },
      data: { status: "FAILED", error, completed_at: new Date() },
    });
    if (moved.count === 0) return;
    const charge = await prisma.creditLedger.findUnique({ where: { referenceId: `eval-charge-${evalRunId}` } });
    if (charge) await creditLedgerService.refundCharge(run.workspace_id, charge.amount, `eval-refund-${evalRunId}`);
    logger.error(`Eval run ${evalRunId} failed: ${error}`);
  },
};
