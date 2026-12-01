import { prisma } from "../../config/db";
import { workflowExecQueue } from "../../queues/workflowQueue";
import { creditLedgerService, InsufficientCreditsError } from "../billing/creditLedger.service";
import { buildGraph, descendants } from "./runExecutor.service";
import { logger } from "../../config/logger";
import { positiveIntFromEnv } from "../../config/env";
import { injectTraceContext } from "../../config/tracing";

export class ServiceOverloadedError extends Error {
  readonly statusCode = 503;
  readonly retryAfter = 30;
  readonly queueDepth: number;
  readonly maxQueueDepth: number;

  constructor(queueDepth: number, maxQueueDepth: number) {
    super(`Workflow execution queue is overloaded (${queueDepth} >= ${maxQueueDepth})`);
    this.name = "ServiceOverloadedError";
    this.queueDepth = queueDepth;
    this.maxQueueDepth = maxQueueDepth;
  }
}

export class WorkflowNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message = "Workflow not found") {
    super(message);
    this.name = "WorkflowNotFoundError";
  }
}

export class NodeNotFoundError extends Error {
  readonly statusCode = 400;
  constructor(nodeId: string) {
    super(`Node with id "${nodeId}" not found in workflow definition`);
    this.name = "NodeNotFoundError";
  }
}

export interface DispatchWorkflowOptions {
  workflowId: string;
  userId: string;
  trigger?: "MANUAL" | "WEBHOOK" | "CRON" | "REPLAY";
  inputVariables?: Record<string, any>;
  idempotencyKey?: string;
  requestId?: string;
}

export interface ReplayWorkflowOptions {
  workflowId: string;
  runId: string;
  userId: string;
  fromNodeId?: string;
  inputVariables?: Record<string, any>;
  requestId?: string;
}

export interface DispatchResult {
  runId: string;
  status: string;
  duplicate?: boolean;
  idempotencyKey?: string;
  replayedFrom?: string;
  cachedStepsCount?: number;
}

/**
 * Deep WorkflowLifecycle Module.
 * Encapsulates the entire workflow execution lifecycle behind a small, robust interface:
 * - Queue backpressure load-shedding
 * - Atomic credit holds and reservation
 * - Idempotency deduplication and P2002 race handling
 * - Directed Acyclic Graph (DAG) topological step replay caching
 * - BullMQ execution job enqueueing
 */
export const workflowLifecycleService = {
  /**
   * Dispatches a new workflow run, enforcing backpressure, idempotency, and credit holds.
   */
  async dispatch(options: DispatchWorkflowOptions): Promise<DispatchResult> {
    const {
      workflowId,
      userId,
      trigger = "MANUAL",
      inputVariables = {},
      idempotencyKey,
      requestId,
    } = options;

    const workflow = await prisma.workflow.findUnique({
      where: { id: workflowId },
    });
    if (!workflow) {
      throw new WorkflowNotFoundError();
    }

    // 1. Idempotency Check: return existing run if key was previously dispatched
    if (idempotencyKey) {
      const existingRun = await prisma.workflowRun.findUnique({
        where: {
          workspaceId_idempotencyKey: {
            workspaceId: workflow.workspace_id,
            idempotencyKey,
          },
        },
      });

      if (existingRun) {
        logger.info(`Idempotent hit for key "${idempotencyKey}": returning existing run ${existingRun.id}`);
        return {
          runId: existingRun.id,
          status: existingRun.status,
          idempotencyKey,
          duplicate: true,
        };
      }
    }

    // 2. Backpressure check: shed load if queue exceeds capacity
    const MAX_QUEUE_DEPTH = positiveIntFromEnv("MAX_QUEUE_DEPTH", 1000);
    const waitingCount = await workflowExecQueue.getWaitingCount();
    if (waitingCount >= MAX_QUEUE_DEPTH) {
      logger.warn(
        `Load shedding triggered on workflow execution queue: ${waitingCount} waiting >= ${MAX_QUEUE_DEPTH}`
      );
      throw new ServiceOverloadedError(waitingCount, MAX_QUEUE_DEPTH);
    }

    // 3. Create WorkflowRun record with P2002 race recovery on unique idempotencyKey.
    // The run row must exist before credits are reserved: the ledger row references it.
    // Kept on the run so later jobs (approval resume) join the same trace.
    const traceContext = injectTraceContext();
    let run;
    try {
      run = await prisma.workflowRun.create({
        data: {
          workflowId,
          workspaceId: workflow.workspace_id,
          triggeredById: userId,
          status: "PENDING",
          idempotencyKey: idempotencyKey || null,
          trigger,
          input: (inputVariables ?? {}) as any,
          traceContext: traceContext as any,
          logs: [],
        },
      });
    } catch (createErr: any) {
      if (createErr.code === "P2002" && idempotencyKey) {
        const raceRun = await prisma.workflowRun.findUnique({
          where: {
            workspaceId_idempotencyKey: {
              workspaceId: workflow.workspace_id,
              idempotencyKey,
            },
          },
        });
        if (raceRun) {
          logger.info(`Concurrent idempotency race resolved for key "${idempotencyKey}": returning existing run ${raceRun.id}`);
          return {
            runId: raceRun.id,
            status: raceRun.status,
            idempotencyKey,
            duplicate: true,
          };
        }
      }
      throw createErr;
    }

    // 4. Atomically reserve credits for the run (ensures workspace balance >= 100)
    const RESERVED_CREDITS = 100;
    try {
      await creditLedgerService.reserveCredits(
        workflow.workspace_id,
        run.id,
        RESERVED_CREDITS,
        `reserve-${run.id}`
      );
    } catch (reserveErr: any) {
      await prisma.workflowRun.update({
        where: { id: run.id },
        data: { status: "FAILED", error: reserveErr.message, completedAt: new Date() },
      });
      throw reserveErr;
    }

    // 5. Enqueue execution job for background worker pool
    await workflowExecQueue.add(
      "run-workflow",
      {
        workflowId,
        runId: run.id,
        trigger,
        inputVariables,
        userId,
        workspaceId: workflow.workspace_id,
        requestId,
        reservedCredits: RESERVED_CREDITS,
        traceCarrier: traceContext,
      }
    );

    return {
      runId: run.id,
      status: "PENDING",
    };
  },

  /**
   * Replays a prior workflow run starting from a specific node, reusing cached upstream outputs.
   */
  async replay(options: ReplayWorkflowOptions): Promise<DispatchResult> {
    const { workflowId, runId, userId, fromNodeId, inputVariables = {}, requestId } = options;

    const workflow = await prisma.workflow.findUnique({
      where: { id: workflowId },
    });
    if (!workflow) {
      throw new WorkflowNotFoundError();
    }

    const originalRun = await prisma.workflowRun.findUnique({
      where: { id: runId },
      include: {
        steps: {
          orderBy: { createdAt: "asc" },
        },
      },
    });

    if (!originalRun || originalRun.workflowId !== workflowId) {
      throw new WorkflowNotFoundError("Original workflow run not found");
    }

    const graph = buildGraph(workflow.definition as any);

    // Default: resume from the step that failed in the original run.
    const startNodeId =
      fromNodeId ??
      graph.order.find((id) => originalRun.steps.some((s) => s.nodeId === id && s.status === "FAILED"));
    if (!startNodeId) {
      throw new NodeNotFoundError("(no failed step in the original run)");
    }
    if (!graph.nodes.has(startNodeId)) {
      throw new NodeNotFoundError(startNodeId);
    }

    // The start node and everything downstream of it run again; every other
    // step keeps its original result.
    const rerun = descendants(graph, startNodeId);
    const original = new Map(originalRun.steps.map((s) => [s.nodeId, s]));

    // Create new WorkflowRun record in PENDING status. A replay is a new run,
    // so it gets its own trace, rooted at the replay request.
    const replayTraceContext = injectTraceContext();
    const newRun = await prisma.workflowRun.create({
      data: {
        workflowId,
        workspaceId: workflow.workspace_id,
        triggeredById: userId,
        status: "PENDING",
        trigger: "REPLAY",
        input: (originalRun.input ?? inputVariables) as any,
        traceContext: replayTraceContext as any,
        logs: [],
      },
    });

    const upstreamStepsToCreate = [];
    for (const nodeId of graph.order) {
      const prev = original.get(nodeId);
      if (rerun.has(nodeId) || !prev) continue;
      if (prev.status === "COMPLETED" || prev.status === "CACHED") {
        upstreamStepsToCreate.push({
          runId: newRun.id,
          nodeId,
          nodeType: prev.nodeType,
          status: "CACHED" as const,
          inputJson: prev.inputJson as any,
          outputJson: prev.outputJson as any,
          outputText: prev.outputText,
          idempotencyKey: `${newRun.id}:${nodeId}`,
          attempt: 0,
          latencyMs: 0,
          promptTokens: 0,
          completionTokens: 0,
          completedAt: new Date(),
        });
      } else if (prev.status === "SKIPPED") {
        upstreamStepsToCreate.push({
          runId: newRun.id,
          nodeId,
          nodeType: prev.nodeType,
          status: "SKIPPED" as const,
          completedAt: new Date(),
        });
      }
    }

    if (upstreamStepsToCreate.length > 0) {
      await prisma.runStep.createMany({
        data: upstreamStepsToCreate,
      });
    }

    // Reserve discounted credits for replay
    const REPLAY_RESERVED_CREDITS = 50;
    const replayReserveRef = `reserve-replay-${newRun.id}`;
    try {
      await creditLedgerService.reserveCredits(
        workflow.workspace_id,
        newRun.id,
        REPLAY_RESERVED_CREDITS,
        replayReserveRef
      );
    } catch (reserveErr: any) {
      // Otherwise the run would sit in PENDING forever with no job to run it.
      await prisma.workflowRun.update({
        where: { id: newRun.id },
        data: { status: "FAILED", error: reserveErr.message, completedAt: new Date() },
      });
      throw reserveErr;
    }

    await workflowExecQueue.add(
      "run-workflow",
      {
        workflowId,
        runId: newRun.id,
        trigger: "REPLAY",
        fromNodeId: startNodeId,
        inputVariables,
        userId,
        workspaceId: workflow.workspace_id,
        requestId,
        reservedCredits: REPLAY_RESERVED_CREDITS,
        traceCarrier: replayTraceContext,
      }
    );

    return {
      runId: newRun.id,
      status: "PENDING",
      replayedFrom: startNodeId,
      cachedStepsCount: upstreamStepsToCreate.length,
    };
  },
};
