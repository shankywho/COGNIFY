import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { runExecutor, stepPolicy, backoffDelay } from "../../src/services/automation/runExecutor.service";
import { resetState, createFixture, closeConnections, node, edge, instrumentSteps, createRun, stepsOf } from "./helpers";

const chain = (bConfig: Record<string, any>) => ({
  nodes: [
    node("t", "trigger"),
    node("b", "transform", { template: "B", ...bConfig }),
    node("c", "transform", { template: "C" }),
  ],
  edges: [edge("t", "b"), edge("b", "c")],
});

describe("runExecutor: retries, timeouts and cancellation", () => {
  let probe: ReturnType<typeof instrumentSteps>;
  beforeEach(async () => {
    await resetState();
    probe = instrumentSteps();
  });
  afterEach(() => probe.restore());
  after(closeConnections);

  test("policy defaults depend on node type and config overrides them", () => {
    assert.equal(stepPolicy(node("x", "transform") as any).maxAttempts, 1);
    assert.equal(stepPolicy(node("x", "aiNode") as any).maxAttempts, 3);
    assert.equal(stepPolicy(node("x", "aiNode") as any).timeoutMs, 60000);
    const p = stepPolicy(node("x", "http", { retry: { maxAttempts: 5, backoffMs: 100 }, timeoutMs: 2000 }) as any);
    assert.deepEqual(p, { maxAttempts: 5, backoffMs: 100, backoff: "exponential", timeoutMs: 2000 });
    assert.deepEqual([1, 2, 3].map((a) => backoffDelay(p, a)), [100, 200, 400]);
  });

  // Regression: nothing bounded the policy. maxAttempts 1e6 was accepted and
  // the exponential backoff passed 2^31 ms, where Node fires timers after ~1 ms,
  // so a failing HTTP step re-sent its request back to back.
  test("policy is clamped to its limits and backoff never exceeds 60 s", () => {
    const p = stepPolicy(node("x", "http", { retry: { maxAttempts: 1_000_000, backoffMs: 10_000_000 }, timeoutMs: 1 }) as any);
    assert.deepEqual(p, { maxAttempts: 10, backoffMs: 60_000, backoff: "exponential", timeoutMs: 100 });
    assert.equal(backoffDelay(stepPolicy(node("x", "http", { retry: { backoffMs: 500 } }) as any), 30), 60_000);
    assert.equal(stepPolicy(node("x", "http", { retry: { maxAttempts: "lots" } }) as any).maxAttempts, 3, "invalid values use the default");
  });

  test("a step that fails transiently is retried and the run completes", async () => {
    const fx = await createFixture(chain({ retry: { maxAttempts: 3, backoffMs: 1 } }));
    const run = await createRun(fx);
    probe.failWhen("b", (n) => (n < 3 ? new Error(`flaky ${n}`) : null));

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });
    const s = await stepsOf(run.id);
    assert.equal(s.b.status, "COMPLETED");
    assert.equal(s.b.attempt, 3);
    assert.equal(probe.calls.b, 3);
    assert.equal(probe.calls.c, 1);
  });

  test("the run fails once the step runs out of attempts", async () => {
    const fx = await createFixture(chain({ retry: { maxAttempts: 2, backoffMs: 1 } }));
    const run = await createRun(fx);
    probe.failWhen("b", () => new Error("always"));

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "FAILED" });
    assert.equal(probe.calls.b, 2);
    assert.match((await prisma.workflowRun.findUnique({ where: { id: run.id } }))!.error!, /after 2 attempt\(s\): always/);
  });

  test("a step that exceeds its timeout fails", async () => {
    const fx = await createFixture(chain({ timeoutMs: 100 }));
    const run = await createRun(fx);
    probe.delay("b", 400);

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "FAILED" });
    assert.match((await stepsOf(run.id)).b.error!, /timed out after 100ms/);
  });

  test("cancelling a running run stops it before the next step and refunds credits", async () => {
    const fx = await createFixture(chain({}));
    const run = await createRun(fx);
    probe.delay("b", 300);

    const execution = runExecutor.execute({ runId: run.id });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await runExecutor.cancel(run.id), true);

    assert.deepEqual(await execution, { status: "CANCELLED" });
    assert.equal(probe.calls.c, undefined, "no step starts after cancellation");
    assert.equal((await prisma.workflowRun.findUnique({ where: { id: run.id } }))?.status, "CANCELLED");
    const ws = await prisma.workspace.findUnique({ where: { id: fx.workspace.id } });
    assert.equal(ws?.creditBalance, 1000);
    assert.equal(await runExecutor.cancel(run.id), false, "cancelling twice is a no-op");
  });

  test("a finished run cannot be cancelled", async () => {
    const fx = await createFixture(chain({}));
    const run = await createRun(fx);
    await runExecutor.execute({ runId: run.id });
    assert.equal(await runExecutor.cancel(run.id), false);
  });
});
