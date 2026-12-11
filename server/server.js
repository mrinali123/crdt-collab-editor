import http from "node:http";
import { readFile } from "node:fs/promises";
import { WebSocketServer, WebSocket } from "ws";
import { createReplica, applyOp, text } from "../core/crdt.js";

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

const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map(); // docId -> { replica, sockets }

function isValidId(id) {
  return Array.isArray(id) && id.length === 2 &&
    typeof id[0] === "string" && Number.isInteger(id[1]) && id[1] > 0;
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

    const ok = applyOp(room.replica, op);
    if (!ok) {
      console.log("op waiting on a missing letter (not handled yet)");
      return;
    }
    console.log(`"${docId}" is now: "${text(room.replica)}"`);

    const message = JSON.stringify(op);
    for (const other of room.sockets) {
      if (other !== socket && other.readyState === WebSocket.OPEN) {
        other.send(message);
      }
    }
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