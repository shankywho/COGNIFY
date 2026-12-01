import { Prisma, RunStep, RunStepStatus } from "@prisma/client";
import { prisma } from "../../config/db";
import { logger } from "../../config/logger";
import { withSpan } from "../../config/tracing";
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

/**
 * Checks a workflow definition before it is saved. Returns a message for the
 * first problem found, or null. An empty workflow (no nodes) is allowed so a
 * new workflow can be saved before it is built.
 */
export function validateDefinition(definition: unknown): string | null {
  if (definition === null || typeof definition !== "object") return "definition must be an object with nodes and edges";
  const { nodes = [], edges = [] } = definition as { nodes?: unknown; edges?: unknown };
  if (!Array.isArray(nodes) || !Array.isArray(edges)) return "nodes and edges must be arrays";
  if (nodes.length === 0) return edges.length ? "edges need nodes" : null;
  const ids = new Set<string>();
  for (const n of nodes as any[]) {
    if (!n || typeof n.id !== "string" || !n.id) return "every node needs a string id";
    if (ids.has(n.id)) return `duplicate node id "${n.id}"`;
    ids.add(n.id);
    const problem = policyProblem(n);
    if (problem) return problem;
  }
  for (const e of edges as any[]) {
    if (!e || typeof e.source !== "string" || typeof e.target !== "string") return "every edge needs a source and a target";
    if (e.source === e.target) return `node "${e.source}" cannot connect to itself`;
  }
  try {
    buildGraph(definition as any);
  } catch (err: any) {
    return err.message;
  }
  return null;
}

/** The node itself plus every node reachable from it. */
export function descendants(graph: WorkflowGraph, nodeId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const [target, edges] of graph.incoming) {
    for (const e of edges) children.set(e.source, [...(children.get(e.source) || []), target]);
  }
  const seen = new Set<string>([nodeId]);
  const stack = [nodeId];
  while (stack.length) {
    for (const next of children.get(stack.pop()!) || []) {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return seen;
}

/** Text handed to root nodes, derived from the trigger input. */
export function isApprovalNode(node: WorkflowNode): boolean {
  return (node.type || "").replace(/Node$/, "").toLowerCase() === "approval";
}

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

export interface StepPolicy {
  maxAttempts: number;
  backoffMs: number;
  backoff: "exponential" | "fixed";
  timeoutMs: number;
}

const RETRYABLE_TYPES = ["ai", "agent", "http", "action"];

/**
 * Limits on per-step policy. Without them a step could retry a failing HTTP
 * call a million times, and exponential backoff past ~2^31 ms overflows
 * Node's timer, which then fires after ~1 ms: back-to-back requests.
 */
export const POLICY_LIMITS = {
  maxAttempts: { min: 1, max: 10 },
  timeoutMs: { min: 100, max: 300_000 },
  backoffMs: { min: 0, max: 60_000 },
} as const;

const clamp = (v: number, { min, max }: { min: number; max: number }, fallback: number) =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

function nodeConfig(node: WorkflowNode): any {
  return { ...(node as any).data, ...(node.config || {}) };
}

/** Per-step policy from node config (config.retry, config.timeoutMs) with type-based defaults, within POLICY_LIMITS. */
export function stepPolicy(node: WorkflowNode): StepPolicy {
  const type = (node.type || "").replace(/Node$/, "").toLowerCase();
  const cfg = nodeConfig(node);
  const retry = cfg.retry || {};
  const defaultAttempts = RETRYABLE_TYPES.includes(type) ? 3 : 1;
  const defaultTimeout = type === "ai" || type === "agent" ? 60000 : RETRYABLE_TYPES.includes(type) ? 30000 : 10000;
  return {
    maxAttempts: Math.round(clamp(Number(retry.maxAttempts ?? defaultAttempts), POLICY_LIMITS.maxAttempts, defaultAttempts)),
    backoffMs: clamp(Number(retry.backoffMs ?? 500), POLICY_LIMITS.backoffMs, 500),
    backoff: retry.backoff === "fixed" ? "fixed" : "exponential",
    timeoutMs: clamp(Number(cfg.timeoutMs ?? defaultTimeout), POLICY_LIMITS.timeoutMs, defaultTimeout),
  };
}

/** Out-of-range retry/timeout settings on a node, or null. Used when a workflow is saved. */
export function policyProblem(node: WorkflowNode): string | null {
  const cfg = nodeConfig(node);
  const checks: [string, unknown, { min: number; max: number }][] = [
    ["retry.maxAttempts", cfg.retry?.maxAttempts, POLICY_LIMITS.maxAttempts],
    ["retry.backoffMs", cfg.retry?.backoffMs, POLICY_LIMITS.backoffMs],
    ["timeoutMs", cfg.timeoutMs, POLICY_LIMITS.timeoutMs],
  ];
  for (const [name, value, { min, max }] of checks) {
    if (value === undefined || value === null) continue;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) return `node "${node.id}": ${name} must be between ${min} and ${max}`;
  }
  return null;
}

export function backoffDelay(policy: StepPolicy, attempt: number): number {
  const delay = policy.backoff === "fixed" ? policy.backoffMs : policy.backoffMs * 2 ** (attempt - 1);
  return Math.min(delay, POLICY_LIMITS.backoffMs.max);
}

export class StepTimeoutError extends Error {
  constructor(nodeId: string, ms: number) {
    super(`Step ${nodeId} timed out after ${ms}ms`);
    this.name = "StepTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, nodeId: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StepTimeoutError(nodeId, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Credits charged for a completed run: 1 per 10 tokens, at least 1, and never
 * more than was reserved. The reservation is the only balance check, so
 * charging past it could take the workspace below zero.
 */
export function runCharge(totalTokens: number, reserved: number, runId?: string): number {
  const actual = Math.max(1, Math.ceil(totalTokens / 10));
  if (actual > reserved) {
    logger.warn(`Run ${runId ?? ""} used ${actual} credits of tokens; charging the reserved ${reserved}`);
    return reserved;
  }
  return actual;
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
      // A previous attempt may have finished the run but crashed before its
      // ledger write; both ledger operations are idempotent, so redo them.
      await this.reconcileCredits(run);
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
        // Stop if the run was cancelled, or failed by a rejected approval.
        const live = await this.runStatus(runId);
        if (live !== "RUNNING") return { status: live };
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
          runnable.map(({ node, activeParents }) => {
            const input = nodeInput(activeParents, steps, runInput);
            return isApprovalNode(node)
              ? this.pauseForApproval(ctx, node, input)
              : this.runStep(ctx, userId, node, input, steps.get(node.id));
          })
        );
        const infraError = results.find((r) => r.status === "rejected" && !(r.reason instanceof StepFailedError));
        if (infraError) throw (infraError as PromiseRejectedResult).reason;
        results.forEach((r, i) => {
          if (r.status === "fulfilled" && r.value) steps.set(runnable[i].node.id, r.value);
        });
        const stepFailure = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
        if (stepFailure) throw stepFailure.reason;

        const approvalIds = runnable.filter(({ node }) => isApprovalNode(node)).map(({ node }) => node.id);
        if (approvalIds.length > 0 && (await this.parkForApproval(ctx, approvalIds, steps))) {
          return { status: "WAITING" };
        }
      }
    } catch (err) {
      if (err instanceof StepFailedError) {
        await this.finishFailed(ctx, reservedCredits, err.message);
        return { status: "FAILED" };
      }
      throw err; // infrastructure error: BullMQ retries and we resume from Postgres
    }

    const live = await this.runStatus(runId);
    if (live !== "RUNNING") return { status: live };
    const unfinished = graph.order.filter((id) => !DONE.includes(steps.get(id)?.status as RunStepStatus));
    if (unfinished.length > 0) {
      await this.finishFailed(ctx, reservedCredits, `Run stalled with unfinished steps: ${unfinished.join(", ")}`);
      return { status: "FAILED" };
    }
    await this.finishCompleted(ctx, reservedCredits);
    return { status: "COMPLETED" };
  },

  /**
   * Runs one node with its retry/timeout policy and persists the outcome.
   * Never re-runs a step that already finished. Returns null if the run was
   * cancelled between attempts.
   */
  async runStep(
    ctx: { runId: string; workflowId: string; workspaceId: string },
    userId: string,
    node: WorkflowNode,
    input: string,
    existing?: RunStep
  ): Promise<RunStep | null> {
    const policy = stepPolicy(node);
    const idempotencyKey = `${ctx.runId}:${node.id}`;
    const inputJson = { input };
    // A RUNNING row here means a previous worker died mid-step: that counts as an attempt.
    const firstAttempt = (existing?.attempt ?? 0) + 1;
    const lastAttempt = Math.max(policy.maxAttempts, firstAttempt);

    for (let attempt = firstAttempt; ; attempt++) {
      const step = await prisma.runStep.upsert({
        where: { runId_nodeId: { runId: ctx.runId, nodeId: node.id } },
        create: {
          runId: ctx.runId,
          nodeId: node.id,
          nodeType: node.type,
          status: "RUNNING",
          inputJson,
          idempotencyKey,
          attempt,
          startedAt: new Date(),
        },
        update: { status: "RUNNING", inputJson, attempt, error: null, startedAt: new Date() },
      });

      await runEventsService.publish({
        type: "step:started",
        ...ctx,
        nodeId: node.id,
        nodeType: node.type,
        attempt,
        inputJson,
        status: "RUNNING",
      });

      const started = Date.now();
      let result;
      try {
        result = await withSpan(
          `step ${node.id}`,
          { "cognify.run_id": ctx.runId, "cognify.node_id": node.id, "cognify.node_type": node.type, "cognify.attempt": attempt },
          async (span) => {
            const r = await withTimeout(
              stepExecutor.executeStep(node, input, userId, ctx.workspaceId, { idempotencyKey, runId: ctx.runId }),
              policy.timeoutMs,
              node.id
            );
            if (r.model) span.setAttribute("gen_ai.request.model", r.model);
            span.setAttribute("gen_ai.usage.input_tokens", r.promptTokens || 0);
            span.setAttribute("gen_ai.usage.output_tokens", r.completionTokens || 0);
            return r;
          }
        );
      } catch (err: any) {
        const message = err?.message || "Step execution failed";
        const latencyMs = Date.now() - started;
        const final = attempt >= lastAttempt || err?.retryable === false;
        await prisma.runStep.update({
          where: { id: step.id },
          data: { status: "FAILED", error: message, latencyMs, completedAt: new Date() },
        });
        await runEventsService.publish({
          type: "step:failed",
          ...ctx,
          nodeId: node.id,
          nodeType: node.type,
          attempt,
          status: final ? "FAILED" : "RETRYING",
          error: message,
          latencyMs,
        });
        if (final) {
          throw new StepFailedError(
            node.id,
            `Step "${node.name || node.id}" failed after ${attempt} attempt(s): ${message}`
          );
        }
        logger.warn(`Step ${node.id} attempt ${attempt}/${lastAttempt} failed: ${message}. Retrying.`);
        await sleep(backoffDelay(policy, attempt));
        if ((await this.runStatus(ctx.runId)) !== "RUNNING") return null;
        continue;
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
          model: result.model ?? null,
          costUsd: result.costUsd ?? null,
          completedAt: new Date(),
        },
      });
      await runEventsService.publish({
        type: "step:completed",
        ...ctx,
        nodeId: node.id,
        nodeType: node.type,
        attempt,
        status: "COMPLETED",
        outputJson,
        latencyMs,
        promptTokens: done.promptTokens ?? 0,
        completionTokens: done.completionTokens ?? 0,
      });
      return done;
    }
  },

  /** Records that a human-approval node is waiting for a decision. */
  async pauseForApproval(
    ctx: { runId: string; workflowId: string; workspaceId: string },
    node: WorkflowNode,
    input: string
  ): Promise<RunStep> {
    const step = await prisma.runStep.upsert({
      where: { runId_nodeId: { runId: ctx.runId, nodeId: node.id } },
      create: {
        runId: ctx.runId,
        nodeId: node.id,
        nodeType: node.type,
        status: "WAITING_APPROVAL",
        inputJson: { input },
        idempotencyKey: `${ctx.runId}:${node.id}`,
        startedAt: new Date(),
      },
      update: { status: "WAITING_APPROVAL", inputJson: { input } },
    });
    await runEventsService.publish({
      type: "step:waiting",
      ...ctx,
      nodeId: node.id,
      nodeType: node.type,
      status: "WAITING_APPROVAL",
      inputJson: { input },
    });
    return step;
  },

  /**
   * Records a decision on a waiting approval node. Approving passes the
   * node's input through and resumes the run; rejecting fails the run.
   * Returns false if the step is not waiting (already decided, or no such step).
   */
  async decideApproval(opts: {
    runId: string;
    nodeId: string;
    approved: boolean;
    userId: string;
    comment?: string;
  }): Promise<boolean> {
    const { runId, nodeId, approved, userId, comment } = opts;
    const step = await prisma.runStep.findUnique({ where: { runId_nodeId: { runId, nodeId } } });
    const run = await prisma.workflowRun.findUnique({ where: { id: runId } });
    // RUNNING: the step is waiting but other steps of the same wave are still
    // executing; the executor picks the decision up when the wave ends.
    if (!step || !run || step.status !== "WAITING_APPROVAL" || !["WAITING", "RUNNING"].includes(run.status)) {
      return false;
    }

    const decision = { approved, decidedBy: userId, comment: comment ?? null, decidedAt: new Date().toISOString() };
    const decided = await prisma.runStep.updateMany({
      where: { id: step.id, status: "WAITING_APPROVAL" },
      data: approved
        ? {
            status: "COMPLETED",
            outputJson: decision,
            outputText: (step.inputJson as any)?.input ?? "",
            completedAt: new Date(),
            latencyMs: step.startedAt ? Date.now() - step.startedAt.getTime() : null,
          }
        : { status: "FAILED", outputJson: decision, error: `Rejected${comment ? `: ${comment}` : ""}`, completedAt: new Date() },
    });
    if (decided.count === 0) return false;

    const ctx = { runId, workflowId: run.workflowId, workspaceId: run.workspaceId };
    await runEventsService.publish({
      type: approved ? "step:completed" : "step:failed",
      ...ctx,
      nodeId,
      nodeType: step.nodeType,
      status: approved ? "COMPLETED" : "FAILED",
      outputJson: decision,
    });

    const reserve = await prisma.creditLedger.findFirst({ where: { runId, type: "RESERVE" } });
    const reservedCredits = reserve?.amount ?? 100;
    if (!approved) {
      await this.finishFailed(ctx, reservedCredits, `Approval step "${nodeId}" was rejected`);
      return true;
    }

    const resumed = await prisma.workflowRun.updateMany({ where: { id: runId, status: "WAITING" }, data: { status: "RUNNING" } });
    if (resumed.count > 0) {
      const { workflowExecQueue } = await import("../../queues/workflowQueue");
      await workflowExecQueue.add(
        "run-workflow",
        {
          workflowId: run.workflowId,
          runId,
          workspaceId: run.workspaceId,
          userId,
          trigger: "APPROVAL",
          reservedCredits,
          // The rest of the run continues the trace the run started in.
          traceCarrier: (run.traceContext as Record<string, string> | null) ?? undefined,
        },
        { jobId: `resume-${step.id}` }
      );
    }
    return true;
  },

  async runStatus(runId: string): Promise<string> {
    const run = await prisma.workflowRun.findUnique({ where: { id: runId }, select: { status: true } });
    return run?.status ?? "MISSING";
  },

  /**
   * Parks the run (WAITING) if an approval node in this wave is still
   * undecided. A decision can land while the wave runs or right after the run
   * is parked, so approval steps are re-read before and after parking. The
   * run status updates are guarded, so exactly one of this executor or
   * decideApproval() continues the run. Returns true if this executor stops.
   */
  async parkForApproval(
    ctx: { runId: string; workflowId: string; workspaceId: string },
    approvalIds: string[],
    steps: StepMap
  ): Promise<boolean> {
    const stillWaiting = async () => {
      const rows = await prisma.runStep.findMany({ where: { runId: ctx.runId, nodeId: { in: approvalIds } } });
      rows.forEach((r) => steps.set(r.nodeId, r));
      return rows.some((r) => r.status === "WAITING_APPROVAL");
    };

    if (!(await stillWaiting())) return false; // decided during the wave
    const parked = await prisma.workflowRun.updateMany({
      where: { id: ctx.runId, status: "RUNNING" },
      data: { status: "WAITING" },
    });
    if (parked.count === 0) return false; // cancelled or failed meanwhile; the loop sees it
    await runEventsService.publish({ type: "run:waiting", ...ctx, status: "WAITING" });

    if (await stillWaiting()) return true;
    // Decided between the two reads. If decideApproval already resumed the
    // run it also enqueued a job, so stop; otherwise take the run back.
    const unparked = await prisma.workflowRun.updateMany({
      where: { id: ctx.runId, status: "WAITING" },
      data: { status: "RUNNING" },
    });
    return unparked.count === 0;
  },

  /**
   * Cancels a run that has not finished: marks it CANCELLED, stops live steps
   * and refunds the reservation. The executor notices before its next step.
   */
  async cancel(runId: string): Promise<boolean> {
    const run = await prisma.workflowRun.findUnique({ where: { id: runId } });
    if (!run) return false;
    const moved = await prisma.workflowRun.updateMany({
      where: { id: runId, status: { in: ["PENDING", "RUNNING", "WAITING"] } },
      data: { status: "CANCELLED", completedAt: new Date(), error: "Cancelled by user" },
    });
    if (moved.count === 0) return false;

    await prisma.runStep.updateMany({
      where: { runId, status: { in: ["PENDING", "RUNNING", "WAITING_APPROVAL"] } },
      data: { status: "CANCELLED", completedAt: new Date() },
    });
    const reserve = await prisma.creditLedger.findFirst({ where: { runId, type: "RESERVE" } });
    if (reserve) await creditLedgerService.refundReservation(run.workspaceId, runId, reserve.amount);
    await runEventsService.publish({
      type: "run:cancelled",
      runId,
      workflowId: run.workflowId,
      workspaceId: run.workspaceId,
      status: "CANCELLED",
    });
    return true;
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
      _sum: { promptTokens: true, completionTokens: true, costUsd: true },
    });
    const totalTokens = (agg._sum.promptTokens ?? 0) + (agg._sum.completionTokens ?? 0);
    // Sum of per-step costs from llmCostUsd; steps on unpriced models add nothing.
    const totalCostUsd = agg._sum.costUsd ?? 0;
    return { totalTokens, totalCostUsd };
  },

  async latency(runId: string) {
    const run = await prisma.workflowRun.findUnique({ where: { id: runId }, select: { startedAt: true } });
    return run?.startedAt ? Date.now() - run.startedAt.getTime() : 0;
  },

  /**
   * Makes the ledger match a finished run: COMPLETED settles the reservation,
   * FAILED/CANCELLED refund it. Safe to call any number of times.
   */
  async reconcileCredits(run: { id: string; workspaceId: string; status: string; totalTokens: number | null }) {
    if (!["COMPLETED", "FAILED", "CANCELLED"].includes(run.status)) return;
    const reserve = await prisma.creditLedger.findFirst({ where: { runId: run.id, type: "RESERVE" } });
    if (!reserve) return;
    if (run.status === "COMPLETED") {
      await creditLedgerService.settleRunCredits(run.workspaceId, run.id, reserve.amount, runCharge(run.totalTokens ?? 0, reserve.amount, run.id));
    } else {
      await creditLedgerService.refundReservation(run.workspaceId, run.id, reserve.amount);
    }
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
      runCharge(totalTokens, reservedCredits, ctx.runId)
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
    // No decision can resume a failed run, so close any approval still open.
    await prisma.runStep.updateMany({
      where: { runId: ctx.runId, status: "WAITING_APPROVAL" },
      data: { status: "CANCELLED", completedAt: new Date() },
    });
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
