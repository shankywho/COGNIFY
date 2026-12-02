# ADR 004: BullMQ on Redis instead of Kafka

## Status
Accepted.

## Context
The queue between the API and the workers carries "execute this run". Run and step history already lives in Postgres. The engine needs per-job acknowledgement, retries with backoff, detection of a dead worker's job, deduplication by job id, and a dead-letter path.

## Options
1. **BullMQ on Redis.** Provides all of the above. Redis is already used for pub/sub and rate limiting.
2. **Kafka.** A durable, replayable, partitioned log. Acknowledgement is by partition offset, so one slow run holds back others in its partition; consumer parallelism is capped by partition count; delayed retries and dead-lettering have to be built from extra topics.

## Decision
BullMQ.

## Consequences
- One fewer system to operate.
- Durability of queued jobs depends on Redis persistence and `maxmemory-policy noeviction`. Postgres keeps the run record, but nothing currently re-enqueues runs if Redis loses its jobs.
- Recovery from a dead worker waits for the job lock to expire (30 s by default).
- Redis use is about 125 operations per run in the measured probe ([BENCHMARKS.md](../BENCHMARKS.md)).

## Revisit when
Several independent consumers need to replay the same event stream, or queue traffic outgrows a single Redis instance.
