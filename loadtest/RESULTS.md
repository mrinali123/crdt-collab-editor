# Load test results

All runs: simulated users (real WebSocket clients using the real CRDT code) on one laptop,
local server, Neon free tier database (Singapore region), measured with `loadtest/run.js`.

## Baseline, before batching database writes (2026-12-15)

| Test | Latency p50 / p95 / p99 | Lost ops | Converged |
|---|---|---|---|
| 1 document, 5 users, 25 ops/s | 1.0 / 1.6 / 2.0 ms | 0 | yes |
| 10 documents, 50 users, 250 ops/s | 1.7 / 3.7 / 5.2 ms | 0 | 10/10 |
| 1 document, 5 users, 50 ops/s | 1.1 / 1.7 / 2.1 ms | 0 | yes |
| 1 document, 5 users, 200 ops/s | 1.9 / 4.1 / 9.1 ms | 0 | yes |
| 1 document, 5 users, 500 ops/s | 7.5 / 15.0 / 30.7 ms | 0 | yes |
| 1 document, 5 users, 1005 ops/s (load generator at 83% CPU) | 624 / 4476 / 5084 ms | 0 | yes |
| 20,000-letter document, 5 users, 25 ops/s | 6.3 / 15.0 / 18.8 ms | 0 | yes |

## Saving to the database (persist lag), before batching

| Test | Ops sent | Unsaved when typing stopped | Time to catch up | Saving speed |
|---|---|---|---|---|
| 1 document, 25 ops/s | 875 | 474 | 47.5 s | about 10 ops/s |
| 10 documents, 250 ops/s | 6249 | 4089 | 42.9 s | about 95 ops/s |
| 20,000-letter document, 25 ops/s | 625 | 306 | 35.5 s | about 9 ops/s |

## CRDT speed (loadtest/crdt-bench.js)

| Letters | Apply 1 remote letter | Type 1 letter | Open document (merge) |
|---|---|---|---|
| 1,000 | 0.09 ms | 0.31 ms | 30 ms |
| 5,000 | 0.25 ms | 0.77 ms | 535 ms |
| 20,000 | 0.46 ms | 3.2 ms | 4750 ms |
| 50,000 | 1.6 ms | 11 ms | skipped (too slow) |

## Findings

1. Live editing is fast and correct under load: zero lost ops, all copies converge.
2. Saving ops to Postgres is the bottleneck: about 10 ops/s per document (one INSERT per op,
   about 100 ms per round trip), so a typing burst leaves a backlog that a crash would lose.
3. Opening a large document is quadratic: 4.75 s for 20,000 letters.
4. Graceful shutdown gives up after 10 s, which is not enough to drain a large backlog.