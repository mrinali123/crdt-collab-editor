export function createReplica(userId) {
  return { userId: userId, doc: [], pending: [] };
}

function sameId(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

// ---------- the lookup table (index) ----------
//
// Finding a letter by its ID used to mean walking the whole document. Now the replica
// also keeps a Map: "id" -> the letter object itself. The Map is only a COPY of what is
// in replica.doc (it is never saved anywhere), so it must never be allowed to go stale.
// ensureIndex() makes sure of that: it remembers WHICH array it was built for, and builds
// it again if replica.doc is now a different array (the server and the browser do
// "replica.doc = snapshot.doc") or has a different length than the Map.
//
//   replica._index     Map: key of an id -> letter object
//   replica._indexedDoc the array that _index was built for
//   replica._maxCounter the biggest counter of any letter (so nextCounter is instant)
//   replica._hint      where the last op landed in the array (a guess, always verified)

function keyOf(id) {
  // The counter is a number, so it cannot contain "|": this key is never ambiguous.
  return id[1] + "|" + id[0];
}

function ensureIndex(replica) {
  const doc = replica.doc;
  if (replica._indexedDoc === doc && replica._index.size === doc.length) {
    return replica._index;
  }
  const index = new Map();
  let maxCounter = 0;
  for (const letter of doc) {
    index.set(keyOf(letter.id), letter);
    if (letter.id[1] > maxCounter) {
      maxCounter = letter.id[1];
    }
  }
  replica._index = index;
  replica._indexedDoc = doc;
  replica._maxCounter = maxCounter;
  replica._hint = undefined;
  return index;
}

// Where in the array is the letter with this id? -1 = we do not have it.
function indexOfId(replica, id) {
  const letter = ensureIndex(replica).get(keyOf(id));
  if (letter === undefined) {
    return -1;
  }
  return positionOf(replica, letter);
}

// The array position of a letter we know we have.
function positionOf(replica, letter) {
  const doc = replica.doc;
  // Typing continues right after the previous letter, which is where the last op landed.
  // The guess is always checked, so a wrong guess only costs us the search below.
  const hint = replica._hint;
  if (hint !== undefined && doc[hint] === letter) {
    return hint;
  }
  const position = doc.indexOf(letter); // compares object references: fast
  replica._hint = position;
  return position;
}

export function text(replica) {
  return replica.doc
    .filter((letter) => !letter.deleted)
    .map((letter) => letter.char)
    .join("");
}

function compareIds(a, b) {
  if (a[1] !== b[1]) {
    return a[1] - b[1];
  }
  if (a[0] > b[0]) return 1;
  if (a[0] < b[0]) return -1;
  return 0;
}

function nextCounter(replica) {
  ensureIndex(replica);
  return replica._maxCounter + 1;
}

export function applyOp(replica, op) {
  const index = ensureIndex(replica);

  if (op.type === "insert") {
    const key = keyOf(op.id);
    if (index.has(key)) {
      return true;
    }
    let i = 0;
    if (op.afterId !== null) {
      const pos = indexOfId(replica, op.afterId);
      if (pos === -1) {
        return false;
      }
      i = pos + 1;
    }
    while (i < replica.doc.length && compareIds(replica.doc[i].id, op.id) > 0) {
      i++;
    }
    const letter = {
      id: op.id,
      char: op.char,
      after: op.afterId,
      deleted: false,
    };
    replica.doc.splice(i, 0, letter);
    index.set(key, letter);
    if (op.id[1] > replica._maxCounter) {
      replica._maxCounter = op.id[1];
    }
    replica._hint = i;
    return true;
  }

  if (op.type === "remove") {
    const letter = index.get(keyOf(op.id));
    if (letter === undefined) {
      return false;
    }
    letter.deleted = true;
    return true;
  }

  return false;
}

export function localInsert(replica, char, afterId) {
  const op = {
    type: "insert",
    id: [replica.userId, nextCounter(replica)],
    char: char,
    afterId: afterId,
  };
  applyOp(replica, op);
  return op;
}

export function localRemove(replica, id) {
  const op = { type: "remove", id: id };
  applyOp(replica, op);
  return op;
}

// Turn "the text box now says newText" into CRDT ops.
// Applies them to this replica and returns them so they can be sent.
export function applyTextChange(replica, newText) {
  const oldText = text(replica);

  let start = 0;
  while (
    start < oldText.length &&
    start < newText.length &&
    oldText[start] === newText[start]
  ) {
    start++;
  }

  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldText[oldEnd - 1] === newText[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  const visibleIds = replica.doc
    .filter((letter) => !letter.deleted)
    .map((letter) => letter.id);

  const ops = [];

  for (let i = start; i < oldEnd; i++) {
    ops.push(localRemove(replica, visibleIds[i]));
  }

  let afterId = start === 0 ? null : visibleIds[start - 1];
  for (let i = start; i < newEnd; i++) {
    const op = localInsert(replica, newText[i], afterId);
    ops.push(op);
    afterId = op.id;
  }

  return ops;
}

// The ID of the visible letter just before a cursor position (null = start).
export function idBeforeVisibleIndex(replica, index) {
  const visible = replica.doc.filter((letter) => !letter.deleted);
  if (index <= 0 || visible.length === 0) {
    return null;
  }
  return visible[Math.min(index, visible.length) - 1].id;
}

// Where a cursor sits (as a text position) when it is right after letter `id`.
// Works even if that letter was deleted since: it counts the visible letters before it.
export function visibleIndexAfterId(replica, id) {
  if (id === null) {
    return 0;
  }
  const pos = indexOfId(replica, id);
  const upTo = pos === -1 ? replica.doc.length - 1 : pos;
  let count = 0;
  for (let i = 0; i <= upTo; i++) {
    if (!replica.doc[i].deleted) {
      count++;
    }
  }
  return count;
}

// ---------- Step 7: waiting list, merging, reconnecting ----------

const MAX_PENDING = 1000;

// Has this exact op already been applied to this replica?
function isAlreadyApplied(replica, op) {
  const letter = ensureIndex(replica).get(keyOf(op.id));
  if (op.type === "insert") {
    return letter !== undefined;
  }
  if (op.type === "remove") {
    return letter !== undefined && letter.deleted;
  }
  return false;
}

// Like applyOp, but ops whose dependency is missing wait in replica.pending
// and are retried whenever something new gets applied.
// Returns the list of ops that were newly applied (this one and/or waiting ones).
export function receiveOp(replica, op) {
  replica.pending.push(op);
  const applied = [];

  let progress = true;
  while (progress) {
    progress = false;
    const waiting = [];
    for (const candidate of replica.pending) {
      if (isAlreadyApplied(replica, candidate)) {
        continue; // duplicate: drop it
      }
      if (applyOp(replica, candidate)) {
        applied.push(candidate);
        progress = true;
      } else {
        waiting.push(candidate);
      }
    }
    replica.pending = waiting;
  }

  // Safety valve: never let the waiting list grow without limit.
  if (replica.pending.length > MAX_PENDING) {
    replica.pending = replica.pending.slice(-MAX_PENDING);
  }
  return applied;
}

// Merge a full document (e.g. the server's snapshot) into this replica.
// Returns the ops this replica has that the other side lacks, so they can be sent back.
export function mergeSnapshot(replica, remoteDoc) {
  const index = ensureIndex(replica);

  if (replica.doc.length === 0 && replica.pending.length === 0 && isOrderedDocument(remoteDoc)) {
    // Opening a document in an empty replica (the usual case): the server's copy IS the
    // answer, in the right order already. Take it over in one pass, no per-letter work.
    let maxCounter = 0;
    for (const letter of remoteDoc) {
      const copy = {
        id: letter.id,
        char: letter.char,
        after: letter.after,
        deleted: Boolean(letter.deleted),
      };
      replica.doc.push(copy);
      index.set(keyOf(copy.id), copy);
      if (copy.id[1] > maxCounter) {
        maxCounter = copy.id[1];
      }
    }
    replica._maxCounter = maxCounter;
    replica._hint = undefined;
    return []; // an empty replica has nothing the server lacks
  }

  // General case (for example reconnecting after offline edits): letters we already have
  // only need their "deleted" flag copied; new letters go through the normal rules.
  for (const letter of remoteDoc) {
    const mine = index.get(keyOf(letter.id));
    if (mine !== undefined) {
      if (letter.deleted) {
        mine.deleted = true;
      }
      continue;
    }
    receiveOp(replica, {
      type: "insert",
      id: letter.id,
      char: letter.char,
      afterId: letter.after,
    });
    if (letter.deleted) {
      receiveOp(replica, { type: "remove", id: letter.id });
    }
  }

  const theirs = new Map();
  for (const letter of remoteDoc) {
    theirs.set(keyOf(letter.id), letter);
  }

  const missing = [];
  for (const letter of replica.doc) {
    const other = theirs.get(keyOf(letter.id));
    if (!other) {
      missing.push({
        type: "insert",
        id: letter.id,
        char: letter.char,
        afterId: letter.after,
      });
    }
    if (letter.deleted && (!other || !other.deleted)) {
      missing.push({ type: "remove", id: letter.id });
    }
  }
  return missing;
}

// Can a document be taken over as it is? Every letter needs a unique id, and the letter it
// was typed after must come EARLIER in the list. A document that came out of this CRDT
// always satisfies that; anything odd goes the slow, careful way instead.
function isOrderedDocument(doc) {
  const seen = new Set();
  for (const letter of doc) {
    if (typeof letter !== "object" || letter === null || !Array.isArray(letter.id)) {
      return false;
    }
    if (letter.after !== null && (!Array.isArray(letter.after) || !seen.has(keyOf(letter.after)))) {
      return false;
    }
    const key = keyOf(letter.id);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
  }
  return true;
}