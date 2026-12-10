import test from "node:test";
import assert from "node:assert/strict";
import {
  createReplica,
  localInsert,
  localRemove,
  applyOp,
  text,
} from "./crdt.js";

function syncedPair() {
  const r1 = createReplica("u1");
  const r2 = createReplica("u2");
  const opA = localInsert(r1, "A", null);
  const opB = localInsert(r1, "B", opA.id);
  applyOp(r2, opA);
  applyOp(r2, opB);
  return { r1, r2, opA, opB };
}

test("concurrent inserts at the same spot converge", () => {
  const { r1, r2, opA } = syncedPair();
  const opX = localInsert(r1, "X", opA.id);
  const opY = localInsert(r2, "Y", opA.id);
  applyOp(r1, opY);
  applyOp(r2, opX);
  assert.equal(text(r1), "AYXB");
  assert.equal(text(r2), "AYXB");
});

test("insert after a letter that was deleted concurrently", () => {
  const { r1, r2, opB } = syncedPair();
  const opDel = localRemove(r1, opB.id);
  const opZ = localInsert(r2, "Z", opB.id);
  applyOp(r1, opZ);
  applyOp(r2, opDel);
  assert.equal(text(r1), "AZ");
  assert.equal(text(r2), "AZ");
});

test("the same op delivered twice changes nothing", () => {
  const r1 = createReplica("u1");
  const r2 = createReplica("u2");
  const opA = localInsert(r1, "A", null);
  applyOp(r2, opA);
  applyOp(r2, opA);
  assert.equal(text(r2), "A");
  assert.equal(r2.doc.length, 1);
});

test("an op that arrives before its anchor is rejected, then works later", () => {
  const r1 = createReplica("u1");
  const r2 = createReplica("u2");
  const opA = localInsert(r1, "A", null);
  const opB = localInsert(r1, "B", opA.id);
  assert.equal(applyOp(r2, opB), false);
  assert.equal(text(r2), "");
  assert.equal(applyOp(r2, opA), true);
  assert.equal(applyOp(r2, opB), true);
  assert.equal(text(r2), "AB");
});