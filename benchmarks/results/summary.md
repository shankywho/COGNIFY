Measured 2026-12-01T10:50:25Z at commit `480a981-dirty` on Apple M4, 10 cores, 16 GB (Docker: 10 CPUs, 8319438848 bytes).
Workflow: trigger -> ai -> condition -> http (local sink) -> ai: 5 steps, 2 mock LLM calls; mock LLM 200 ms per call; worker concurrency 5.
Throughput: 45 runs/s offered for 30s (above capacity). Latency: 8 runs/s for 30s.

| Workers | Max throughput (runs/s) | Saturation runs completed | e2e p50 (ms) | e2e p95 (ms) | e2e p99 (ms) | queue wait p95 (ms) | Steps re-run |
|---|---|---|---|---|---|---|---|
| 1 | 9.75 | 1350/1350 | 434 | 442 | 482 | 7 | 0 |
| 2 | 21.73 | 1350/1350 | 433 | 441 | 448 | 7 | 0 |
| 3 | 32.6 | 1351/1351 | 434 | 442 | 448 | 7 | 0 |
