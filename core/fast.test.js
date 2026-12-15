// Is the fast CRDT (core/crdt.js) exactly as correct as the old slow one (core/slow-reference.js)?
// Both get the same random edits, delivered in the same shuffled order, and must agree on
// every returned value and on the final documents.

import test from "node:test";
import assert from "node:assert/strict";
import * as fast from "./crdt.js";
import * as slow from "./slow-reference.js";

function makeRandom(seed) {
  let s = seed;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rand, n) => Math.floor(rand() * n);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// One user, two copies of the same replica: one per implementation.
function makePair(userId) {
  return { fast: fast.createReplica(userId), slow: slow.createReplica(userId) };
}

// Make one random local edit on both copies. Returns the op (checked to be identical).
function randomLocalEdit(rand, pair) {
  const visible = pair.slow.doc.filter((letter) => !letter.deleted);
  const doRemove = visible.length > 0 && rand() < 0.3;
  let opFast;
  let opSlow;
  if (doRemove) {
    const id = visible[pick(rand, visible.length)].id;
    opFast = fast.localRemove(pair.fast, id);
    opSlow = slow.localRemove(pair.slow, id);
  } else {
    const afterId = visible.length === 0 || rand() < 0.1 ? null : visible[pick(rand, visible.length)].id;
    const char = "abcdefgh"[pick(rand, 8)];
    opFast = fast.localInsert(pair.fast, char, afterId);
    opSlow = slow.localInsert(pair.slow, char, afterId);
  }
  assert.deepEqual(opFast, opSlow, "local ops differ");
  return opFast;
}

function shuffle(rand, list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = pick(rand, i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function assertSameState(a, b, label) {
  assert.ok(same(a.fast.doc, a.slow.doc), `${label}: documents differ`);
  assert.ok(same(a.fast.pending, a.slow.pending), `${label}: waiting lists differ`);
  assert.equal(fast.text(a.fast), slow.text(a.slow), `${label}: text differs`);
}

test("fast and slow CRDT agree on random edits with shuffled, duplicated delivery", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rand = makeRandom(seed);
    const users = [makePair("1:a"), makePair("2:b"), makePair("3:c")];
    const allOps = [];

    for (let round = 0; round < 25; round++) {
      const user = users[pick(rand, users.length)];
      for (let k = 0; k < 1 + pick(rand, 4); k++) {
        allOps.push(randomLocalEdit(rand, user));
      }
      // sometimes deliver a random bunch of all ops so far (shuffled, with duplicates) to a random user
      if (rand() < 0.6) {
        const target = users[pick(rand, users.length)];
        const bunch = shuffle(rand, allOps.filter(() => rand() < 0.5).concat(allOps.slice(-2)));
        for (const op of bunch) {
          const appliedFast = fast.receiveOp(target.fast, op);
          const appliedSlow = slow.receiveOp(target.slow, op);
          assert.ok(same(appliedFast, appliedSlow), `seed ${seed}: applied lists differ`);
        }
      }
    }
    // final: everybody gets everything, shuffled
    for (const user of users) {
      for (const op of shuffle(rand, [...allOps, ...allOps.slice(0, 5)])) {
        const appliedFast = fast.receiveOp(user.fast, op);
        const appliedSlow = slow.receiveOp(user.slow, op);
        assert.ok(same(appliedFast, appliedSlow), `seed ${seed}: applied lists differ at the end`);
      }
      assertSameState(user, user, `seed ${seed}`);
    }
    // and all users converged
    assert.equal(fast.text(users[0].fast), fast.text(users[1].fast));
    assert.equal(fast.text(users[1].fast), fast.text(users[2].fast));
  }
});

test("mergeSnapshot: same document and same 'missing ops' as the slow version", () => {
  for (let seed = 100; seed < 160; seed++) {
    const rand = makeRandom(seed);
    const server = makePair("server");
    const a = makePair("1:a");
    const b = makePair("2:b");
    const opsA = [];
    const opsB = [];
    for (let i = 0; i < 40; i++) {
      opsA.push(randomLocalEdit(rand, a));
      if (rand() < 0.7) opsB.push(randomLocalEdit(rand, b));
    }
    // the server has all of A's ops and some of B's
    for (const op of shuffle(rand, [...opsA, ...opsB.filter(() => rand() < 0.5)])) {
      fast.receiveOp(server.fast, op);
      slow.receiveOp(server.slow, op);
    }
    // B opens the document: (1) as an empty replica, (2) with its own unsynced edits already in
    for (const startFresh of [true, false]) {
      const user = startFresh ? makePair("9:z") : b;
      const copyFast = startFresh ? user.fast : structuredCloneReplica(user.fast);
      const copySlow = startFresh ? user.slow : structuredCloneReplica(user.slow);
      const remote = structuredClone(server.slow.doc);
      const missingFast = fast.mergeSnapshot(copyFast, structuredClone(remote));
      const missingSlow = slow.mergeSnapshot(copySlow, structuredClone(remote));
      assert.ok(same(copyFast.doc, copySlow.doc), `seed ${seed} fresh=${startFresh}: documents differ`);
      assert.ok(same(missingFast, missingSlow), `seed ${seed} fresh=${startFresh}: missing ops differ`);
      assert.ok(same(copyFast.pending, copySlow.pending), `seed ${seed}: waiting lists differ`);
      // merging again changes nothing
      const again = fast.mergeSnapshot(copyFast, structuredClone(remote));
      assert.ok(same(copyFast.doc, copySlow.doc));
      assert.ok(same(again, slow.mergeSnapshot(copySlow, structuredClone(remote))));
      // typing after the merge still gives the same ids
      const opFast = fast.localInsert(copyFast, "z", null);
      const opSlow = slow.localInsert(copySlow, "z", null);
      assert.deepEqual(opFast, opSlow);
    }
  }
});

// copy a replica's data only (not the lookup table), as if it had been loaded from storage
function structuredCloneReplica(replica) {
  return { userId: replica.userId, doc: structuredClone(replica.doc), pending: structuredClone(replica.pending) };
}

test("the lookup table notices when replica.doc is swapped for another document", () => {
  const rand = makeRandom(7);
  const pair = makePair("1:a");
  for (let i = 0; i < 30; i++) randomLocalEdit(rand, pair);

  // like the server does when it loads a snapshot: replace the whole array
  const other = makePair("2:b");
  for (let i = 0; i < 30; i++) randomLocalEdit(rand, other);
  pair.fast.doc = structuredClone(other.slow.doc);
  pair.slow.doc = structuredClone(other.slow.doc);
  pair.fast.pending = [];
  pair.slow.pending = [];

  for (let i = 0; i < 30; i++) randomLocalEdit(rand, pair); // asserts identical ops (counters!)
  assertSameState(pair, pair, "after swapping the document");
});

test("the lookup table notices when letters are added or removed behind its back", () => {
  const pair = makePair("1:a");
  for (const char of "hello") {
    const afterId = pair.fast.doc.length ? pair.fast.doc[pair.fast.doc.length - 1].id : null;
    fast.localInsert(pair.fast, char, afterId);
    slow.localInsert(pair.slow, char, afterId);
  }
  // someone edits the array directly (the lookup table cannot see this)
  const stranger = { id: ["9:x", 50], char: "!", after: null, deleted: false };
  pair.fast.doc.push(stranger);
  pair.slow.doc.push(structuredClone(stranger));
  assert.deepEqual(fast.localInsert(pair.fast, "?", null), slow.localInsert(pair.slow, "?", null));
  assertSameState(pair, pair, "after pushing a letter by hand");
});

test("a letter's position is found correctly even when the remembered guess is wrong", () => {
  const rand = makeRandom(11);
  const pair = makePair("1:a");
  for (let i = 0; i < 200; i++) randomLocalEdit(rand, pair);
  for (let i = 0; i < 300; i++) {
    const letter = pair.slow.doc[pick(rand, pair.slow.doc.length)];
    assert.equal(fast.visibleIndexAfterId(pair.fast, letter.id), slow.visibleIndexAfterId(pair.slow, letter.id));
  }
  assert.equal(fast.visibleIndexAfterId(pair.fast, ["nobody", 1]), slow.visibleIndexAfterId(pair.slow, ["nobody", 1]));
});