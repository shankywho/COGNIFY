import { test } from "node:test";
import assert from "node:assert/strict";
import { REDACTED_QUERY_PARAMS, tracingEnabled } from "../src/config/tracing";

// Regression: only cloud-signature params were redacted, so with tracing on
// GET /api/stream?message=<prompt> stored the user's prompt in url.query.
test("traced query strings redact user content and keep the library defaults", () => {
  for (const p of ["message", "token", "sig", "Signature", "AWSAccessKeyId", "X-Goog-Signature", "X-Amz-Signature", "X-Amz-Credential", "X-Amz-Security-Token"]) {
    assert.ok(REDACTED_QUERY_PARAMS.includes(p), `${p} is redacted`);
  }
});

test("tracing stays off without an OTLP endpoint", () => {
  assert.equal(process.env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  assert.equal(tracingEnabled(), false);
});
