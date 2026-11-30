import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { resetState, createFixture, closeConnections, node, edge, instrumentSteps, createRun, stepsOf } from "./helpers";

const routed = {
  nodes: [
    node("t", "trigger"),
    node("cond", "condition", { operator: "contains", value: "urgent" }),
    node("page", "transform", { template: "PAGE:{{input}}" }),
    node("queue", "transform", { template: "QUEUE:{{input}}" }),
    node("after_page", "transform", { template: "NOTIFIED:{{input}}" }),
    node("done", "transform", { template: "DONE" }),
  ],
  edges: [
    edge("t", "cond"),
    edge("cond", "page", { sourceHandle: "true" }),
    edge("cond", "queue", { sourceHandle: "false" }),
    edge("page", "after_page"),
    edge("after_page", "done"),
    edge("queue", "done"),
  ],
};

describe("runExecutor: branching and joins", () => {
  let probe: ReturnType<typeof instrumentSteps>;
  beforeEach(async () => {
    await resetState();
    probe = instrumentSteps();
  });
  afterEach(() => probe.restore());
  after(closeConnections);

  test("a true condition runs the true branch and skips the false branch", async () => {
    const fx = await createFixture(routed);
    const run = await createRun(fx, { message: "urgent: db down" });
    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });

    const s = await stepsOf(run.id);
    assert.equal(s.page.outputText, "PAGE:urgent: db down", "branch receives the original payload");
    assert.equal(s.after_page.status, "COMPLETED");
    assert.equal(s.queue.status, "SKIPPED");
    assert.equal(s.done.status, "COMPLETED", "join runs when at least one parent produced output");
    assert.equal(probe.calls.queue, undefined);
  });

  test("a false condition skips the whole true branch, including its descendants", async () => {
    const fx = await createFixture(routed);
    const run = await createRun(fx, { message: "how do I export?" });
    await runExecutor.execute({ runId: run.id });

    const s = await stepsOf(run.id);
    assert.equal(s.queue.outputText, "QUEUE:how do I export?");
    assert.equal(s.page.status, "SKIPPED");
    assert.equal(s.after_page.status, "SKIPPED");
    assert.equal(s.done.status, "COMPLETED");
    assert.deepEqual(Object.keys(probe.calls).sort(), ["cond", "done", "queue", "t"]);
  });

  test("an unlabeled edge out of a condition is the true branch", async () => {
    const fx = await createFixture({
      nodes: [node("t", "trigger"), node("cond", "condition", { operator: "contains", value: "x" }), node("next", "transform", { template: "N" })],
      edges: [edge("t", "cond"), edge("cond", "next")],
    });
    const run = await createRun(fx, { message: "no match" });
    await runExecutor.execute({ runId: run.id });
    assert.equal((await stepsOf(run.id)).next.status, "SKIPPED");
  });

  test("parallel branches both run and the join receives every parent's output", async () => {
    const fx = await createFixture({
      nodes: [
        node("t", "trigger"),
        node("left", "transform", { template: "L" }),
        node("right", "transform", { template: "R" }),
        node("join", "transform", { mode: "json_parse" }),
      ],
      edges: [edge("t", "left"), edge("t", "right"), edge("left", "join"), edge("right", "join")],
    });
    const run = await createRun(fx);
    await runExecutor.execute({ runId: run.id });

    const s = await stepsOf(run.id);
    assert.deepEqual(s.join.outputJson, { left: "L", right: "R" });
    assert.deepEqual(probe.calls, { t: 1, left: 1, right: 1, join: 1 });
  });
});
