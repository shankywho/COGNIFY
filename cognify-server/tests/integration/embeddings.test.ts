import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../src/config/db";
import { embeddingService, hashedEmbedding, EMBEDDING_DIMENSIONS } from "../../src/services/ai/embedding.service";
import { vectorMemoryService } from "../../src/services/ai/vectorMemory.service";
import { resetState, createFixture, closeConnections, node } from "./helpers";

// Regression: without OPENAI_API_KEY the fallback returned one number per
// character, which cannot be stored in the vector(1536) column.
describe("offline embeddings", () => {
  before(resetState);
  after(closeConnections);

  test("are 1536-dimensional, normalised and lexically meaningful", () => {
    const a = hashedEmbedding("refund for a double charge on my invoice");
    assert.equal(a.length, EMBEDDING_DIMENSIONS);
    assert.ok(Math.abs(Math.hypot(...a) - 1) < 1e-9);
    const related = embeddingService.cosineSimilarity(a, hashedEmbedding("double charge refund"));
    const unrelated = embeddingService.cosineSimilarity(a, hashedEmbedding("dark mode for the editor"));
    assert.ok(related > 0.3 && unrelated < 0.1, `related=${related} unrelated=${unrelated}`);
  });

  test("can be stored in pgvector and found by hybrid search", async () => {
    const fx = await createFixture({ nodes: [node("t", "trigger")], edges: [] });
    for (const text of ["Refunds for double charges are issued within 5 days.", "Dark mode ships in the next release."]) {
      await vectorMemoryService.addMemory(fx.workspace.id, text, await embeddingService.generateEmbedding(text));
    }
    assert.equal(await prisma.embedding.count({ where: { workspace_id: fx.workspace.id } }), 2);
    const hits = await vectorMemoryService.hybridSearch(fx.workspace.id, "how long does a refund for a double charge take", { topK: 1 });
    assert.match(hits[0].content, /Refunds for double charges/);
  });
});
