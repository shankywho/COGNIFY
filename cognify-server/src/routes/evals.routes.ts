import { Router } from "express";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.middleware";
import { workspaceAccess } from "../middleware/workspaceAccess.middleware";
import { workflowTriggerLimiter } from "../middleware/rateLimiter";
import { prisma } from "../config/db";
import { evalRunner, EvalValidationError, MAX_EVAL_CASES } from "../services/evals/evalRunner.service";
import { InsufficientCreditsError } from "../services/billing/creditLedger.service";

const router = Router();
const guard = [authMiddleware, workspaceAccess];

const caseSchema = z.object({
  input: z.string().trim().min(1).max(10000),
  expected: z.string().max(10000).nullish(),
  criteria: z.array(z.string().trim().min(1).max(500)).max(10).nullish(),
});
const casesSchema = z.array(caseSchema).max(MAX_EVAL_CASES);

const toCaseRows = (cases: z.infer<typeof casesSchema>) =>
  cases.map((c) => ({ input: c.input, expected: c.expected ?? null, criteria: c.criteria?.length ? c.criteria : undefined }));

function sendError(res: any, err: any) {
  if (err instanceof z.ZodError) return res.status(400).json({ message: "Invalid request", issues: err.issues });
  if (err instanceof EvalValidationError) return res.status(400).json({ message: err.message });
  if (err instanceof InsufficientCreditsError) return res.status(402).json({ message: err.message });
  return res.status(500).json({ message: err.message });
}

/** GET /api/evals/:workspaceId/datasets */
router.get("/:workspaceId/datasets", ...guard, async (req, res) => {
  try {
    const datasets = await prisma.evalDataset.findMany({
      where: { workspace_id: req.params.workspaceId as string },
      orderBy: { created_at: "desc" },
      include: { _count: { select: { cases: true, runs: true } } },
    });
    res.json(datasets);
  } catch (err) {
    sendError(res, err);
  }
});

/** POST /api/evals/:workspaceId/datasets — body: { name, description?, cases?: [{ input, expected?, criteria? }] } */
router.post("/:workspaceId/datasets", ...guard, async (req, res) => {
  try {
    const body = z
      .object({ name: z.string().trim().min(1).max(120), description: z.string().max(1000).nullish(), cases: casesSchema.optional() })
      .parse(req.body);
    const dataset = await prisma.evalDataset.create({
      data: {
        workspace_id: req.params.workspaceId as string,
        name: body.name,
        description: body.description ?? null,
        cases: { create: toCaseRows(body.cases ?? []) },
      },
      include: { cases: true },
    });
    res.status(201).json(dataset);
  } catch (err) {
    sendError(res, err);
  }
});

async function findDataset(workspaceId: string, datasetId: string) {
  return prisma.evalDataset.findFirst({ where: { id: datasetId, workspace_id: workspaceId } });
}

/** GET /api/evals/:workspaceId/datasets/:datasetId — dataset with its cases */
router.get("/:workspaceId/datasets/:datasetId", ...guard, async (req, res) => {
  try {
    const dataset = await prisma.evalDataset.findFirst({
      where: { id: req.params.datasetId as string, workspace_id: req.params.workspaceId as string },
      include: { cases: { orderBy: { created_at: "asc" } } },
    });
    if (!dataset) return res.status(404).json({ message: "Dataset not found" });
    res.json(dataset);
  } catch (err) {
    sendError(res, err);
  }
});

/** POST /api/evals/:workspaceId/datasets/:datasetId/cases — body: { cases: [...] } (append) */
router.post("/:workspaceId/datasets/:datasetId/cases", ...guard, async (req, res) => {
  try {
    const dataset = await findDataset(req.params.workspaceId as string, req.params.datasetId as string);
    if (!dataset) return res.status(404).json({ message: "Dataset not found" });
    const cases = casesSchema.parse(req.body?.cases);
    const existing = await prisma.evalCase.count({ where: { dataset_id: dataset.id } });
    if (existing + cases.length > MAX_EVAL_CASES) {
      return res.status(400).json({ message: `Datasets are limited to ${MAX_EVAL_CASES} cases` });
    }
    await prisma.evalCase.createMany({ data: toCaseRows(cases).map((c) => ({ ...c, dataset_id: dataset.id })) });
    res.status(201).json({ added: cases.length });
  } catch (err) {
    sendError(res, err);
  }
});

/** DELETE /api/evals/:workspaceId/datasets/:datasetId/cases/:caseId */
router.delete("/:workspaceId/datasets/:datasetId/cases/:caseId", ...guard, async (req, res) => {
  try {
    const dataset = await findDataset(req.params.workspaceId as string, req.params.datasetId as string);
    if (!dataset) return res.status(404).json({ message: "Dataset not found" });
    const deleted = await prisma.evalCase.deleteMany({ where: { id: req.params.caseId as string, dataset_id: dataset.id } });
    if (deleted.count === 0) return res.status(404).json({ message: "Case not found" });
    res.status(204).end();
  } catch (err) {
    sendError(res, err);
  }
});

const runSummary = {
  prompt_version: { select: { id: true, version: true, title: true, model: true, prompt: { select: { id: true, name: true } } } },
  dataset: { select: { id: true, name: true } },
};

/** GET /api/evals/:workspaceId/runs?datasetId= */
router.get("/:workspaceId/runs", ...guard, async (req, res) => {
  try {
    const datasetId = typeof req.query.datasetId === "string" ? req.query.datasetId : undefined;
    const runs = await prisma.evalRun.findMany({
      where: { workspace_id: req.params.workspaceId as string, ...(datasetId ? { dataset_id: datasetId } : {}) },
      orderBy: { created_at: "desc" },
      take: 100,
      include: runSummary,
    });
    res.json(runs);
  } catch (err) {
    sendError(res, err);
  }
});

/** POST /api/evals/:workspaceId/runs — body: { datasetId, promptVersionId, scorer, judgeModel? } */
router.post("/:workspaceId/runs", ...guard, workflowTriggerLimiter, async (req, res) => {
  try {
    const body = z
      .object({
        datasetId: z.string().min(1),
        promptVersionId: z.string().min(1),
        scorer: z.string().min(1),
        judgeModel: z.string().nullish(),
      })
      .parse(req.body);
    const run = await evalRunner.create({ workspaceId: req.params.workspaceId as string, ...body });
    res.status(202).json(run);
  } catch (err) {
    sendError(res, err);
  }
});

/** GET /api/evals/:workspaceId/runs/:runId — run with per-case results */
router.get("/:workspaceId/runs/:runId", ...guard, async (req, res) => {
  try {
    const run = await prisma.evalRun.findFirst({
      where: { id: req.params.runId as string, workspace_id: req.params.workspaceId as string },
      include: { ...runSummary, results: { include: { case: true }, orderBy: { created_at: "asc" } } },
    });
    if (!run) return res.status(404).json({ message: "Eval run not found" });
    res.json(run);
  } catch (err) {
    sendError(res, err);
  }
});

/**
 * GET /api/evals/:workspaceId/compare?a=<runId>&b=<runId>
 * Two runs on the same dataset, side by side: both run summaries and, per
 * case, each run's output, score and pass/fail. "changed" marks cases whose
 * pass/fail differs between the runs.
 */
router.get("/:workspaceId/compare", ...guard, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string;
    const ids = [req.query.a, req.query.b];
    if (ids.some((id) => typeof id !== "string" || !id)) return res.status(400).json({ message: "a and b run ids are required" });
    const [a, b] = await Promise.all(
      ids.map((id) =>
        prisma.evalRun.findFirst({
          where: { id: id as string, workspace_id: workspaceId },
          include: { ...runSummary, results: true },
        })
      )
    );
    if (!a || !b) return res.status(404).json({ message: "Eval run not found" });
    if (a.dataset_id !== b.dataset_id) return res.status(400).json({ message: "Runs must use the same dataset" });

    const cases = await prisma.evalCase.findMany({ where: { dataset_id: a.dataset_id }, orderBy: { created_at: "asc" } });
    const byCase = (run: typeof a) => new Map(run.results.map((r) => [r.case_id, r]));
    const ra = byCase(a);
    const rb = byCase(b);
    const strip = ({ results: _r, ...run }: typeof a) => run;

    res.json({
      a: strip(a),
      b: strip(b),
      cases: cases.map((c) => {
        const x = ra.get(c.id) ?? null;
        const y = rb.get(c.id) ?? null;
        return { case: c, a: x, b: y, changed: (x?.passed ?? null) !== (y?.passed ?? null) };
      }),
    });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
