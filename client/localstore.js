// A copy of each document you have open is kept inside this browser (IndexedDB), so edits
// made while offline survive a refresh, a crash or a closed tab.
//
// Every function here is safe to call: if IndexedDB is missing or fails (private mode,
// full disk), they quietly do nothing and the editor works as before, just without the
// local copy.
//
// Keys look like "<user number>:<document id>", so two accounts on one computer never
// read each other's copies. The data is NOT encrypted: treat it like browser history.

const DB_NAME = "collab-editor";
const DOCS = "documents"; // key -> { doc, savedAt }   (the letters)
const META = "meta";      // key -> { unsynced }        (small, so we can count cheaply)
const MAX_LETTERS = 200000;

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("IndexedDB is not available"));
        return;
      }
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(DOCS);
        request.result.createObjectStore(META);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    dbPromise.catch(() => {
      dbPromise = null; // try again next time
    });
  }
  return dbPromise;
}

// Run `work(stores)` inside one transaction. `work` may return a request; its result is returned.
async function inTransaction(mode, work) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([DOCS, META], mode);
    const request = work({ docs: tx.objectStore(DOCS), meta: tx.objectStore(META) });
    tx.oncomplete = () => resolve(request ? request.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const keyOf = (user, docId) => `${user}:${docId}`;

// Never trust stored data blindly: it is only used if it looks like a real letter list.
function looksLikeADocument(doc) {
  const isId = (id) => Array.isArray(id) && id.length === 2 && typeof id[0] === "string" && Number.isInteger(id[1]);
  return (
    Array.isArray(doc) &&
    doc.length <= MAX_LETTERS &&
    doc.every(
      (letter) =>
        letter && isId(letter.id) &&
        typeof letter.char === "string" && letter.char.length === 1 &&
        (letter.after === null || isId(letter.after)) &&
        typeof letter.deleted === "boolean"
    )
  );
}

// The saved letters of this document, or null.
export async function loadCopy(user, docId) {
  try {
    const entry = await inTransaction("readonly", ({ docs }) => docs.get(keyOf(user, docId)));
    return entry && looksLikeADocument(entry.doc) ? entry.doc : null;
  } catch {
    return null;
  }
}

// Save the letters; `unsynced` = how many changes had not reached the server yet.
export async function saveCopy(user, docId, doc, unsynced) {
  try {
    await inTransaction("readwrite", ({ docs, meta }) => {
      docs.put({ doc, savedAt: Date.now() }, keyOf(user, docId));
      return meta.put({ unsynced }, keyOf(user, docId));
    });
    return true;
  } catch {
    return false;
  }
}

export async function deleteCopy(user, docId) {
  try {
    await inTransaction("readwrite", ({ docs, meta }) => {
      docs.delete(keyOf(user, docId));
      return meta.delete(keyOf(user, docId));
    });
  } catch {
    // nothing to do
  }
}

// Logging out: remove every copy in this browser (they could belong to anyone who used it).
export async function clearAllCopies() {
  try {
    await inTransaction("readwrite", ({ docs, meta }) => {
      docs.clear();
      return meta.clear();
    });
  } catch {
    // nothing to do
  }
}

// How many saved documents still have changes that never reached the server?
export async function countUnsyncedDocuments() {
  try {
    const entries = await inTransaction("readonly", ({ meta }) => meta.getAll());
    return entries.filter((entry) => entry.unsynced > 0).length;
  } catch {
    return 0;
  }
}