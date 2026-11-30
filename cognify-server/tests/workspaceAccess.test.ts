import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { workspaceAccess } from "../src/middleware/workspaceAccess.middleware";
import { redis } from "../src/config/redis";

// Regression: Express 5 leaves req.body undefined on GET requests, and the
// middleware read req.body.workspace_id unguarded, so every guarded GET returned 500.
describe("workspaceAccess middleware - GET without a body", () => {
  after(() => redis.disconnect());

  test("does not throw when req.body is undefined", async () => {
    const originalGet = redis.get;
    (redis as any).get = async () => "1"; // cached: access granted

    let status: number | undefined;
    let nextCalled = false;
    const req: any = { userId: "u-1", body: undefined, query: {}, params: { workspaceId: "ws-1" } };
    const res: any = {
      status(code: number) {
        status = code;
        return { json: () => res };
      },
    };

    try {
      await workspaceAccess(req, res, () => {
        nextCalled = true;
      });
    } finally {
      (redis as any).get = originalGet;
    }

    assert.equal(status, undefined);
    assert.equal(nextCalled, true);
    assert.equal(req.workspaceId, "ws-1");
  });
});
