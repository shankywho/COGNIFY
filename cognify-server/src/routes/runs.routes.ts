import { Router } from "express";
import { z } from "zod";
import { Prisma, WorkflowRunStatus } from "@prisma/client";
import { authMiddleware } from "../middleware/auth.middleware";
import { workspaceAccess, hasWorkspaceAccess } from "../middleware/workspaceAccess.middleware";
import { prisma } from "../config/db";
import { buildGraph } from "../services/automation/runExecutor.service";

const router = Router();

const STATUSES = Object.values(WorkflowRunStatus) as [string, ...string[]];

const listQuery = z.object({
  status: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : []))
    .pipe(z.array(z.enum(STATUSES))),
  workflowId: z.string().min(1).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).optional(),
});

/**
 * GET /api/runs/workspace/:workspaceId
 *   ?status=FAILED,RUNNING&workflowId=&from=<ISO>&to=<ISO>&limit=25&cursor=<runId>
 * Runs across all workflows of a workspace, newest first. Pass the returned
 * nextCursor as cursor for the next page (null on the last page).
 */
router.get("/workspace/:workspaceId", authMiddleware, workspaceAccess, async (req, res) => {
  const parsed = listQuery.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ message: "Invalid filters", issues: parsed.error.issues });
  const { status, workflowId, from, to, limit, cursor } = parsed.data;
  const workspaceId = req.params.workspaceId as string;

  try {
    // Prisma returns an empty page for an unknown cursor; make that a 400 so a
    // stale or foreign cursor is not mistaken for "no more runs".
    if (cursor && !(await prisma.workflowRun.findFirst({ where: { id: cursor, workspaceId }, select: { id: true } }))) {
      return res.status(400).json({ message: "Invalid cursor" });
    }
    const where: Prisma.WorkflowRunWhereInput = {
      workspaceId,
      ...(status.length ? { status: { in: status as WorkflowRunStatus[] } } : {}),
      ...(workflowId ? { workflowId } : {}),
      ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
    };

    const rows = await prisma.workflowRun.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        status: true,
        trigger: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        totalTokens: true,
        totalCostUsd: true,
        error: true,
        workflow: { select: { id: true, name: true, definition: true } },
        steps: { select: { status: true } },
      },
    });

    const page = rows.slice(0, limit);
    res.json({
      runs: page.map(({ steps, workflow, ...r }) => ({
        ...r,
        workflow: { id: workflow.id, name: workflow.name },
        // Nodes in the workflow, so a run that stopped early reads e.g. 2/5, not 2/3.
        stepTotal: Array.isArray((workflow.definition as any)?.nodes) ? (workflow.definition as any).nodes.length : steps.length,
        durationMs: r.startedAt && r.completedAt ? r.completedAt.getTime() - r.startedAt.getTime() : null,
        steps: steps.reduce<Record<string, number>>((acc, s) => ({ ...acc, [s.status]: (acc[s.status] ?? 0) + 1 }), {}),
      })),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

/**
 * GET /api/runs/:runId
 * One run with its steps in graph order and the workflow's node names and
 * types, for the run view. Steps that have not started yet are listed as
 * NOT_STARTED so the timeline always shows the whole workflow.
 */
router.get("/:runId", authMiddleware, async (req, res) => {
  try {
    const run = await prisma.workflowRun.findUnique({
      where: { id: req.params.runId as string },
      include: { workflow: { select: { id: true, name: true, definition: true } }, steps: true },
    });
    if (!run) return res.status(404).json({ message: "Run not found" });
    if (!(await hasWorkspaceAccess(run.workspaceId, (req as any).userId))) {
      return res.status(403).json({ message: "Access denied to this workspace" });
    }

    const definition = run.workflow.definition as any;
    let order: string[];
    try {
      order = buildGraph(definition).order;
    } catch {
      order = (definition?.nodes ?? []).map((n: any) => n.id);
    }
    const nodes = new Map<string, any>((definition?.nodes ?? []).map((n: any) => [n.id, n]));
    const byNode = new Map(run.steps.map((s) => [s.nodeId, s]));

    const timeline = order.map((nodeId) => {
      const node = nodes.get(nodeId);
      const step = byNode.get(nodeId);
      return {
        nodeId,
        name: node?.data?.label || node?.name || nodeId,
        nodeType: (node?.type || step?.nodeType || "").replace(/Node$/, ""),
        status: step?.status ?? "NOT_STARTED",
        attempt: step?.attempt ?? 0,
        latencyMs: step?.latencyMs ?? null,
        model: step?.model ?? null,
        promptTokens: step?.promptTokens ?? null,
        completionTokens: step?.completionTokens ?? null,
        costUsd: step?.costUsd ?? null,
        input: step?.inputJson ?? null,
        output: step?.outputJson ?? null,
        error: step?.error ?? null,
        startedAt: step?.startedAt ?? null,
        completedAt: step?.completedAt ?? null,
      };
    });

    const { steps: _steps, workflow, traceContext: _trace, logs: _logs, ...rest } = run;
    res.json({ ...rest, workflow: { id: workflow.id, name: workflow.name }, timeline });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

export default router;
