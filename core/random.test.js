import test from "node:test";
import assert from "node:assert/strict";
import {
  createReplica,
  localInsert,
  localRemove,
  applyOp,
  text,
} from "./crdt.js";

function makeRandom(seed) {
  let s = seed;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInt(rand, n) {
  return Math.floor(rand() * n);
}

function drain(replicas, inboxes) {
  let progress = true;
  while (progress) {
    progress = false;
    for (let k = 0; k < replicas.length; k++) {
      const remaining = [];
      for (const op of inboxes[k]) {
        if (applyOp(replicas[k], op)) {
          progress = true;
        } else {
          remaining.push(op);
        }
      }
      inboxes[k] = remaining;
    }
  }
}

function snapshot(replica) {
  return JSON.stringify(
    replica.doc.map((l) => [l.id, l.char, l.deleted])
  );
}

function runScenario(seed, numReplicas, numSteps) {
  const rand = makeRandom(seed);
  const replicas = [];
  for (let k = 0; k < numReplicas; k++) {
    replicas.push(createReplica("u" + (k + 1)));
  }
  const inboxes = replicas.map(() => []);
  const alphabet = "abcdefghijklmnopqrstuvwxyz";

  function broadcast(op, from) {
    for (let k = 0; k < replicas.length; k++) {
      if (k !== from) {
        inboxes[k].push(op);
      }
    }
  }

  for (let step = 0; step < numSteps; step++) {
    const who = randomInt(rand, numReplicas);
    const replica = replicas[who];
    const action = rand();

    if (action < 0.55) {
      let afterId = null;
      if (replica.doc.length > 0 && rand() < 0.9) {
        afterId = replica.doc[randomInt(rand, replica.doc.length)].id;
      }
      const char = alphabet[randomInt(rand, alphabet.length)];
      broadcast(localInsert(replica, char, afterId), who);
    } else if (action < 0.75) {
      if (replica.doc.length > 0) {
        const target = replica.doc[randomInt(rand, replica.doc.length)].id;
        broadcast(localRemove(replica, target), who);
      }
    } else {
      const k = randomInt(rand, numReplicas);
      if (inboxes[k].length > 0) {
        const index = randomInt(rand, inboxes[k].length);
        const op = inboxes[k][index];
        const applied = applyOp(replicas[k], op);
        const keepForDuplicate = rand() < 0.1;
        if (applied && !keepForDuplicate) {
          inboxes[k].splice(index, 1);
        }
      }
    }
  }

  drain(replicas, inboxes);

  for (let k = 0; k < replicas.length; k++) {
    assert.equal(inboxes[k].length, 0, `seed ${seed}: replica ${k} is stuck`);
  }
  for (let k = 1; k < replicas.length; k++) {
    assert.equal(text(replicas[k]), text(replicas[0]), `seed ${seed}: text differs`);
    assert.equal(snapshot(replicas[k]), snapshot(replicas[0]), `seed ${seed}: doc differs`);
  }
}

test("randomized: replicas converge after random edits and shuffled delivery", () => {
  for (let seed = 1; seed <= 300; seed++) {
    runScenario(seed, 3, 80);
  }
});