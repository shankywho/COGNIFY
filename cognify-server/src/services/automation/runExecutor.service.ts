import { Prisma, RunStep, RunStepStatus } from "@prisma/client";
import { prisma } from "../../config/db";
import { logger } from "../../config/logger";
import { creditLedgerService } from "../billing/creditLedger.service";
import { runEventsService } from "../realtime/runEvents.service";
import { stepExecutor, WorkflowNode } from "./stepExecutor.service";

/**
 * Durable run executor.
 *
 * All run state lives in Postgres (workflow_runs + run_steps), never in the
 * worker's memory. execute() can be called any number of times for the same
 * run (BullMQ retry, stalled job picked up after a worker crash): steps that
 * already reached a terminal state are reused, never executed again.
 *
 * Errors thrown by a step fail the run. Any other error (database, Redis)
 * propagates so BullMQ retries the job, which resumes from persisted state.
 */

const DONE: RunStepStatus[] = ["COMPLETED", "CACHED", "SKIPPED"];
const HAS_OUTPUT: RunStepStatus[] = ["COMPLETED", "CACHED"];

export class StepFailedError extends Error {
  constructor(public nodeId: string, message: string) {
    super(message);
    this.name = "StepFailedError";
  }
}

export class InvalidWorkflowGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidWorkflowGraphError";
  }
}

export interface GraphEdge {
  id?: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  label?: string;
  data?: Record<string, any>;
}

export interface WorkflowGraph {
  nodes: Map<string, WorkflowNode>;
  incoming: Map<string, GraphEdge[]>;
  order: string[];
}

/** Validates the definition (known endpoints, no cycles) and indexes it. */
export function buildGraph(definition: { nodes?: WorkflowNode[]; edges?: GraphEdge[] }): WorkflowGraph {
  const nodeList = definition?.nodes || [];
  if (nodeList.length === 0) throw new InvalidWorkflowGraphError("Workflow has no nodes");

  const nodes = new Map(nodeList.map((n) => [n.id, n]));
  const incoming = new Map<string, GraphEdge[]>(nodeList.map((n) => [n.id, []]));
  const outgoing = new Map<string, string[]>(nodeList.map((n) => [n.id, []]));

  for (const e of definition.edges || []) {
    if (!nodes.has(e.source) || !nodes.has(e.target)) {
      throw new InvalidWorkflowGraphError(`Edge ${e.source} -> ${e.target} references an unknown node`);
    }
    incoming.get(e.target)!.push(e);
    outgoing.get(e.source)!.push(e.target);
  }

  // Kahn's algorithm: rejects cycles and gives a stable order for reporting.
  const indegree = new Map([...incoming].map(([id, es]) => [id, es.length]));
  const queue = nodeList.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of outgoing.get(id)!) {
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (order.length !== nodeList.length) throw new InvalidWorkflowGraphError("Workflow graph contains a cycle");

  return { nodes, incoming, order };
}

/** Text handed to root nodes, derived from the trigger input. */
export function runInputText(input: any): string {
  if (typeof input === "string") return input;
  if (input?.message) return String(input.message);
  if (input?.webhookPayload?.message) return String(input.webhookPayload.message);
  if (input && typeof input === "object" && Object.keys(input).length > 0) return JSON.stringify(input);
  return "Triggered workflow execution context";
}

function outputTextOf(result: { output: string; outputJson?: any }): string {
  return typeof result.output === "string" ? result.output : JSON.stringify(result.output);
}

type StepMap = Map<string, RunStep>;

/**
 * Decides whether a node can run now.
 * - "wait": some parent is not finished yet.
 * - "skip": no incoming edge is active (every parent was skipped).
 * - "run":  root node, or at least one active parent and all parents finished.
 */
export function nodeReadiness(
  nodeId: string,
  graph: WorkflowGraph,
  steps: StepMap
): { state: "wait" | "skip" | "run"; activeParents: string[] } {
  const edges = graph.incoming.get(nodeId)!;
  if (edges.length === 0) return { state: "run", activeParents: [] };

  const activeParents: string[] = [];
  for (const e of edges) {
    const parent = steps.get(e.source);
    if (!parent || !DONE.includes(parent.status)) return { state: "wait", activeParents: [] };
    if (isEdgeActive(e, graph, parent)) activeParents.push(e.source);
  }
  return activeParents.length > 0 ? { state: "run", activeParents } : { state: "skip", activeParents };
}

/** Branch an edge belongs to when it leaves a condition node: "true", "false" or undefined. */
export function edgeBranch(edge: GraphEdge): "true" | "false" | undefined {
  const raw = edge.sourceHandle ?? edge.data?.branch ?? edge.label;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const v = String(raw).trim().toLowerCase();
  if (["true", "yes", "pass", "then"].includes(v)) return "true";
  if (["false", "no", "fail", "else"].includes(v)) return "false";
  return undefined;
}

/**
 * An edge carries data only if its source produced output. Edges out of a
 * condition node are active only on the matching branch; an unlabeled edge
 * counts as the "true" branch.
 */
export function isEdgeActive(edge: GraphEdge, graph: WorkflowGraph, parent: RunStep): boolean {
  if (!HAS_OUTPUT.includes(parent.status)) return false;
  const source = graph.nodes.get(edge.source)!;
  if ((source.type || "").replace(/Node$/, "").toLowerCase() !== "condition") return true;
  const met = (parent.outputJson as any)?.conditionMet === true;
  return (edgeBranch(edge) ?? "true") === (met ? "true" : "false");
}

/** Input text for a node: the run input for roots, the parent's output, or a JSON map for joins. */
function nodeInput(activeParents: string[], steps: StepMap, runInput: string): string {
  if (activeParents.length === 0) return runInput;
  if (activeParents.length === 1) return steps.get(activeParents[0])!.outputText ?? "";
  const joined: Record<string, string> = {};
  for (const id of activeParents) joined[id] = steps.get(id)!.outputText ?? "";
  return JSON.stringify(joined);
}

export interface ExecuteOptions {
  runId: string;
  reservedCredits?: number;
}

export const runExecutor = {
  async execute({ runId, reservedCredits = 100 }: ExecuteOptions): Promise<{ status: string }> {
    const run = await prisma.workflowRun.findUnique({ where: { id: runId }, include: { workflow: true } });
    if (!run) throw new Error(`Run ${runId} not found`);
    if (["COMPLETED", "FAILED", "CANCELLED", "WAITING"].includes(run.status)) {
      logger.info(`Run ${runId} is ${run.status}; nothing to execute`);
      return { status: run.status };
    }

    const ctx = { runId, workflowId: run.workflowId, workspaceId: run.workspaceId };
    const userId = run.triggeredById || "";

    const claimed = await prisma.workflowRun.updateMany({
      where: { id: runId, status: { in: ["PENDING", "RUNNING"] } },
      data: { status: "RUNNING", startedAt: run.startedAt ?? new Date() },
    });
    if (claimed.count === 0) return { status: "UNCHANGED" };
    if (run.status === "PENDING") {
      await runEventsService.publish({ type: "run:started", ...ctx, status: "RUNNING" });
    }

    let graph: WorkflowGraph;
    try {
      graph = buildGraph(run.workflow.definition as any);
    } catch (err: any) {
      await this.finishFailed(ctx, reservedCredits, err.message);
      return { status: "FAILED" };
    }

    const runInput = runInputText(run.input);
    const steps: StepMap = new Map(
      (await prisma.runStep.findMany({ where: { runId } })).map((s) => [s.nodeId, s])
    );

    try {
      for (;;) {
        const runnable: { node: WorkflowNode; activeParents: string[] }[] = [];
        let skipped = false;
        for (const id of graph.order) {
          const existing = steps.get(id);
          if (existing && DONE.includes(existing.status)) continue;
          const { state, activeParents } = nodeReadiness(id, graph, steps);
          if (state === "skip") {
            steps.set(id, await this.recordSkipped(ctx, graph.nodes.get(id)!));
            skipped = true;
          } else if (state === "run") {
            runnable.push({ node: graph.nodes.get(id)!, activeParents });
          }
        }
        if (runnable.length === 0) {
          if (skipped) continue; // a skip can make children skippable too
          break;
        }

        // Independent branches run in parallel.
        const results = await Promise.allSettled(
          runnable.map(({ node, activeParents }) =>
            this.runStep(ctx, userId, node, nodeInput(activeParents, steps, runInput), steps.get(node.id))
          )
        );
        const infraError = results.find((r) => r.status === "rejected" && !(r.reason instanceof StepFailedError));
        if (infraError) throw (infraError as PromiseRejectedResult).reason;
        results.forEach((r, i) => {
          if (r.status === "fulfilled") steps.set(runnable[i].node.id, r.value);
        });
        const stepFailure = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
        if (stepFailure) throw stepFailure.reason;
      }
    } catch (err) {
      if (err instanceof StepFailedError) {
        await this.finishFailed(ctx, reservedCredits, err.message);
        return { status: "FAILED" };
      }
      throw err; // infrastructure error: BullMQ retries and we resume from Postgres
    }

    const unfinished = graph.order.filter((id) => !DONE.includes(steps.get(id)?.status as RunStepStatus));
    if (unfinished.length > 0) {
      await this.finishFailed(ctx, reservedCredits, `Run stalled with unfinished steps: ${unfinished.join(", ")}`);
      return { status: "FAILED" };
    }
    await this.finishCompleted(ctx, reservedCredits);
    return { status: "COMPLETED" };
  },

  /** Runs one node and persists its outcome. Never re-runs a step that already finished. */
  async runStep(
    ctx: { runId: string; workflowId: string; workspaceId: string },
    userId: string,
    node: WorkflowNode,
    input: string,
    existing?: RunStep
  ): Promise<RunStep> {
    const idempotencyKey = `${ctx.runId}:${node.id}`;
    const inputJson = { input };
    const step = await prisma.runStep.upsert({
      where: { runId_nodeId: { runId: ctx.runId, nodeId: node.id } },
      create: {
        runId: ctx.runId,
        nodeId: node.id,
        nodeType: node.type,
        status: "RUNNING",
        inputJson,
        idempotencyKey,
        attempt: 1,
        startedAt: new Date(),
      },
      // A RUNNING row here means a previous worker died mid-step.
      update: {
        status: "RUNNING",
        inputJson,
        attempt: (existing?.attempt ?? 0) + 1,
        error: null,
        startedAt: new Date(),
      },
    });

    await runEventsService.publish({
      type: "step:started",
      ...ctx,
      nodeId: node.id,
      nodeType: node.type,
      attempt: step.attempt,
      inputJson,
      status: "RUNNING",
    });

    const started = Date.now();
    let result;
    try {
      result = await stepExecutor.executeStep(node, input, userId, ctx.workspaceId);
    } catch (err: any) {
      const message = err?.message || "Step execution failed";
      const latencyMs = Date.now() - started;
      await prisma.runStep.update({
        where: { id: step.id },
        data: { status: "FAILED", error: message, latencyMs, completedAt: new Date() },
      });
      await runEventsService.publish({
        type: "step:failed",
        ...ctx,
        nodeId: node.id,
        nodeType: node.type,
        status: "FAILED",
        error: message,
        latencyMs,
      });
      throw new StepFailedError(node.id, `Step "${node.name || node.id}" failed: ${message}`);
    }

    const latencyMs = Date.now() - started;
    const outputJson = (result.outputJson ?? { output: result.output }) as Prisma.InputJsonValue;
    const done = await prisma.runStep.update({
      where: { id: step.id },
      data: {
        status: "COMPLETED",
        outputJson,
        outputText: outputTextOf(result),
        latencyMs,
        promptTokens: result.promptTokens || 0,
        completionTokens: result.completionTokens || 0,
        completedAt: new Date(),
      },
    });
    await runEventsService.publish({
      type: "step:completed",
      ...ctx,
      nodeId: node.id,
      nodeType: node.type,
      status: "COMPLETED",
      outputJson,
      latencyMs,
      promptTokens: done.promptTokens ?? 0,
      completionTokens: done.completionTokens ?? 0,
    });
    return done;
  },

  async recordSkipped(ctx: { runId: string; workflowId: string; workspaceId: string }, node: WorkflowNode) {
    const step = await prisma.runStep.upsert({
      where: { runId_nodeId: { runId: ctx.runId, nodeId: node.id } },
      create: { runId: ctx.runId, nodeId: node.id, nodeType: node.type, status: "SKIPPED", completedAt: new Date() },
      update: { status: "SKIPPED", completedAt: new Date() },
    });
    await runEventsService.publish({
      type: "step:completed",
      ...ctx,
      nodeId: node.id,
      nodeType: node.type,
      status: "SKIPPED",
      latencyMs: 0,
    });
    return step;
  },

  async totals(runId: string) {
    const agg = await prisma.runStep.aggregate({
      where: { runId, status: "COMPLETED" },
      _sum: { promptTokens: true, completionTokens: true },
    });
    const promptTokens = agg._sum.promptTokens ?? 0;
    const completionTokens = agg._sum.completionTokens ?? 0;
    const totalTokens = promptTokens + completionTokens;
    const totalCostUsd = (promptTokens * 0.0015 + completionTokens * 0.002) / 1000;
    return { totalTokens, totalCostUsd };
  },

  async latency(runId: string) {
    const run = await prisma.workflowRun.findUnique({ where: { id: runId }, select: { startedAt: true } });
    return run?.startedAt ? Date.now() - run.startedAt.getTime() : 0;
  },

  /** RUNNING -> COMPLETED exactly once, then settle credits. */
  async finishCompleted(ctx: { runId: string; workflowId: string; workspaceId: string }, reservedCredits: number) {
    const { totalTokens, totalCostUsd } = await this.totals(ctx.runId);
    const latencyMs = await this.latency(ctx.runId);
    const moved = await prisma.workflowRun.updateMany({
      where: { id: ctx.runId, status: "RUNNING" },
      data: { status: "COMPLETED", completedAt: new Date(), latency_ms: latencyMs, totalTokens, totalCostUsd },
    });
    if (moved.count === 0) return;
    await creditLedgerService.settleRunCredits(
      ctx.workspaceId,
      ctx.runId,
      reservedCredits,
      Math.max(1, Math.ceil(totalTokens / 10))
    );
    await runEventsService.publish({
      type: "run:completed",
      ...ctx,
      status: "COMPLETED",
      latencyMs,
      totalTokens,
      totalCostUsd,
    });
    logger.info(`Workflow run ${ctx.runId} completed in ${latencyMs}ms`);
  },

  /** Moves a live run to FAILED exactly once, then refunds the reservation. */
  async finishFailed(
    ctx: { runId: string; workflowId: string; workspaceId: string },
    reservedCredits: number,
    error: string
  ) {
    const { totalTokens, totalCostUsd } = await this.totals(ctx.runId);
    const latencyMs = await this.latency(ctx.runId);
    const moved = await prisma.workflowRun.updateMany({
      where: { id: ctx.runId, status: { in: ["PENDING", "RUNNING", "WAITING"] } },
      data: { status: "FAILED", completedAt: new Date(), error, latency_ms: latencyMs, totalTokens, totalCostUsd },
    });
    if (moved.count === 0) return;
    await creditLedgerService.refundReservation(ctx.workspaceId, ctx.runId, reservedCredits);
    await runEventsService.publish({
      type: "run:failed",
      ...ctx,
      status: "FAILED",
      error,
      latencyMs,
      totalTokens,
      totalCostUsd,
    });
    logger.error(`Workflow run ${ctx.runId} failed: ${error}`);
  },
};
