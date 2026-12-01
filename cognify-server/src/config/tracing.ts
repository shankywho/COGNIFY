/**
 * OpenTelemetry tracing. Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set
 * (e.g. http://jaeger:4318 with `docker compose --profile tracing`).
 *
 * One workflow run is one trace: the API's POST /run span, the queue hand-off
 * (trace context travels in the BullMQ job data), the worker's run span, one
 * span per step and one per LLM call.
 *
 * Must be imported before express/http are loaded so their instrumentation
 * applies. Do not combine with SENTRY_DSN: Sentry registers its own tracer.
 */
import { context, propagation, trace, SpanStatusCode, Span, Context } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { ExpressInstrumentation, ExpressLayerType } from "@opentelemetry/instrumentation-express";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

/**
 * Query parameters whose values are replaced with REDACTED on spans. The
 * instrumentation's own list (cloud signatures) plus parameters this app
 * uses for user content or credentials, e.g. GET /api/stream?message=<prompt>.
 * Setting the option replaces the default list, so the defaults are repeated.
 */
export const REDACTED_QUERY_PARAMS = [
  "sig",
  "Signature",
  "AWSAccessKeyId",
  "X-Goog-Signature",
  "X-Amz-Signature",
  "X-Amz-Credential",
  "X-Amz-Security-Token",
  "message",
  "token",
];
let sdk: NodeSDK | null = null;

if (endpoint) {
  const role = (process.env.SERVICE_ROLE || "all").toLowerCase();
  sdk = new NodeSDK({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || `cognify-${role}` }),
    traceExporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, "")}/v1/traces` }),
    instrumentations: [
      new HttpInstrumentation({
        redactedQueryParams: REDACTED_QUERY_PARAMS,
        redactedQueryParamsServer: REDACTED_QUERY_PARAMS,
        // Health checks and socket polling would drown the run traces.
        ignoreIncomingRequestHook: (req) => req.url === "/" || req.url === "/health" || !!req.url?.startsWith("/socket.io"),
      }),
      // One span per route handler; middleware and router layers add noise, not information.
      new ExpressInstrumentation({ ignoreLayersType: [ExpressLayerType.MIDDLEWARE, ExpressLayerType.ROUTER] }),
    ],
  });
  sdk.start();
}

export const tracingEnabled = () => sdk !== null;

export async function shutdownTracing() {
  if (sdk) await sdk.shutdown().catch(() => undefined);
}

export const tracer = trace.getTracer("cognify");

/** Serialises the active trace context, to carry it through a queue job. */
export function injectTraceContext(): Record<string, string> | undefined {
  if (!sdk) return undefined;
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return Object.keys(carrier).length ? carrier : undefined;
}

export function extractTraceContext(carrier?: Record<string, string>): Context {
  return carrier ? propagation.extract(context.active(), carrier) : context.active();
}

/**
 * Runs fn inside a span (child of the active context, or of `parent`).
 * Records exceptions and ends the span; a no-op span when tracing is off.
 */
export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean | undefined>,
  fn: (span: Span) => Promise<T>,
  parent?: Context
): Promise<T> {
  const clean = Object.fromEntries(Object.entries(attributes).filter(([, v]) => v !== undefined)) as Record<string, string | number | boolean>;
  return tracer.startActiveSpan(name, { attributes: clean }, parent ?? context.active(), async (span) => {
    try {
      return await fn(span);
    } catch (err: any) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err?.message });
      throw err;
    } finally {
      span.end();
    }
  });
}
