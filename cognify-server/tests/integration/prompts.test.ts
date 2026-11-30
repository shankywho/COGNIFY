import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { resetState, createFixture, closeConnections, node, startApi } from "./helpers";

describe("prompts API: named prompts with model per version", () => {
  let api: Awaited<ReturnType<typeof startApi>>;
  before(async () => {
    await resetState();
    api = await startApi();
  });
  after(async () => {
    await api.close();
    await closeConnections();
  });

  test("versions are numbered per prompt and carry model and temperature", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const ws = fx.workspace.id;
    const u = fx.user.id;

    const triage = (await api.call(u, "POST", `/prompts/${ws}/prompts`, { name: "Triage" })).body;
    const reply = (await api.call(u, "POST", `/prompts/${ws}/prompts`, { name: "Reply" })).body;
    assert.equal((await api.call(u, "POST", `/prompts/${ws}/prompts`, { name: "Triage" })).status, 409);

    const v1 = await api.call(u, "POST", `/prompts/${ws}`, { promptId: triage.id, title: "v1", content: "Classify: {{input}}", model: "groq:llama-3.3-70b-versatile", temperature: 0 });
    assert.equal(v1.status, 201);
    assert.equal(v1.body.version, 1);
    assert.equal(v1.body.model, "groq:llama-3.3-70b-versatile");
    assert.equal((await api.call(u, "POST", `/prompts/${ws}`, { promptId: triage.id, title: "v2", content: "Label: {{input}}" })).body.version, 2);
    assert.equal((await api.call(u, "POST", `/prompts/${ws}`, { promptId: reply.id, title: "v1", content: "Reply: {{input}}" })).body.version, 1, "numbering is per prompt");

    const versions = (await api.call(u, "GET", `/prompts/${ws}?promptId=${triage.id}`)).body;
    assert.deepEqual(versions.map((v: any) => v.version), [2, 1]);

    const list = (await api.call(u, "GET", `/prompts/${ws}/prompts`)).body;
    assert.deepEqual(list.map((p: any) => [p.name, p.latestVersion]), [["Triage", 2], ["Reply", 1]]);

    const rollback = (await api.call(u, "POST", `/prompts/${ws}/rollback/1?promptId=${triage.id}`)).body;
    assert.equal(rollback.version, 3);
    assert.equal(rollback.model, "groq:llama-3.3-70b-versatile", "rollback keeps the model");
  });

  // Regression: GET created a "Default prompt" row on read.
  test("without promptId the workspace's default prompt is used, created only on first save", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const ws = fx.workspace.id;
    assert.deepEqual((await api.call(fx.user.id, "GET", `/prompts/${ws}`)).body, []);
    assert.equal((await api.call(fx.user.id, "GET", `/prompts/${ws}/diff/1/2`)).status, 404);
    assert.equal(await prisma.prompt.count({ where: { workspace_id: ws } }), 0, "reads do not write");
    assert.equal((await api.call(fx.user.id, "GET", `/prompts/${ws}?promptId=nope`)).status, 404);

    await api.call(fx.user.id, "POST", `/prompts/${ws}`, { title: "a", content: "A" });
    const versions = (await api.call(fx.user.id, "GET", `/prompts/${ws}`)).body;
    assert.equal(versions.length, 1);
    assert.equal(versions[0].model, "default");
  });

  test("rejects invalid models and prompts from other workspaces", async () => {
    const a = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const b = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    const bad = await api.call(a.user.id, "POST", `/prompts/${a.workspace.id}`, { title: "x", content: "x", model: "openai:gpt-4o" });
    assert.equal(bad.status, 400);

    const other = (await api.call(b.user.id, "POST", `/prompts/${b.workspace.id}/prompts`, { name: "B" })).body;
    const cross = await api.call(a.user.id, "POST", `/prompts/${a.workspace.id}`, { promptId: other.id, title: "x", content: "x" });
    assert.equal(cross.status, 404);
    assert.equal((await api.call(a.user.id, "GET", `/prompts/${b.workspace.id}/prompts`)).status, 403);
  });
});
