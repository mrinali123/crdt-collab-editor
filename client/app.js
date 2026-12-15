import {
  createReplica, receiveOp, mergeSnapshot, text, applyTextChange,
  idBeforeVisibleIndex, visibleIndexAfterId,
} from "/core/crdt.js";

const docId = new URLSearchParams(location.search).get("doc");
if (!docId) {
  location.href = "/"; // no document chosen: go to the list
}
let userId = null;   // set once we know who is logged in: "<user number>:<random per tab>"
let myPrefix = null; // "<user number>:" - the server only accepts new letters that start with it
let replica = null;

const box = document.getElementById("box");
const status = document.getElementById("status");
const who = document.getElementById("who");
const titleElement = document.getElementById("title");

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

  socket.onclose = async () => {
    box.disabled = true;
    // Did we lose the connection, or did our login end (logout, expiry)?
    try {
      const response = await fetch("/api/me");
      if (response.status === 401) {
        location.href = "/client/login.html";
        return;
      }
    } catch {
      // server unreachable: fall through and retry
    }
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
        // Only re-send letters I wrote myself (the server rejects other people's ids).
        // Their authors re-send them when they reconnect.
        if (op.type === "remove" || op.id[0].startsWith(myPrefix)) {
          socket.send(JSON.stringify(op));
        }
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
  if (!replica) {
    return;
  }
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
  if (!docId) {
    return;
  }
  try {
    const response = await fetch("/api/me");
    if (response.status === 401) {
      location.href = "/client/login.html";
      return;
    }
    const data = await response.json();
    who.textContent = `Logged in as ${data.user.name} (${data.user.email})`;

    // May I open this document? The server answers 404 for "not yours" and "does not exist".
    const docResponse = await fetch(`/api/documents/${encodeURIComponent(docId)}`);
    if (!docResponse.ok) {
      titleElement.textContent = "Document not found";
      status.textContent = "This document does not exist, or you do not have access to it.";
      return;
    }
    const doc = (await docResponse.json()).document;
    titleElement.textContent = doc.title;
    document.title = `${doc.title} - Collab Editor`;

    myPrefix = `${data.user.id}:`;
    userId = myPrefix + Math.random().toString(36).slice(2, 8);
    replica = createReplica(userId);
  } catch {
    status.textContent = "could not reach the server";
    return;
  }
  connect();
}

start();