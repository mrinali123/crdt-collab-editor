# Load test results

All runs: simulated users (real WebSocket clients using the real CRDT code) on one laptop,
local server, Neon free tier database (Singapore region), measured with `loadtest/run.js`.

## Live editing latency (time for an edit to reach the other users)

| Test | Baseline p50 / p95 / p99 | After batching | After fast CRDT | Lost ops | Converged |
|---|---|---|---|---|---|
| 1 document, 5 users, 25 ops/s | 1.0 / 1.6 / 2.0 ms | 1.1 / 1.9 / 2.4 ms | not re-run | 0 | yes |
| 10 documents, 50 users, 250 ops/s | 1.7 / 3.7 / 5.2 ms | 1.9 / 3.9 / 5.1 ms | not re-run | 0 | 10/10 |
| 20,000-letter document, 5 users, 25 ops/s | 6.3 / 15.0 / 18.8 ms | 7.8 / 15.9 / 21.2 ms | 0.9 / 1.4 / 1.7 ms | 0 | yes |

Batching does not change live latency (differences are run-to-run noise). The fast CRDT
removes the slowdown caused by document size: a 20,000-letter document now responds
as fast as an empty one.

## Speed ladder (baseline, before batching and before the fast CRDT)

| Test | Latency p50 / p95 / p99 |
|---|---|
| 1 document, 5 users, 50 ops/s | 1.1 / 1.7 / 2.1 ms |
| 1 document, 5 users, 200 ops/s | 1.9 / 4.1 / 9.1 ms |
| 1 document, 5 users, 500 ops/s | 7.5 / 15.0 / 30.7 ms |
| 1 document, 5 users, 1005 ops/s (load generator at 83% CPU) | 624 / 4476 / 5084 ms |

Above about 500-1000 ops/s on one document the server ran out of CPU (a fast typist
does about 6 letters/s, so this was never a human-typing concern).
Not yet re-measured on this machine after the CRDT change.

## Saving to the database (persist lag)

| Test | Ops sent | Unsaved when typing stopped (before -> after) | Time to catch up (before -> after) |
|---|---|---|---|
| 1 document, 25 ops/s | 875 | 474 -> 0 | 47.5 s -> 1.2 s |
| 10 documents, 250 ops/s | 6249 -> 8753 | 4089 -> 0 | 42.9 s -> 4.4 s |
| 20,000-letter document, 25 ops/s | 625 -> 876 | 306 -> 0 | 35.5 s -> 7.4 s (4.4 s in a later run) |

Before: one INSERT per op (about 10 ops/s per document, one ~100 ms Neon round trip each).
After: ops that pile up while a write is in flight go out together in one multi-row INSERT
(up to 500 ops). Temporary database errors keep the ops in memory and retry.
Remaining slowness in the 10-document and 20,000-letter runs is probably connection setup
and snapshot upload (not yet verified).

## CRDT speed (loadtest/crdt-bench.js, pure CPU)

| Letters | Apply 1 remote letter | Type 1 letter | Open document (merge) |
|---|---|---|---|
| 1,000 | 0.09 -> 0.07 ms | 0.31 -> 0.34 ms | 30 -> 3.2 ms |
| 5,000 | 0.25 -> 0.14 ms | 0.77 -> 0.64 ms | 535 -> 5.5 ms |
| 20,000 | 0.46 -> 0.26 ms | 3.2 -> 2.8 ms | 4750 -> 29 ms |
| 50,000 | 1.6 -> 0.57 ms | 11 -> 5.8 ms | too slow to run -> 64 ms |

What changed: a Map from letter id to the letter replaces the full-document scan for
every lookup, the biggest counter is remembered instead of recomputed, and opening a
document in an empty replica takes the server's copy over in one pass instead of
integrating it letter by letter (this was quadratic). The old implementation is kept in
core/slow-reference.js and a randomized test (core/fast.test.js) checks that the fast
version gives exactly the same documents as the old one.

## Findings

1. Live editing is fast and correct under load: zero lost ops, all copies converge.
2. FIXED by batching: saving ops to Postgres used to be the bottleneck (about 10 ops/s per
   document). Now nothing is left unsaved when typing stops, and a crash loses at most the
   batch in flight instead of tens of seconds of typing.
3. FIXED by the fast CRDT: opening a large document was quadratic (4.75 s for 20,000 letters,
   now 29 ms) and per-op latency grew with document size (now flat).
4. Graceful shutdown completes after load ("all saved, bye").
5. Still open: typing one letter rebuilds the whole text (O(n) per keystroke, 5.8 ms at
   50,000 letters), inserts are O(n) in the worst case (a tree would make them O(log n)),
   deleted letters are never removed (tombstones), and a crash can lose the ops in the
   batch in flight.