import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { runExecutor, validateDefinition } from "../../src/services/automation/runExecutor.service";
import { DEMO_WORKFLOWS } from "../../src/services/auth/demoWorkflow";
import { resetState, createFixture, closeConnections, createRun, stepsOf } from "./helpers";

// Guests see these first, so each one must do what its description says.
describe("guest sample workflows", () => {
  const [triage, approval, webhook] = DEMO_WORKFLOWS.map((w) => w.definition);
  beforeEach(resetState);
  after(closeConnections);

  const runDemo = async (definition: any) => {
    const fx = await createFixture(definition);
    const run = await createRun(fx, {});
    const result = await runExecutor.execute({ runId: run.id });
    return { status: result.status, steps: await stepsOf(run.id) };
  };

  test("every sample passes save validation", () => {
    for (const w of DEMO_WORKFLOWS) assert.equal(validateDefinition(w.definition), null, w.name);
  });

  test("triage takes the billing branch and skips the other", async () => {
    const { status, steps } = await runDemo(triage);
    assert.equal(status, "COMPLETED");
    assert.equal(steps.t4.status, "COMPLETED");
    assert.equal(steps.t5.status, "SKIPPED");
  });

  test("refund pauses for approval", async () => {
    const { status, steps } = await runDemo(approval);
    assert.equal(status, "WAITING");
    assert.equal(steps.a4.status, "WAITING_APPROVAL");
  });

  test("webhook is attempted three times, then the run fails", async () => {
    const { status, steps } = await runDemo(webhook);
    assert.equal(status, "FAILED");
    assert.equal(steps.w2.status, "COMPLETED");
    assert.equal(steps.w3.status, "FAILED");
    assert.equal(steps.w3.attempt, 3);
  });
});
