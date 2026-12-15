import http from "node:http";
import { readFile } from "node:fs/promises";
import { WebSocketServer, WebSocket } from "ws";
import { createReplica, receiveOp, text } from "../core/crdt.js";
import { ensureDocument, saveOp, loadOps } from "../db/db.js";

// Limits, so one bad client cannot eat the server's memory.
const MAX_MESSAGE_BYTES = 1024;
const MAX_LETTERS_PER_DOC = 200000;
const MAX_USER_ID_LENGTH = 64;
const MAX_COUNTER = 1_000_000_000;
const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Only these exact URLs can be downloaded. Everything else is a 404.
const FILES = {
  "/": { path: "client/index.html", type: "text/html" },
  "/client/app.js": { path: "client/app.js", type: "text/javascript" },
  "/core/crdt.js": { path: "core/crdt.js", type: "text/javascript" },
};

const httpServer = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  const file = FILES[pathname];
  if (!file) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const content = await readFile(new URL("../" + file.path, import.meta.url));
  res.writeHead(200, { "Content-Type": file.type });
  res.end(content);
});

const wss = new WebSocketServer({ server: httpServer, maxPayload: MAX_MESSAGE_BYTES });
const rooms = new Map(); // docId -> { replica, sockets, ready, saveQueue }

// Saves of a room that just closed and may still be writing, per document.
// A new room for the same document waits for these before it loads.
const flushing = new Map();

function openRoom(docId) {
  const room = {
    replica: createReplica("server"),
    sockets: new Set(),
    ready: null,
    saveQueue: null,
  };

  const earlierSaves = flushing.get(docId) || Promise.resolve();
  room.ready = earlierSaves
    .then(() => ensureDocument(docId))
    .then(() => loadOps(docId))
    .then((ops) => {
      for (const op of ops) {
        receiveOp(room.replica, op);
      }
      console.log(`loaded "${docId}": ${ops.length} ops`);
    });

  // New saves only start once loading has finished.
  room.saveQueue = room.ready.catch(() => {});
  return room;
}

// Save ops one after another, in order, without making anyone wait for the database.
function saveInOrder(room, docId, op) {
  room.saveQueue = room.saveQueue
    .then(() => saveOp(docId, op))
    .catch((error) => {
      console.log(`could not save op for "${docId}": ${error.message}`);
    });
}

function isValidId(id) {
  return Array.isArray(id) && id.length === 2 &&
    typeof id[0] === "string" && id[0].length > 0 && id[0].length <= MAX_USER_ID_LENGTH &&
    Number.isInteger(id[1]) && id[1] > 0 && id[1] <= MAX_COUNTER;
}

function isValidOp(op) {
  if (typeof op !== "object" || op === null) return false;
  if (op.type === "insert") {
    return isValidId(op.id) &&
      typeof op.char === "string" && op.char.length === 1 &&
      (op.afterId === null || isValidId(op.afterId));
  }
  if (op.type === "remove") {
    return isValidId(op.id);
  }
  return false;
}

wss.on("connection", async (socket, request) => {
  const url = new URL(request.url, "http://localhost");
  const docId = url.searchParams.get("doc") || "default";

  if (!DOC_ID_PATTERN.test(docId)) {
    socket.close(1008, "bad document name");
    return;
  }

  let room = rooms.get(docId);
  if (!room) {
    room = openRoom(docId);
    rooms.set(docId, room);
  }
  room.sockets.add(socket);
  console.log(`client joined "${docId}" (${room.sockets.size} in room)`);

  // Listeners are attached right away (before any waiting), so no message is missed.
  socket.on("message", async (data) => {
    try {
      await room.ready;
    } catch {
      return; // the document could not be loaded; this connection is being closed
    }
    if (rooms.get(docId) !== room) {
      return;
    }

    let op;
    try {
      op = JSON.parse(data.toString());
    } catch {
      console.log("rejected: not valid JSON");
      return;
    }
    if (!isValidOp(op)) {
      console.log("rejected: bad op");
      return;
    }
    if (op.type === "insert" && room.replica.doc.length >= MAX_LETTERS_PER_DOC) {
      console.log("rejected: document is full");
      return;
    }

    // Ops whose letter is missing wait; ops that become ready are returned too.
    const applied = receiveOp(room.replica, op);
    if (applied.length === 0) {
      return;
    }
    console.log(`"${docId}" is now: "${text(room.replica)}"`);

    for (const appliedOp of applied) {
      saveInOrder(room, docId, appliedOp);
      const message = JSON.stringify(appliedOp);
      for (const other of room.sockets) {
        if (other !== socket && other.readyState === WebSocket.OPEN) {
          other.send(message);
        }
      }
    }
  });

  // Without this, one bad message (e.g. too big) would crash the whole server.
  socket.on("error", (error) => {
    console.log(`socket error: ${error.message}`);
  });

  socket.on("close", () => {
    room.sockets.delete(socket);
    if (room.sockets.size === 0 && rooms.get(docId) === room) {
      rooms.delete(docId);
      // Remember the saves still being written, so the next room waits for them.
      const pending = room.saveQueue;
      flushing.set(docId, pending);
      pending.then(() => {
        if (flushing.get(docId) === pending) {
          flushing.delete(docId);
        }
      });
    }
    console.log(`client left "${docId}"`);
  });

  try {
    await room.ready;
  } catch (error) {
    console.log(`could not load "${docId}": ${error.message}`);
    if (rooms.get(docId) === room) {
      rooms.delete(docId);
    }
    socket.close(1011, "could not load document");
    return;
  }

  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "snapshot", doc: room.replica.doc }));
  }
});

httpServer.listen(8080, () => {
  console.log("server listening on http://localhost:8080");
});