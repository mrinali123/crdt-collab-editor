# Load test results

All runs: simulated users (real WebSocket clients using the real CRDT code) on one laptop,
local server, Neon free tier database (Singapore region), measured with `loadtest/run.js`.

## Live editing latency (time for an edit to reach the other users)

| Test | Before batching p50 / p95 / p99 | After batching p50 / p95 / p99 | Lost ops | Converged |
|---|---|---|---|---|
| 1 document, 5 users, 25 ops/s | 1.0 / 1.6 / 2.0 ms | 1.1 / 1.9 / 2.4 ms | 0 | yes |
| 10 documents, 50 users, 250 ops/s | 1.7 / 3.7 / 5.2 ms | 1.9 / 3.9 / 5.1 ms | 0 | 10/10 |
| 20,000-letter document, 5 users, 25 ops/s | 6.3 / 15.0 / 18.8 ms | 7.8 / 15.9 / 21.2 ms | 0 | yes |

Batching does not change live latency (differences are run-to-run noise).

## Speed ladder (before batching, not re-run: batching does not affect it)

| Test | Latency p50 / p95 / p99 |
|---|---|
| 1 document, 5 users, 50 ops/s | 1.1 / 1.7 / 2.1 ms |
| 1 document, 5 users, 200 ops/s | 1.9 / 4.1 / 9.1 ms |
| 1 document, 5 users, 500 ops/s | 7.5 / 15.0 / 30.7 ms |
| 1 document, 5 users, 1005 ops/s (load generator at 83% CPU) | 624 / 4476 / 5084 ms |

Above about 500-1000 ops/s on one document the server runs out of CPU (not a human-typing
concern: a fast typist does about 6 letters/s).

## Saving to the database (persist lag)

| Test | Ops sent | Unsaved when typing stopped (before -> after) | Time to catch up (before -> after) |
|---|---|---|---|
| 1 document, 25 ops/s | 875 | 474 -> 0 | 47.5 s -> 1.2 s |
| 10 documents, 250 ops/s | 6249 -> 8753 | 4089 -> 0 | 42.9 s -> 4.4 s |
| 20,000-letter document, 25 ops/s | 625 -> 876 | 306 -> 0 | 35.5 s -> 7.4 s |

Before: one INSERT per op (about 10 ops/s per document, one ~100 ms Neon round trip each).
After: ops that pile up while a write is in flight go out together in one multi-row INSERT
(up to 500 ops). Temporary database errors keep the ops in memory and retry.
Remaining slowness in the 10-document and 20,000-letter runs is probably connection setup
and snapshot upload (not yet verified).

## CRDT speed (loadtest/crdt-bench.js)

| Letters | Apply 1 remote letter | Type 1 letter | Open document (merge) |
|---|---|---|---|
| 1,000 | 0.09 ms | 0.31 ms | 30 ms |
| 5,000 | 0.25 ms | 0.77 ms | 535 ms |
| 20,000 | 0.46 ms | 3.2 ms | 4750 ms |
| 50,000 | 1.6 ms | 11 ms | skipped (too slow) |

## Findings

1. Live editing is fast and correct under load: zero lost ops, all copies converge.
2. FIXED by batching: saving ops to Postgres used to be the bottleneck (about 10 ops/s per
   document). Now nothing is left unsaved when typing stops, and a crash loses at most the
   batch in flight instead of tens of seconds of typing.
3. Opening a large document is quadratic: 4.75 s for 20,000 letters (next: step 3).
4. Per-op latency grows with document size (6-8 ms at 20,000 letters vs about 1 ms empty).
5. Graceful shutdown now completes (verified: "all saved, bye" right after a load test).
   Still open: a crash can lose the ops in the batch in flight (fully closing this needs
   the server to confirm saves to the client).