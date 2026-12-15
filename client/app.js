import {
  createReplica, receiveOp, mergeSnapshot, text, applyTextChange,
  idBeforeVisibleIndex, visibleIndexAfterId,
} from "/core/crdt.js";

const docId = new URLSearchParams(location.search).get("doc") || "default";
const userId = "user-" + Math.random().toString(36).slice(2, 8);
const replica = createReplica(userId);

const box = document.getElementById("box");
const status = document.getElementById("status");
const who = document.getElementById("who");

let ws = null;
let retryDelay = 500;

function connect() {
  const socket = new WebSocket(`ws://${location.host}/?doc=${encodeURIComponent(docId)}`);
  ws = socket;

  socket.onopen = () => {
    retryDelay = 500;
    status.textContent = `connected to "${docId}" as ${userId}`;
    box.disabled = false;
  };

  socket.onclose = () => {
    box.disabled = true;
    status.textContent = `disconnected, retrying in ${retryDelay / 1000}s...`;
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  };

  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);

    // Remember which letters my cursor / selection are attached to.
    const startAnchor = idBeforeVisibleIndex(replica, box.selectionStart);
    const endAnchor = idBeforeVisibleIndex(replica, box.selectionEnd);

    if (message.type === "snapshot") {
      // Merge (do not replace), then send the server whatever it is missing.
      const missing = mergeSnapshot(replica, message.doc);
      for (const op of missing) {
        socket.send(JSON.stringify(op));
      }
    } else {
      receiveOp(replica, message);
    }
    box.value = text(replica);

    // Put the cursor / selection back next to those same letters.
    box.setSelectionRange(
      visibleIndexAfterId(replica, startAnchor),
      visibleIndexAfterId(replica, endAnchor)
    );
  };
}

box.addEventListener("input", () => {
  const ops = applyTextChange(replica, box.value);
  if (ws && ws.readyState === WebSocket.OPEN) {
    for (const op of ops) {
      ws.send(JSON.stringify(op));
    }
  }
  // If the socket is not open, the ops stay in the replica and are
  // sent automatically after reconnecting (via mergeSnapshot).
});

// ---- who is logged in? (the server decides; the page just asks)
async function logOut(path) {
  try {
    await fetch(path, { method: "POST" });
  } finally {
    location.href = "/client/login.html";
  }
}
document.getElementById("logout").onclick = () => logOut("/api/logout");
document.getElementById("logoutAll").onclick = () => logOut("/api/logout-all");

async function start() {
  try {
    const response = await fetch("/api/me");
    if (response.status === 401) {
      location.href = "/client/login.html";
      return;
    }
    const data = await response.json();
    who.textContent = `Logged in as ${data.user.name} (${data.user.email})`;
  } catch {
    status.textContent = "could not reach the server";
    return;
  }
  connect();
}

start();