const doc = [
  { id: ["u0", 1], char: "A", after: null, deleted: false },
  { id: ["u0", 2], char: "B", after: ["u0", 1], deleted: false },
  { id: ["u0", 3], char: "C", after: ["u0", 2], deleted: false },
];

function sameId(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

function indexOfId(id) {
  return doc.findIndex((letter) => sameId(letter.id, id));
}

function text() {
  return doc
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

function nextCounter() {
  let max = 0;
  for (const letter of doc) {
    if (letter.id[1] > max) {
      max = letter.id[1];
    }
  }
  return max + 1;
}

function insert(char, afterId, newId) {
  const newLetter = { id: newId, char: char, after: afterId, deleted: false };
  let i = 0;
  if (afterId !== null) {
    const pos = indexOfId(afterId);
    if (pos === -1) {
      console.log("anchor not found");
      return;
    }
    i = pos + 1;
  }
  while (i < doc.length && compareIds(doc[i].id, newId) > 0) {
    i++;
  }
  doc.splice(i, 0, newLetter);
}

function remove(id) {
  const pos = indexOfId(id);
  if (pos === -1) {
    return;
  }
  doc[pos].deleted = true;
}

function resetDoc() {
  doc.length = 0;
  doc.push(
    { id: ["u0", 1], char: "A", after: null, deleted: false },
    { id: ["u0", 2], char: "B", after: ["u0", 1], deleted: false },
    { id: ["u0", 3], char: "C", after: ["u0", 2], deleted: false }
  );
}

resetDoc();
const x = ["u1", nextCounter()];
const y = ["u2", nextCounter()];
insert("X", ["u0", 1], x);
insert("Y", ["u0", 1], y);
console.log(text()); // AYXBC

resetDoc();
insert("Y", ["u0", 1], y);
insert("X", ["u0", 1], x);
console.log(text()); // AYXBC

resetDoc();
remove(["u0", 2]);
console.log(text()); // AC
insert("Z", ["u0", 2], ["u3", nextCounter()]);
console.log(text()); // AZC