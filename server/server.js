import http from "node:http";
import { readFile } from "node:fs/promises";
import { WebSocketServer, WebSocket } from "ws";
import { createReplica, receiveOp, text } from "../core/crdt.js";

// Limits, so one bad client cannot eat the server's memory.
const MAX_MESSAGE_BYTES = 1024;
const MAX_LETTERS_PER_DOC = 200000;
const MAX_USER_ID_LENGTH = 64;
const MAX_COUNTER = 1_000_000_000;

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
const rooms = new Map(); // docId -> { replica, sockets }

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

wss.on("connection", (socket, request) => {
  const url = new URL(request.url, "http://localhost");
  const docId = url.searchParams.get("doc") || "default";

  if (!rooms.has(docId)) {
    rooms.set(docId, { replica: createReplica("server"), sockets: new Set() });
  }
  const room = rooms.get(docId);
  room.sockets.add(socket);
  console.log(`client joined "${docId}" (${room.sockets.size} in room)`);

  socket.send(JSON.stringify({ type: "snapshot", doc: room.replica.doc }));

  socket.on("message", (data) => {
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
    if (room.sockets.size === 0) {
      rooms.delete(docId);
    }
    console.log(`client left "${docId}"`);
  });
});

httpServer.listen(8080, () => {
  console.log("server listening on http://localhost:8080");
});