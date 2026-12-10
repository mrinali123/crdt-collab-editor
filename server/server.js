import { WebSocketServer, WebSocket } from "ws";

const wss = new WebSocketServer({ port: 8080 });
const rooms = new Map();

wss.on("connection", (socket, request) => {
  const url = new URL(request.url, "http://localhost");
  const docId = url.searchParams.get("doc") || "default";

  if (!rooms.has(docId)) {
    rooms.set(docId, new Set());
  }
  const room = rooms.get(docId);
  room.add(socket);
  console.log(`client joined "${docId}" (${room.size} in room)`);

  socket.on("message", (data) => {
    const message = data.toString();
    for (const other of room) {
      if (other !== socket && other.readyState === WebSocket.OPEN) {
        other.send(message);
      }
    }
  });

  socket.on("close", () => {
    room.delete(socket);
    if (room.size === 0) {
      rooms.delete(docId);
    }
    console.log(`client left "${docId}"`);
  });
});

console.log("server listening on ws://localhost:8080");