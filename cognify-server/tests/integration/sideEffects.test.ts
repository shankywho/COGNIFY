import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { prisma } from "../../src/config/db";
import { runExecutor } from "../../src/services/automation/runExecutor.service";
import { sideEffects } from "../../src/services/automation/sideEffects.service";
import { actionDispatcher } from "../../src/services/integrations/actionDispatcher.service";
import { resetState, createFixture, closeConnections, node, edge, createRun, stepsOf } from "./helpers";

describe("side-effect idempotency", () => {
  const original = actionDispatcher.dispatch;
  let sends: number;
  beforeEach(async () => {
    await resetState();
    sends = 0;
    (actionDispatcher as any).dispatch = async () => {
      sends++;
      return { output: "sent", outputJson: { ok: true, n: sends } };
    };
  });
  afterEach(() => {
    (actionDispatcher as any).dispatch = original;
  });
  after(closeConnections);

  const slackFlow = {
    nodes: [node("t", "trigger"), node("notify", "action", { actionType: "slack", channel: "#x", retry: { maxAttempts: 3, backoffMs: 1 } })],
    edges: [edge("t", "notify")],
  };

  test("once() performs the action a single time and replays the recorded result", async () => {
    const fx = await createFixture(slackFlow);
    const run = await createRun(fx);
    const action = async () => ({ n: ++sends });
    const first = await sideEffects.once(`${run.id}:notify`, run.id, "notify", action);
    const second = await sideEffects.once(`${run.id}:notify`, run.id, "notify", action);
    assert.deepEqual(first, { n: 1 });
    assert.deepEqual(second, { n: 1 });
    assert.equal(sends, 1);
  });

  test("a failed action releases the key so a retry can send again", async () => {
    const fx = await createFixture(slackFlow);
    const run = await createRun(fx);
    const key = `${run.id}:notify`;
    await assert.rejects(sideEffects.once(key, run.id, "notify", async () => { throw new Error("429"); }));
    assert.deepEqual(await sideEffects.once(key, run.id, "notify", async () => ({ ok: 1 })), { ok: 1 });
  });

  test("an action whose outcome is unknown (worker died mid-send) is never resent", async () => {
    const fx = await createFixture(slackFlow);
    const run = await createRun(fx);
    // What a crash between "started" and "recorded" leaves behind.
    await prisma.sideEffect.create({ data: { key: `${run.id}:notify`, runId: run.id, nodeId: "notify" } });

    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "FAILED" });
    assert.equal(sends, 0);
    const step = (await stepsOf(run.id)).notify;
    assert.equal(step.attempt, 1, "not retried: retrying could send twice");
    assert.match(step.error!, /did not record the outcome/);
  });

  test("a Slack step in a normal run sends exactly once", async () => {
    const fx = await createFixture(slackFlow);
    const run = await createRun(fx);
    assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });
    assert.equal(sends, 1);
    assert.equal(await prisma.sideEffect.count({ where: { runId: run.id } }), 1);
  });

  test("HTTP steps send the same Idempotency-Key header on every retry", async () => {
    const keys: string[] = [];
    const server = http.createServer((req, res) => {
      keys.push(String(req.headers["idempotency-key"]));
      res.statusCode = keys.length === 1 ? 503 : 200;
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const fx = await createFixture({
        nodes: [
          node("t", "trigger"),
          node("call", "http", { url: `http://127.0.0.1:${port}/hook`, method: "POST", retry: { maxAttempts: 2, backoffMs: 1 } }),
        ],
        edges: [edge("t", "call")],
      });
      const run = await createRun(fx);
      assert.deepEqual(await runExecutor.execute({ runId: run.id }), { status: "COMPLETED" });
      assert.deepEqual(keys, [`${run.id}:call`, `${run.id}:call`]);
    } finally {
      server.close();
    }
  });
});
