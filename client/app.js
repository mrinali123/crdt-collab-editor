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
let role = null;     // "owner", "editor" or "viewer" (the server tells us)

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
    status.textContent = "connected, loading the document...";
    box.disabled = false;
  };

  socket.onclose = async (event) => {
    box.disabled = true;
    if (event.code === 4429) {
      retryDelay = Math.max(retryDelay, 5000); // we were sending too much: wait before coming back
    }
    // Did we lose the connection, or did our login / our access end?
    try {
      const me = await fetch("/api/me");
      if (me.status === 401) {
        location.href = "/client/login.html";
        return;
      }
      const doc = await fetch(`/api/documents/${encodeURIComponent(docId)}`);
      if (doc.status === 404) {
        titleElement.textContent = "Access removed";
        status.textContent = "You no longer have access to this document.";
        return; // do not keep retrying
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
      role = message.role;
      box.readOnly = role === "viewer";
      if (role === "viewer") {
        // A viewer never writes: take the server's copy as it is (nothing to merge or re-send).
        replica.doc = message.doc;
        replica.pending = [];
        status.textContent = "connected (read-only: you can view this document, not edit it)";
      } else {
        status.textContent = `connected as ${role} (${userId})`;
        // Merge (do not replace), then send the server whatever it is missing.
        const missing = mergeSnapshot(replica, message.doc);
        for (const op of missing) {
          // Only re-send letters I wrote myself (the server rejects other people's ids).
          // Their authors re-send them when they reconnect.
          if (op.type === "remove" || op.id[0].startsWith(myPrefix)) {
            socket.send(JSON.stringify(op));
          }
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
  if (!replica || role === "viewer") {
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

// ---- sharing panel (only the owner sees it; the server checks every request anyway)
const sharePanel = document.getElementById("sharePanel");
const membersList = document.getElementById("members");
const shareMessage = document.getElementById("shareMessage");

async function shareRequest(method, path, body) {
  const response = await fetch(`/api/documents/${encodeURIComponent(docId)}/members${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || "Something went wrong.");
  }
  return data;
}

async function showMembers() {
  const { members } = await shareRequest("GET", "");
  membersList.replaceChildren();
  if (members.length === 0) {
    const item = document.createElement("li");
    item.textContent = "Not shared with anyone yet.";
    membersList.append(item);
  }
  for (const member of members) {
    const item = document.createElement("li");
    item.append(`${member.name} (${member.email}) `);

    const select = document.createElement("select");
    for (const [value, label] of [["editor", "can edit"], ["viewer", "can view"]]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = member.role === value;
      select.append(option);
    }
    select.onchange = () => changeShare(() => shareRequest("PUT", "", { email: member.email, role: select.value }));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.onclick = () => changeShare(() => shareRequest("DELETE", `/${member.userId}`));

    item.append(select, " ", remove);
    membersList.append(item);
  }
}

async function changeShare(action) {
  shareMessage.textContent = "";
  try {
    await action();
  } catch (error) {
    shareMessage.textContent = error.message;
  }
  try {
    await showMembers();
  } catch {
    shareMessage.textContent = "Could not load the sharing list.";
  }
}

document.getElementById("shareForm").onsubmit = async (event) => {
  event.preventDefault();
  const emailInput = document.getElementById("shareEmail");
  await changeShare(() =>
    shareRequest("PUT", "", { email: emailInput.value, role: document.getElementById("shareRole").value })
  );
  if (shareMessage.textContent === "") {
    emailInput.value = "";
  }
};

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
    role = doc.role;
    if (doc.role === "owner") {
      sharePanel.hidden = false;
      changeShare(async () => {}); // loads the members list
    }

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