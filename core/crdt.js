export function createReplica(userId) {
  return { userId: userId, doc: [] };
}

function sameId(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

function indexOfId(replica, id) {
  return replica.doc.findIndex((letter) => sameId(letter.id, id));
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
  let max = 0;
  for (const letter of replica.doc) {
    if (letter.id[1] > max) {
      max = letter.id[1];
    }
  }
  return max + 1;
}

export function applyOp(replica, op) {
  if (op.type === "insert") {
    if (indexOfId(replica, op.id) !== -1) {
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
    replica.doc.splice(i, 0, {
      id: op.id,
      char: op.char,
      after: op.afterId,
      deleted: false,
    });
    return true;
  }

  if (op.type === "remove") {
    const pos = indexOfId(replica, op.id);
    if (pos === -1) {
      return false;
    }
    replica.doc[pos].deleted = true;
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