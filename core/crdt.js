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