// How fast is the CRDT itself, as the document grows? No server, no database: pure CPU.
//
//   node loadtest/crdt-bench.js
//
// It measures the three things a browser does all the time:
//   1. apply one incoming letter (someone else typed)
//   2. diff the text box after one keystroke (applyTextChange)
//   3. open a document: merge the server's whole copy into an empty replica (mergeSnapshot)

import { performance } from "node:perf_hooks";
import { createReplica, applyOp, localInsert, applyTextChange, mergeSnapshot, text } from "../core/crdt.js";

// A document of n letters, built directly (inserting n letters one by one would itself be slow).
function makeLetters(n) {
  const letters = [];
  let previous = null;
  for (let i = 1; i <= n; i++) {
    const id = ["1:bench", i];
    letters.push({ id, char: "abcdefghij klmnop"[i % 17], after: previous, deleted: false });
    previous = id;
  }
  return letters;
}

function timeIt(repeat, work) {
  const start = performance.now();
  for (let i = 0; i < repeat; i++) work(i);
  return (performance.now() - start) / repeat;
}

const fmt = (ms) => (ms < 10 ? ms.toFixed(3) : ms < 1000 ? ms.toFixed(1) : ms.toFixed(0)).padStart(9);

console.log("letters  | apply 1 remote letter | type 1 letter (diff) | open document (merge)");
console.log("         |         ms            |         ms           |         ms");
for (const n of [1000, 5000, 20000, 50000]) {
  const letters = makeLetters(n);

  const replica = createReplica("2:bench");
  replica.doc = structuredClone(letters);

  // 1. someone else inserts a letter in the middle
  const middle = letters[Math.floor(n / 2)].id;
  const remote = timeIt(50, (i) => applyOp(replica, { type: "insert", id: ["3:bench", i + 1], char: "x", afterId: middle }));

  // 2. I type one letter at the end of the text box
  const before = text(replica);
  const typing = timeIt(20, (i) => applyTextChange(replica, before + "y".repeat(i + 1)));

  // 3. opening the document: merge the server's copy into an empty replica
  let opening = NaN;
  if (n <= 20000) {
    const fresh = createReplica("4:bench");
    const start = performance.now();
    mergeSnapshot(fresh, letters);
    opening = performance.now() - start;
  }

  console.log(`${String(n).padStart(8)} | ${fmt(remote)}             | ${fmt(typing)}            | ${Number.isNaN(opening) ? "     (skipped: too slow)" : fmt(opening)}`);
}
console.log("\nIf 'open document' grows about 25x when the document grows 5x, it is quadratic (O(n^2)).");