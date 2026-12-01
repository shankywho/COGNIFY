import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { positiveIntFromEnv } from "../src/config/env";

// Regression: limits were parsed with Number()/parseInt, so a typo produced
// NaN and the Redis limiter (and queue-depth shedding) compared against NaN,
// which is always false: every request was allowed.
describe("positiveIntFromEnv", () => {
  const KEY = "TEST_LIMIT_FROM_ENV";
  afterEach(() => {
    delete process.env[KEY];
  });

  test("uses a valid positive integer", () => {
    process.env[KEY] = "250";
    assert.equal(positiveIntFromEnv(KEY, 30), 250);
  });

  test("falls back when unset or empty", () => {
    assert.equal(positiveIntFromEnv(KEY, 30), 30);
    process.env[KEY] = " ";
    assert.equal(positiveIntFromEnv(KEY, 30), 30);
  });

  for (const bad of ["30/min", "abc", "NaN", "0", "-5", "2.5", "Infinity"]) {
    test(`falls back for ${JSON.stringify(bad)} instead of disabling the limit`, () => {
      process.env[KEY] = bad;
      assert.equal(positiveIntFromEnv(KEY, 30), 30);
    });
  }
});
