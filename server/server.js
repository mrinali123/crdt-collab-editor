import http from "node:http";
import { readFile } from "node:fs/promises";
import { WebSocketServer, WebSocket } from "ws";
import { createReplica, receiveOp, text } from "../core/crdt.js";
import {
  ensureDocument, saveOp, loadOps, loadSnapshot, saveSnapshot, closeDatabase,
} from "../db/db.js";

// Limits, so one bad client cannot eat the server's memory.
const MAX_MESSAGE_BYTES = 1024;
const MAX_LETTERS_PER_DOC = 200000;
const MAX_USER_ID_LENGTH = 64;
const MAX_COUNTER = 1_000_000_000;
const SNAPSHOT_EVERY = 500; // take a snapshot after this many saved ops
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
  try {
    const content = await readFile(new URL("../" + file.path, import.meta.url));
    res.writeHead(200, { "Content-Type": file.type });
    res.end(content);
  } catch (error) {
    // Without this, a failed file read would crash the whole server.
    console.log(`could not serve ${pathname}: ${error.message}`);
    res.writeHead(500);
    res.end("server error");
  }
});

const wss = new WebSocketServer({ server: httpServer, maxPayload: MAX_MESSAGE_BYTES });
const rooms = new Map(); // docId -> { replica, sockets, ready, saveQueue, lastOpId, opsSinceSnapshot }

// Saves of a room that just closed and may still be writing, per document.
// A new room for the same document waits for these before it loads.
const flushing = new Map();

let shuttingDown = false;

function openRoom(docId) {
  const room = {
    replica: createReplica("server"),
    sockets: new Set(),
    ready: null,
    saveQueue: null,
    lastOpId: null,        // position of the newest op in the saved log
    opsSinceSnapshot: 0,
  };

  const earlierSaves = flushing.get(docId) || Promise.resolve();
  room.ready = earlierSaves
    .then(() => ensureDocument(docId))
    .then(async () => {
      const started = Date.now();

      // 1. start from the latest snapshot, if there is one
      const snapshot = await loadSnapshot(docId);
      const snapshotLetters = snapshot ? snapshot.doc.length : 0;
      if (snapshot) {
        room.replica.doc = snapshot.doc;
        room.lastOpId = snapshot.up_to_op_id;
      }

      // 2. replay only the ops saved after it
      const rows = await loadOps(docId, room.lastOpId || "0");
      for (const row of rows) {
        receiveOp(room.replica, row.op);
      }
      if (rows.length > 0) {
        room.lastOpId = rows[rows.length - 1].id;
      }
      room.opsSinceSnapshot = rows.length;

      console.log(
        `loaded "${docId}": snapshot of ${snapshotLetters} letters + ${rows.length} ops in ${Date.now() - started} ms`
      );
    });

  // New saves only start once loading has finished.
  room.saveQueue = room.ready.catch(() => {});
  return room;
}

// Save the current state of the document, marked with the log position it covers.
async function takeSnapshot(room, docId) {
  if (room.lastOpId === null || room.opsSinceSnapshot === 0) {
    return;
  }
  await saveSnapshot(docId, room.lastOpId, room.replica.doc);
  room.opsSinceSnapshot = 0;
}

// Save ops one after another, in order, without making anyone wait for the database.
function saveInOrder(room, docId, op) {
  room.saveQueue = room.saveQueue
    .then(async () => {
      room.lastOpId = await saveOp(docId, op);
      room.opsSinceSnapshot++;
      if (room.opsSinceSnapshot >= SNAPSHOT_EVERY) {
        await takeSnapshot(room, docId);
      }
    })
    .catch((error) => {
      console.log(`could not save for "${docId}": ${error.message}`);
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

  if (shuttingDown) {
    socket.close(1013, "server is restarting, try again");
    return;
  }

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
    if (rooms.get(docId) !== room || shuttingDown) {
      return; // ops that arrive now are not lost: the browser still has them and re-sends them later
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
      // One last snapshot, so the next time this document opens it loads fast.
      room.saveQueue = room.saveQueue
        .then(() => takeSnapshot(room, docId))
        .catch((error) => {
          console.log(`could not snapshot "${docId}": ${error.message}`);
        });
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

// Stop cleanly: finish saving, take final snapshots, close the database, then exit.
async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`${signal} received: shutting down...`);

  // If something gets stuck, give up after 10 seconds instead of hanging forever.
  setTimeout(() => {
    console.log("shutdown took too long, exiting anyway");
    process.exit(1);
  }, 10000).unref();

  wss.close();
  httpServer.close();
  for (const client of wss.clients) {
    client.close(1001, "server shutting down");
  }

  // Final snapshot for every open document, queued behind its pending saves.
  for (const [docId, room] of rooms) {
    room.saveQueue = room.saveQueue
      .then(() => takeSnapshot(room, docId))
      .catch((error) => {
        console.log(`could not snapshot "${docId}": ${error.message}`);
      });
  }

  const unfinished = [
    ...[...rooms.values()].map((room) => room.saveQueue),
    ...flushing.values(),
  ];
  await Promise.all(unfinished);

  await closeDatabase();
  console.log("all saved, bye");
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

httpServer.listen(8080, () => {
  console.log("server listening on http://localhost:8080");
});