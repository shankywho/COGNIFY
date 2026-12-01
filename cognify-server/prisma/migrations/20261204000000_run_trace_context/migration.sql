-- W3C trace context of the request that created the run, so jobs that resume
-- the run later (approval) continue the same trace. Only set when tracing is on.
ALTER TABLE "workflow_runs" ADD COLUMN "trace_context" JSONB;
